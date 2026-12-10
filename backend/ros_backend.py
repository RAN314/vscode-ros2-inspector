#!/usr/bin/env python3
"""VS Code ROS 2 Inspector 的 rclpy 后端。

通过 stdin/stdout 与扩展交换 JSON-lines：
  请求：{"id": 1, "op": "list_topics"}
  响应：{"id": 1, "result": ...} 或 {"id": 1, "error": "..."}
  推送：{"event": "message" | "published" | "status", ...}

发布数据支持 ros2 topic pub 同款关键字：Time 字段写 "now"、Header 写 "auto"，
每次发布前刷新为当前时间。

所有 ROS 操作和 stdout 写入都在 rclpy 主线程的定时器中完成，
stdin 读取线程只负责把请求放入队列。
"""

import json
import os
import queue
import sys
import threading
import time
import zlib
from collections import deque

import rclpy
from action_msgs.msg import GoalStatusArray
from builtin_interfaces.msg import Time
from rclpy.action import ActionClient, get_action_server_names_and_types_by_node
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from rclpy.qos import QoSProfile, ReliabilityPolicy, DurabilityPolicy
from rosidl_runtime_py.convert import message_to_ordereddict
from rosidl_runtime_py.set_message import set_message_fields
from rosidl_runtime_py.utilities import get_action, get_message, get_service

FLUSH_PERIOD_S = 0.1  # 消息推送与请求处理周期
STATUS_PERIOD_S = 0.5  # 图变化检查周期；图查询走本地缓存，开销可忽略
HZ_WINDOW = 50  # 频率统计窗口（消息条数）
TRUNCATE_LENGTH = 64  # 数组与字符串截断长度，避免图像等大消息刷屏
# action_msgs/GoalStatus 状态码
GOAL_STATUS = {0: 'UNKNOWN', 1: 'ACCEPTED', 2: 'EXECUTING', 3: 'CANCELING',
               4: 'SUCCEEDED', 5: 'CANCELED', 6: 'ABORTED'}
DEFERRED = object()  # 处理函数返回该值表示稍后在 flush 中响应
FIRST_PUBLISH_DELAY_S = 0.5  # 新建发布者后单次发布的延迟，等待订阅者完成发现

# BEST_EFFORT + VOLATILE 可以匹配任意发布者 QoS，代价是收不到 latched 历史消息。
SUB_QOS = QoSProfile(
    depth=10,
    reliability=ReliabilityPolicy.BEST_EFFORT,
    durability=DurabilityPolicy.VOLATILE,
)

# 动作状态话题由服务端以 RELIABLE + TRANSIENT_LOCAL 发布，订阅后可立即拿到最新状态。
STATUS_QOS = QoSProfile(
    depth=1,
    reliability=ReliabilityPolicy.RELIABLE,
    durability=DurabilityPolicy.TRANSIENT_LOCAL,
)


class TopicTap:
    """单个话题的订阅状态：最新消息、计数与接收时间窗口。"""

    def __init__(self, subscription, msg_type: str):
        self.subscription = subscription
        self.type = msg_type
        self.latest = None  # 最新一条未推送的消息
        self.count = 0  # 累计接收条数
        self.stamps = deque(maxlen=HZ_WINDOW)  # 接收时间戳（monotonic）

    def on_message(self, msg):
        self.latest = msg
        self.count += 1
        self.stamps.append(time.monotonic())

    def hz(self) -> float:
        """按时间窗口估算频率；超过 2 秒无消息视为 0。"""
        if len(self.stamps) < 2 or time.monotonic() - self.stamps[-1] > 2.0:
            return 0.0
        span = self.stamps[-1] - self.stamps[0]
        return (len(self.stamps) - 1) / span if span > 0 else 0.0


class TopicPub:
    """单个话题的发布状态：发布者、待发消息、循环定时器与计数。"""

    def __init__(self, publisher, msg_type: str, qos_key: str, clock):
        self.publisher = publisher
        self.clock = clock  # 填充 now/auto 时间戳使用的时钟
        self.type = msg_type
        self.qos_key = qos_key  # "reliability/durability"，变化时需重建发布者
        self.msg = None  # 当前待发布的消息
        self.stamp_setters = []  # 值为 now/auto 的时间戳字段设置器，每次发布前刷新
        self.timer = None  # 循环发布或延迟单发的定时器
        self.count = 0  # 累计发布条数
        self.reported = 0  # 已推送给扩展的计数

    def publish(self):
        now = self.clock.now().to_msg()
        for set_stamp in self.stamp_setters:
            set_stamp(now)
        self.publisher.publish(self.msg)
        self.count += 1


