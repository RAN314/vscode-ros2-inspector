import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { BackendClient, MessageEvent } from './backendClient';

/**
 * @brief 单个话题的实时查看 Webview；打开时订阅，关闭时取消订阅。
 */
export class TopicPanel {
  private static readonly panels = new Map<string, TopicPanel>();

  private readonly panel: vscode.WebviewPanel;

  private readonly listener: vscode.Disposable;

  /**
   * @brief 打开（或聚焦已有的）话题面板。
   * @param client 后端客户端。
   * @param topic 话题名。
   * @param type 消息类型，如 `std_msgs/msg/String`。
   */
  static async show(client: BackendClient, topic: string, type: string): Promise<void> {
    const existing = TopicPanel.panels.get(topic);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    await client.request('subscribe', { topic, type });
    TopicPanel.panels.set(topic, new TopicPanel(client, topic, type));
  }

  /**
   * @brief 后端重启后重新订阅所有已打开的话题。
   * @param client 后端客户端。
   */
  static resubscribeAll(client: BackendClient): void {
    TopicPanel.panels.forEach((p) => {
      client.request('subscribe', { topic: p.topic, type: p.type }).catch(() => undefined);
    });
  }

  private constructor(private readonly client: BackendClient, private readonly topic: string,
                      private readonly type: string) {
    this.panel = vscode.window.createWebviewPanel('ros2Panel.topic', topic, vscode.ViewColumn.Active,
                                                  { enableScripts: true, retainContextWhenHidden: true });
    this.panel.webview.html = renderHtml(topic, type);
    this.listener = client.onMessage((msg: MessageEvent) => {
      if (msg.topic === topic) {
        this.panel.webview.postMessage(msg);
      }
    });
    this.panel.onDidDispose(() => {
      this.listener.dispose();
      TopicPanel.panels.delete(topic);
      client.request('unsubscribe', { topic }).catch(() => undefined);
    });
  }
}

/** 生成面板 HTML：频率/计数头部、暂停按钮和 JSON 正文。 */
function renderHtml(topic: string, type: string): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
  header { display: flex; gap: 1.5em; align-items: center; padding-bottom: .5em;
           border-bottom: 1px solid var(--vscode-panel-border); }
  .type { color: var(--vscode-descriptionForeground); }
  pre { white-space: pre-wrap; word-break: break-all; }
  button { color: var(--vscode-button-foreground); background: var(--vscode-button-background);
           border: none; padding: 2px 10px; cursor: pointer; }
</style>
</head>
<body>
<header>
  <b>${escapeHtml(topic)}</b>
  <span class="type">${escapeHtml(type)}</span>
  <span id="hz">-- Hz</span>
  <span id="count">0 条</span>
  <button id="pause">暂停</button>
</header>
<pre id="data">等待消息…</pre>
<script nonce="${nonce}">
  const hz = document.getElementById('hz');
  const count = document.getElementById('count');
  const data = document.getElementById('data');
  const pause = document.getElementById('pause');
  let paused = false;
  pause.onclick = () => {
    paused = !paused;
    pause.textContent = paused ? '继续' : '暂停';
  };
  window.addEventListener('message', (e) => {
    const msg = e.data;
    hz.textContent = msg.hz.toFixed(1) + ' Hz';
    count.textContent = msg.count + ' 条';
    if (!paused) {
      data.textContent = JSON.stringify(msg.data, null, 2);
    }
  });
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}
