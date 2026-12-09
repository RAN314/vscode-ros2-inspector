import * as vscode from 'vscode';
import { BackendClient } from './backendClient';
import { escapeHtml, makeNonce } from './webview';

/** Webview 发来的发布请求。 */
interface PublishRequest {
  cmd: 'publish';
  text: string;  // 消息 JSON 文本
  rate: number;  // 0 表示单发
  reliability: string;
  durability: string;
}

/**
 * @brief 单个话题的发布 Webview：JSON 编辑、频率与 QoS 设置；关闭时销毁发布者。
 */
export class PublishPanel {
  private static readonly panels = new Map<string, PublishPanel>();

  private readonly panel: vscode.WebviewPanel;

  /**
   * @brief 打开（或聚焦已有的）发布面板，编辑框预填消息模板。
   * @param client 后端客户端。
   * @param topic 话题名。
   * @param type 消息类型，如 `geometry_msgs/msg/Twist`。
   * @exception Error 消息类型无法加载时。
   */
  static async show(client: BackendClient, topic: string, type: string): Promise<void> {
    const existing = PublishPanel.panels.get(topic);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    const template = await client.request<unknown>('message_template', { type });
    PublishPanel.panels.set(topic, new PublishPanel(client, topic, type, JSON.stringify(template, null, 2)));
  }

  private constructor(private readonly client: BackendClient, private readonly topic: string,
                      private readonly type: string, template: string) {
    this.panel = vscode.window.createWebviewPanel('ros2Panel.publish', `发布 ${topic}`, vscode.ViewColumn.Active,
                                                  { enableScripts: true, retainContextWhenHidden: true });
    this.panel.webview.html = renderHtml(topic, type, template);
    const listeners = [
      client.onPublished((e) => {
        if (e.topic === topic) {
          this.post({ kind: 'count', count: e.count });
        }
      }),
      // 后端重启后发布者已不存在，界面回到停止状态。
      client.onExit(() => this.post({ kind: 'state', text: '后端已退出，发布已停止' })),
      this.panel.webview.onDidReceiveMessage((m) => this.onWebviewMessage(m)),
    ];
    this.panel.onDidDispose(() => {
      listeners.forEach((l) => l.dispose());
      PublishPanel.panels.delete(topic);
      client.request('close_publisher', { topic }).catch(() => undefined);
    });
  }

  private async onWebviewMessage(m: PublishRequest | { cmd: 'stop' }): Promise<void> {
    try {
      if (m.cmd === 'stop') {
        await this.client.request('stop_publish', { topic: this.topic });
        this.post({ kind: 'state', text: '已停止' });
        return;
      }
      const data = JSON.parse(m.text);
      await this.client.request('publish', {
        topic: this.topic, type: this.type, data, rate: m.rate,
        qos: { reliability: m.reliability, durability: m.durability },
      });
      this.post({ kind: 'state', text: m.rate > 0 ? `循环发布中 ${m.rate} Hz` : '已单发' });
    } catch (e) {
      this.post({ kind: 'error', text: (e as Error).message });
    }
  }

  private post(msg: object): void {
    this.panel.webview.postMessage(msg);
  }
}

/** 生成面板 HTML：JSON 编辑框、频率与 QoS 选择、发布/停止按钮和状态行。 */
function renderHtml(topic: string, type: string, template: string): string {
  const nonce = makeNonce();
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
  header { display: flex; gap: 1.5em; padding-bottom: .5em; border-bottom: 1px solid var(--vscode-panel-border); }
  .type { color: var(--vscode-descriptionForeground); }
  textarea { width: 100%; height: 50vh; margin: .5em 0; box-sizing: border-box; font: inherit;
             color: var(--vscode-input-foreground); background: var(--vscode-input-background);
             border: 1px solid var(--vscode-input-border, transparent); }
  .controls { display: flex; gap: 1em; align-items: center; flex-wrap: wrap; }
  input, select { color: var(--vscode-input-foreground); background: var(--vscode-input-background);
                  border: 1px solid var(--vscode-input-border, transparent); font: inherit; }
  input { width: 5em; }
  button { color: var(--vscode-button-foreground); background: var(--vscode-button-background);
           border: none; padding: 2px 12px; cursor: pointer; }
  #state { margin-top: .5em; }
  .error { color: var(--vscode-errorForeground); }
  .hint { margin-top: .5em; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<header>
  <b>${escapeHtml(topic)}</b>
  <span class="type">${escapeHtml(type)}</span>
  <span>已发 <span id="count">0</span> 条</span>
</header>
<textarea id="text" spellcheck="false">${escapeHtml(template)}</textarea>
<div class="controls">
  <label>频率 <input id="rate" type="number" min="0" step="any" value="0"> Hz（0 为单发）</label>
  <select id="reliability">
    <option value="reliable">RELIABLE</option>
    <option value="best_effort">BEST_EFFORT</option>
  </select>
  <select id="durability">
    <option value="volatile">VOLATILE</option>
    <option value="transient_local">TRANSIENT_LOCAL</option>
  </select>
  <button id="publish">发布</button>
  <button id="stop">停止</button>
</div>
<div class="hint">时间字段写 "now"、Header 写 "auto"，每次发布时自动填当前时间</div>
<div id="state">未发布</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  $('publish').onclick = () => vscode.postMessage({
    cmd: 'publish', text: $('text').value, rate: Number($('rate').value) || 0,
    reliability: $('reliability').value, durability: $('durability').value,
  });
  $('stop').onclick = () => vscode.postMessage({ cmd: 'stop' });
  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.kind === 'count') {
      $('count').textContent = msg.count;
      return;
    }
    $('state').textContent = msg.text;
    $('state').className = msg.kind === 'error' ? 'error' : '';
  });
</script>
</body>
</html>`;
}