class ActionWatch:
    """被动观察一个动作：订阅 _action/status 与 _action/feedback，记录最新一条。"""

    def __init__(self):
        self.subscriptions = []
        self.status = None  # 最新未推送的 GoalStatusArray
        self.feedback = None  # 最新未推送的 FeedbackMessage
        self.feedback_count = 0  # 累计反馈条数

    def on_status(self, msg):
        self.status = msg

    def on_feedback(self, msg):
        self.feedback = msg
        self.feedback_count += 1


class PanelError(Exception):
    """可预期的请求错误，只把消息回传给扩展。"""


class PendingCall:
    """一次进行中的异步请求（服务调用、目标发送），由 flush 检查完成或超时后响应。"""

    def __init__(self, req_id, future, timeout_s: float, on_done, on_timeout):
        self.req_id = req_id
        self.future = future
        self.on_done = on_done  # (result, elapsed_ms) -> 响应 result
        self.on_timeout = on_timeout  # () -> 错误消息
        self.start = time.monotonic()
        self.deadline = self.start + timeout_s
        self.elapsed_ms = None  # 完成时刻由回调记录，避免受 flush 周期影响
        future.add_done_callback(self.record_elapsed)

    def record_elapsed(self, _future):
        self.elapsed_ms = (time.monotonic() - self.start) * 1000


