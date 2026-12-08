#!/usr/bin/env python3
"""VS Code ROS 2 面板的 rclpy 后端。

通过 stdin/stdout 与扩展交换 JSON-lines：
  请求：{"id": 1, "op": "list_topics"}
  响应：{"id": 1, "result": ...} 或 {"id": 1, "error": "..."}
  推送：{"event": "message" | "status", ...}

所有 ROS 操作和 stdout 写入都在 rclpy 主线程的定时器中完成，
stdin 读取线程只负责把请求放入队列。
"""

import json
import os
import queue
import sys
import threading
import time
from collections import deque

import rclpy
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from rclpy.qos import QoSProfile, ReliabilityPolicy, DurabilityPolicy
from rosidl_runtime_py.convert import message_to_ordereddict
from rosidl_runtime_py.utilities import get_message

FLUSH_PERIOD_S = 0.1  # 消息推送与请求处理周期
STATUS_PERIOD_S = 2.0  # 状态推送周期
HZ_WINDOW = 50  # 频率统计窗口（消息条数）
TRUNCATE_LENGTH = 64  # 数组与字符串截断长度，避免图像等大消息刷屏

# BEST_EFFORT + VOLATILE 可以匹配任意发布者 QoS，代价是收不到 latched 历史消息。
SUB_QOS = QoSProfile(
    depth=10,
    reliability=ReliabilityPolicy.BEST_EFFORT,
    durability=DurabilityPolicy.VOLATILE,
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


class PanelBackend(Node):
    """处理扩展请求、管理话题订阅并定期推送消息与状态。"""

    def __init__(self):
        super().__init__(f'vscode_ros2_panel_{os.getpid()}')
        self.requests = queue.Queue()
        self.taps = {}  # 话题名 -> TopicTap
        self.handlers = {
            'list_topics': self.list_topics,
            'subscribe': self.subscribe,
            'unsubscribe': self.unsubscribe,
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
        for topic, tap in self.taps.items():
            if tap.latest is None:
                continue
            data = message_to_ordereddict(tap.latest, truncate_length=TRUNCATE_LENGTH)
            tap.latest = None
            send({'event': 'message', 'topic': topic, 'data': data,
                  'hz': tap.hz(), 'count': tap.count})

    def dispatch(self, line: str):
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get('id')
            result = self.handlers[req['op']](req)
            send({'id': req_id, 'result': result})
        except Exception as e:  # 请求错误回传给扩展，不中断后端
            send({'id': req_id, 'error': f'{type(e).__name__}: {e}'})

    def list_topics(self, _req):
        return [{'name': name, 'types': types}
                for name, types in self.get_topic_names_and_types()]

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

    def push_status(self):
        own = self.get_name()
        nodes = [n for n, _ in self.get_node_names_and_namespaces() if n != own]
        send({'event': 'status',
              'domain_id': int(os.environ.get('ROS_DOMAIN_ID', '0')),
              'node_count': len(nodes),
              'topic_count': len(self.get_topic_names_and_types())})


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
