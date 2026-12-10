import * as cp from 'child_process';
import * as path from 'path';
import * as readline from 'readline';
import * as vscode from 'vscode';
import { listSetupScripts } from './setupScripts';

/** 后端推送的话题消息。 */
export interface MessageEvent {
  event: 'message';
  topic: string;
  data: unknown;
  hz: number;
  count: number;
}

/** 后端推送的发布计数。 */
export interface PublishedEvent {
  event: 'published';
  topic: string;
  count: number;
}

/** 后端推送的动作事件：目标状态列表、最新反馈、本后端目标的结果。 */
export type ActionEvent =
  | { event: 'action_status'; action: string; goals: { id: string; status: string }[] }
  | { event: 'action_feedback'; action: string; goal_id: string; feedback: unknown; count: number }
  | { event: 'action_result'; action: string; goal_id: string; status: string; result: unknown };

/** 后端推送的 ROS 图状态。 */
export interface StatusEvent {
  event: 'status';
  domain_id: number;
  node_count: number;
  topic_count: number;
  signature: number;  // 节点/话题/服务名称集合的签名，变化时刷新侧边栏
}

/** 话题名与类型列表。 */
export interface TopicInfo {
  name: string;
  types: string[];
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/**
 * @brief 管理 rclpy 后端子进程，并封装 JSON-lines 请求/推送协议。
 */
export class BackendClient implements vscode.Disposable {
  private proc?: cp.ChildProcess;
  private nextId = 1;
  private pending = new Map<number, Pending>();

  private readonly onMessageEmitter = new vscode.EventEmitter<MessageEvent>();
  private readonly onPublishedEmitter = new vscode.EventEmitter<PublishedEvent>();
  private readonly onActionEmitter = new vscode.EventEmitter<ActionEvent>();
  private readonly onStatusEmitter = new vscode.EventEmitter<StatusEvent>();
  private readonly onExitEmitter = new vscode.EventEmitter<void>();

  /** 话题消息到达。 */
  readonly onMessage = this.onMessageEmitter.event;

  /** 发布计数更新到达。 */
  readonly onPublished = this.onPublishedEmitter.event;

  /** 动作状态、反馈或结果到达。 */
  readonly onAction = this.onActionEmitter.event;

  /** 状态更新到达。 */
  readonly onStatus = this.onStatusEmitter.event;

  /** 后端进程退出。 */
  readonly onExit = this.onExitEmitter.event;

  /**
   * @brief 构造客户端。
   * @param extensionPath 扩展安装目录，用于定位后端脚本。
   * @param log 输出通道，记录后端 stderr 与启动信息。
   */
  constructor(private readonly extensionPath: string, private readonly log: vscode.OutputChannel) {}

  /**
   * @brief 启动后端；已在运行时先停止旧进程。
   */
  start(): void {
    this.stop();
    const config = vscode.workspace.getConfiguration('ros2Panel');
    const python = config.get<string>('python', 'python3');
    const script = path.join(this.extensionPath, 'backend', 'ros_backend.py');
    const sources = listSetupScripts().filter((s) => s.exists).map((s) => s.path);
    // 在 bash 中依次 source 环境后 exec，后端直接继承 ROS 环境。
    const command = [...sources.map((s) => `source ${quote(s)}`), `exec ${quote(python)} -u ${quote(script)}`]
      .join(' && ');
    this.log.appendLine(`[启动] ${command}`);

    // 配置了 domainId 时覆盖继承的 ROS_DOMAIN_ID；从桌面启动的 VS Code 不会加载 .bashrc。
    const domainId = config.get<number | null>('domainId', null);
    const env = domainId === null ? process.env : { ...process.env, ROS_DOMAIN_ID: String(domainId) };
    this.log.appendLine(`[环境] ROS_DOMAIN_ID=${env.ROS_DOMAIN_ID ?? '未设置（默认 0）'}`);

    const proc = cp.spawn('bash', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'], env });
    this.proc = proc;
    readline.createInterface({ input: proc.stdout! }).on('line', (line) => this.onLine(line));
    proc.stderr!.on('data', (chunk) => this.log.append(chunk.toString()));
    proc.on('exit', (code) => {
      this.log.appendLine(`[退出] code=${code}`);
      if (this.proc !== proc) {
        return;
      }
      this.proc = undefined;
      this.rejectAll(new Error('后端已退出'));
      this.onExitEmitter.fire();
    });
  }

  /**
   * @brief 停止后端；关闭 stdin 让后端自行退出，同时发送 SIGINT 兜底。
   */
  stop(): void {
    const proc = this.proc;
    if (!proc) {
      return;
    }
    this.proc = undefined;
    this.rejectAll(new Error('后端已停止'));
    proc.stdin?.end();
    proc.kill('SIGINT');
  }

  /**
   * @brief 发送请求并等待响应。
   * @param op 操作名，对应后端 handlers。
   * @param args 附加参数。
   * @return 后端返回的 result。
   * @exception Error 后端未运行或返回 error 时。
   */
  request<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    if (!this.proc) {
      return Promise.reject(new Error('后端未运行'));
    }
    const id = this.nextId++;
    this.proc.stdin!.write(JSON.stringify({ id, op, ...args }) + '\n');
    return new Promise<T>((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  dispose(): void {
    this.stop();
    this.onMessageEmitter.dispose();
    this.onPublishedEmitter.dispose();
    this.onActionEmitter.dispose();
    this.onStatusEmitter.dispose();
    this.onExitEmitter.dispose();
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log.appendLine(line);  // 非协议输出（如节点自身打印）直接记录
      return;
    }
    if (msg.event === 'message') {
      this.onMessageEmitter.fire(msg);
    } else if (msg.event === 'published') {
      this.onPublishedEmitter.fire(msg);
    } else if (typeof msg.event === 'string' && msg.event.startsWith('action_')) {
      this.onActionEmitter.fire(msg);
    } else if (msg.event === 'status') {
      this.onStatusEmitter.fire(msg);
    } else if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      msg.error ? p?.reject(new Error(msg.error)) : p?.resolve(msg.result);
    }
  }

  private rejectAll(err: Error): void {
    this.pending.forEach((p) => p.reject(err));
    this.pending.clear();
  }
}

/** bash 单引号转义。 */
function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