class PanelBackend(Node):
    """处理扩展请求、管理话题订阅并定期推送消息与状态。"""

    def __init__(self):
        super().__init__(f'vscode_ros2_inspector_{os.getpid()}')
        self.requests = queue.Queue()
        self.taps = {}  # 话题名 -> TopicTap
        self.pubs = {}  # 话题名 -> TopicPub
        self.srv_clients = {}  # (服务名, 类型) -> Client；避开 Node.clients 属性
        self.calls = []  # 进行中的 PendingCall
        self.watches = {}  # 动作名 -> ActionWatch
        self.action_clients = {}  # (动作名, 类型) -> ActionClient
        self.goals = {}  # 动作名 -> 本后端发出的目标句柄；发送中为 None
        self.graph_signature = None  # 上次推送时的图签名，未变化时不推送
        self.handlers = {
            'list_topics': self.list_topics,
            'list_nodes': self.list_nodes,
            'node_info': self.node_info,
            'subscribe': self.subscribe,
            'unsubscribe': self.unsubscribe,
            'message_template': self.message_template,
            'publish': self.publish,
            'stop_publish': self.stop_publish,
            'close_publisher': self.close_publisher,
            'list_services': self.list_services,
            'service_template': self.service_template,
            'call_service': self.call_service,
            'list_actions': self.list_actions,
            'action_template': self.action_template,
            'watch_action': self.watch_action,
            'unwatch_action': self.unwatch_action,
            'send_goal': self.send_goal,
            'cancel_goal': self.cancel_goal,
        }
        self.create_timer(FLUSH_PERIOD_S, self.flush)
        self.create_timer(STATUS_PERIOD_S, self.push_status)
        threading.Thread(target=self.read_stdin, daemon=True).start()

    def read_stdin(self):
        for line in sys.stdin:
            if line.strip():
                self.requests.put(line)
        # 扩展关闭了管道，后端随之退出。
        self.requests.put(None)

    def flush(self):
        while not self.requests.empty():
            line = self.requests.get()
            if line is None:
                raise SystemExit
            self.dispatch(line)
        self.check_calls()
        for topic, tap in self.taps.items():
            if tap.latest is None:
                continue
            data = to_dict(tap.latest)
            tap.latest = None
            send({'event': 'message', 'topic': topic, 'data': data,
                  'hz': tap.hz(), 'count': tap.count})
        for topic, pub in self.pubs.items():
            if pub.count != pub.reported:
                pub.reported = pub.count
                send({'event': 'published', 'topic': topic, 'count': pub.count})
        for action, watch in self.watches.items():
            if watch.status is not None:
                goals = [{'id': goal_id_hex(s.goal_info.goal_id), 'status': GOAL_STATUS.get(s.status, str(s.status))}
                         for s in watch.status.status_list]
                send({'event': 'action_status', 'action': action, 'goals': goals})
                watch.status = None
            if watch.feedback is not None:
                send({'event': 'action_feedback', 'action': action,
                      'goal_id': goal_id_hex(watch.feedback.goal_id),
                      'feedback': to_dict(watch.feedback.feedback), 'count': watch.feedback_count})
                watch.feedback = None

    def dispatch(self, line: str):
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get('id')
            result = self.handlers[req['op']](req)
            if result is not DEFERRED:
                send({'id': req_id, 'result': result})
        except PanelError as e:
            send({'id': req_id, 'error': str(e)})
        except Exception as e:  # 请求错误回传给扩展，不中断后端
            send({'id': req_id, 'error': f'{type(e).__name__}: {e}'})

    def list_topics(self, _req):
        return [{'name': name, 'types': types}
                for name, types in self.get_topic_names_and_types()]

    def list_nodes(self, _req):
        return [{'name': name, 'namespace': ns, 'full_name': join_name(ns, name)}
                for name, ns in self.visible_nodes()]

    def node_info(self, req):
        name, ns = req['name'], req['namespace']

        def pack(pairs):
            return [{'name': n, 'types': t} for n, t in pairs]

        return {
            'publishers': pack(self.get_publisher_names_and_types_by_node(name, ns)),
            'subscribers': pack(self.get_subscriber_names_and_types_by_node(name, ns)),
            'services': pack(self.get_service_names_and_types_by_node(name, ns)),
            'actions': pack(get_action_server_names_and_types_by_node(self, name, ns)),
        }

    def visible_nodes(self):
        """返回 (name, namespace) 列表，排除自身和 `_` 开头的隐藏节点（与 ros2 node list 一致）。"""
        own = self.get_name()
        return [(n, ns) for n, ns in self.get_node_names_and_namespaces()
                if n != own and not n.startswith('_')]

    def subscribe(self, req):
        topic, msg_type = req['topic'], req['type']
        if topic not in self.taps:
            # 先创建 tap 再绑定回调，回调里直接更新 tap。
            tap = TopicTap(None, msg_type)
            tap.subscription = self.create_subscription(
                get_message(msg_type), topic, tap.on_message, SUB_QOS)
            self.taps[topic] = tap
        return True

    def unsubscribe(self, req):
        tap = self.taps.pop(req['topic'], None)
        if tap:
            self.destroy_subscription(tap.subscription)
        return True

    def message_template(self, req):
        msg = get_message(req['type'])()
        return fill_time_now(msg, message_to_ordereddict(msg))

    def publish(self, req):
        """按 data 构造消息并发布；rate > 0 时循环发布，否则单发。"""
        topic, msg_type = req['topic'], req['type']
        qos = req.get('qos', {})
        reliability = qos.get('reliability', 'reliable')
        durability = qos.get('durability', 'volatile')
        qos_key = f'{reliability}/{durability}'
        msg_cls = get_message(msg_type)
        # 先构造消息，字段错误时直接报错，不影响正在进行的发布。
        msg = msg_cls()
        stamp_setters = set_message_fields(msg, req.get('data', {}),
                                           expand_header_auto=True, expand_time_now=True)

        pub = self.pubs.get(topic)
        if pub and (pub.type != msg_type or pub.qos_key != qos_key):
            self.close_publisher(req)
            pub = None
        created = pub is None
        if created:
            profile = QoSProfile(depth=10,
                                 reliability=ReliabilityPolicy[reliability.upper()],
                                 durability=DurabilityPolicy[durability.upper()])
            pub = TopicPub(self.create_publisher(msg_cls, topic, profile), msg_type, qos_key,
                           self.get_clock())
            self.pubs[topic] = pub

        self.stop_publish(req)
        pub.msg = msg
        pub.stamp_setters = stamp_setters
        rate = float(req.get('rate', 0))
        if rate > 0:
            pub.timer = self.create_timer(1.0 / rate, pub.publish)
        elif created:
            # 新发布者立即发送会因订阅者尚未发现而丢失，延迟一次。
            def once():
                self.stop_publish(req)
                pub.publish()
            pub.timer = self.create_timer(FIRST_PUBLISH_DELAY_S, once)
        else:
            pub.publish()
        return True

    def stop_publish(self, req):
        pub = self.pubs.get(req['topic'])
        if pub and pub.timer:
            self.destroy_timer(pub.timer)
            pub.timer = None
        return True

    def close_publisher(self, req):
        self.stop_publish(req)
        pub = self.pubs.pop(req['topic'], None)
        if pub:
            self.destroy_publisher(pub.publisher)
        return True

    def list_services(self, _req):
        return self.served(self.get_service_names_and_types_by_node)

    def service_template(self, req):
        request = get_service(req['type']).Request()
        return fill_time_now(request, message_to_ordereddict(request))

    def call_service(self, req):
        """异步调用服务，完成或超时后由 check_calls 响应。"""
        name, srv_type = req['service'], req['type']
        # 服务不存在时直接报错，避免请求挂起后在服务上线时被意外执行。
        if name not in {s['name'] for s in self.list_services(req)}:
            raise PanelError('服务不可用')
        srv_cls = get_service(srv_type)
        request = self.build_message(srv_cls.Request, req.get('data', {}))
        client = self.srv_clients.get((name, srv_type))
        if client is None:
            client = self.create_client(srv_cls, name)
            self.srv_clients[(name, srv_type)] = client
        future = client.call_async(request)

        def on_timeout():
            client.remove_pending_request(future)
            return '调用超时'

        self.calls.append(PendingCall(
            req['id'], future, float(req.get('timeout', 5)),
            lambda r, ms: {'response': to_dict(r), 'elapsed_ms': ms}, on_timeout))
        return DEFERRED

    def list_actions(self, _req):
        return self.served(lambda node, ns: get_action_server_names_and_types_by_node(self, node, ns))

    def action_template(self, req):
        goal = get_action(req['type']).Goal()
        return fill_time_now(goal, message_to_ordereddict(goal))

    def watch_action(self, req):
        action = req['action']
        if action not in self.watches:
            impl = get_action(req['type']).Impl
            watch = ActionWatch()
            watch.subscriptions = [
                self.create_subscription(GoalStatusArray, f'{action}/_action/status',
                                         watch.on_status, STATUS_QOS),
                self.create_subscription(impl.FeedbackMessage, f'{action}/_action/feedback',
                                         watch.on_feedback, SUB_QOS),
            ]
            self.watches[action] = watch
        return True

    def unwatch_action(self, req):
        """停止观察；本后端发出的目标仍在执行时一并取消（同 ros2 action send_goal 的 Ctrl+C）。"""
        action = req['action']
        watch = self.watches.pop(action, None)
        for sub in watch.subscriptions if watch else []:
            self.destroy_subscription(sub)
        if self.goals.get(action):
            self.goals[action].cancel_goal_async()
        return True

    def send_goal(self, req):
        """发送目标，接受与否由 check_calls 响应；结果以 action_result 事件推送。"""
        action, action_type = req['action'], req['type']
        if action in self.goals:
            raise PanelError('已有目标在执行，请先取消')
        # 服务端不存在时直接报错，避免目标挂起后在服务端上线时被意外执行。
        if action not in {a['name'] for a in self.list_actions(req)}:
            raise PanelError('动作服务端不可用')
        action_cls = get_action(action_type)
        goal = self.build_message(action_cls.Goal, req.get('data', {}))
        client = self.action_clients.get((action, action_type))
        if client is None:
            client = ActionClient(self, action_cls, action)
            self.action_clients[(action, action_type)] = client
        future = client.send_goal_async(goal)
        self.goals[action] = None
        future.add_done_callback(lambda f: f.exception() and self.goals.pop(action, None))

        def on_done(handle, elapsed_ms):
            if not handle.accepted:
                self.goals.pop(action, None)
                return {'accepted': False}
            self.goals[action] = handle
            handle.get_result_async().add_done_callback(
                lambda f: self.on_goal_result(action, handle, f))
            return {'accepted': True, 'goal_id': goal_id_hex(handle.goal_id), 'elapsed_ms': elapsed_ms}

        def on_timeout():
            # 销毁客户端以丢弃挂起的目标请求，防止之后被服务端接受而无人跟踪。
            self.goals.pop(action, None)
            self.action_clients.pop((action, action_type), None)
            client.destroy()
            return '目标请求超时'

        self.calls.append(PendingCall(req['id'], future, float(req.get('timeout', 5)), on_done, on_timeout))
        return DEFERRED

    def on_goal_result(self, action, handle, future):
        if self.goals.get(action) is handle:
            del self.goals[action]
        response = future.result()
        send({'event': 'action_result', 'action': action, 'goal_id': goal_id_hex(handle.goal_id),
              'status': GOAL_STATUS.get(response.status, str(response.status)),
              'result': to_dict(response.result)})

    def cancel_goal(self, req):
        handle = self.goals.get(req['action'])
        if not handle:
            raise PanelError('没有正在执行的目标')
        handle.cancel_goal_async()
        return True

    def check_calls(self):
        for call in list(self.calls):
            if call.future.done():
                exc = call.future.exception()
                if exc:
                    send({'id': call.req_id, 'error': f'{type(exc).__name__}: {exc}'})
                else:
                    send({'id': call.req_id, 'result': call.on_done(call.future.result(), call.elapsed_ms)})
            elif time.monotonic() > call.deadline:
                send({'id': call.req_id, 'error': call.on_timeout()})
            else:
                continue
            self.calls.remove(call)

    def served(self, query):
        """汇总各节点提供的服务端（服务或动作），不含客户端与本节点。

        Args:
            query: 按 (name, namespace) 返回 [(名称, 类型列表)] 的图查询函数。
        """
        merged = {}
        for node, ns in self.visible_nodes():
            try:
                pairs = query(node, ns)
            except Exception:  # 节点在两次图查询之间退出
                continue
            for name, types in pairs:
                merged.setdefault(name, types)
        return [{'name': n, 'types': t} for n, t in merged.items()]

    def build_message(self, msg_cls, data):
        """按 JSON 数据构造消息，now/auto 时间戳填为当前时间。"""
        msg = msg_cls()
        now = self.get_clock().now().to_msg()
        for set_stamp in set_message_fields(msg, data, expand_header_auto=True, expand_time_now=True):
            set_stamp(now)
        return msg

    def push_status(self):
        """节点、话题或服务的名称集合变化时推送状态，签名供扩展判断是否刷新侧边栏。"""
        nodes = sorted(join_name(ns, n) for n, ns in self.visible_nodes())
        topics = sorted(name for name, _ in self.get_topic_names_and_types())
        services = sorted(name for name, _ in self.get_service_names_and_types())
        signature = zlib.crc32('\n'.join(nodes + ['|'] + topics + ['|'] + services).encode())
        if signature == self.graph_signature:
            return
        self.graph_signature = signature
        send({'event': 'status',
              'domain_id': int(os.environ.get('ROS_DOMAIN_ID', '0')),
              'node_count': len(nodes),
              'topic_count': len(topics),
              'signature': signature})


def fill_time_now(msg, data):
    """把模板中所有 builtin_interfaces/Time 字段替换为 "now"（递归子消息）。"""
    for name in msg.get_fields_and_field_types():
        field = getattr(msg, name)
        if isinstance(field, Time):
            data[name] = 'now'
        elif hasattr(field, 'get_fields_and_field_types'):
            fill_time_now(field, data[name])
    return data


def goal_id_hex(goal_id) -> str:
    """目标 UUID 取前 8 位十六进制，便于界面区分。"""
    return bytes(goal_id.uuid).hex()[:8]


def to_dict(msg):
    return message_to_ordereddict(msg, truncate_length=TRUNCATE_LENGTH)


def join_name(namespace: str, name: str) -> str:
    return f'/{name}' if namespace == '/' else f'{namespace}/{name}'


def send(obj):
    # default=str 兜底 bytes 等无法直接序列化的字段。
    sys.stdout.write(json.dumps(obj, default=str) + '\n')
    sys.stdout.flush()


def main():
    rclpy.init()
    node = PanelBackend()
    try:
        rclpy.spin(node)
    except (SystemExit, KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        node.destroy_node()
        rclpy.try_shutdown()


if __name__ == '__main__':
    main()
