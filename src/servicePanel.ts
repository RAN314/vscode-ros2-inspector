import * as vscode from 'vscode';
import { BackendClient } from './backendClient';
import { escapeHtml, makeNonce } from './webview';

/** 后端返回的调用结果。 */
interface CallResult {
  response: unknown;
  elapsed_ms: number;
}

/**
 * @brief 单个服务的调用 Webview：编辑请求 JSON、设置超时、显示响应与耗时。
 */
export class ServicePanel {
  private static readonly panels = new Map<string, ServicePanel>();

  private readonly panel: vscode.WebviewPanel;

  /**
   * @brief 打开（或聚焦已有的）调用面板，编辑框预填请求模板。
   * @param client 后端客户端。
   * @param service 服务名。
   * @param type 服务类型，如 `std_srvs/srv/Trigger`。
   * @exception Error 服务类型无法加载时。
   */
  static async show(client: BackendClient, service: string, type: string): Promise<void> {
    const existing = ServicePanel.panels.get(service);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    const template = await client.request<unknown>('service_template', { type });
    ServicePanel.panels.set(service, new ServicePanel(client, service, type, JSON.stringify(template, null, 2)));
  }

  private constructor(private readonly client: BackendClient, private readonly service: string,
                      private readonly type: string, template: string) {
    this.panel = vscode.window.createWebviewPanel('ros2Panel.service', `调用 ${service}`, vscode.ViewColumn.Active,
                                                  { enableScripts: true, retainContextWhenHidden: true });
    this.panel.webview.html = renderHtml(service, type, template);
    const listener = this.panel.webview.onDidReceiveMessage((m) => this.call(m.text, m.timeout));
    this.panel.onDidDispose(() => {
      listener.dispose();
      ServicePanel.panels.delete(service);
    });
  }

  private async call(text: string, timeout: number): Promise<void> {
    try {
      const data = JSON.parse(text);
      this.post({ kind: 'state', text: '调用中…' });
      const result = await this.client.request<CallResult>('call_service',
        { service: this.service, type: this.type, data, timeout });
      this.post({ kind: 'response', text: `完成，耗时 ${result.elapsed_ms.toFixed(1)} ms`,
                  response: JSON.stringify(result.response, null, 2) });
    } catch (e) {
      this.post({ kind: 'error', text: (e as Error).message });
    }
  }

  private post(msg: object): void {
    this.panel.webview.postMessage(msg);
  }
}

/** 生成面板 HTML：请求编辑框、超时与调用按钮、状态行和响应区。 */
function renderHtml(service: string, type: string, template: string): string {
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
  .type, .hint { color: var(--vscode-descriptionForeground); }
  textarea { width: 100%; height: 30vh; margin: .5em 0; box-sizing: border-box; font: inherit;
             color: var(--vscode-input-foreground); background: var(--vscode-input-background);
             border: 1px solid var(--vscode-input-border, transparent); }
  .controls { display: flex; gap: 1em; align-items: center; }
  input { width: 5em; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
          border: 1px solid var(--vscode-input-border, transparent); font: inherit; }
  button { color: var(--vscode-button-foreground); background: var(--vscode-button-background);
           border: none; padding: 2px 12px; cursor: pointer; }
  #state { margin-top: .5em; }
  .error { color: var(--vscode-errorForeground); }
  pre { white-space: pre-wrap; word-break: break-all; border-top: 1px solid var(--vscode-panel-border);
        padding-top: .5em; }
</style>
</head>
<body>
<header>
  <b>${escapeHtml(service)}</b>
  <span class="type">${escapeHtml(type)}</span>
</header>
<textarea id="text" spellcheck="false">${escapeHtml(template)}</textarea>
<div class="controls">
  <label>超时 <input id="timeout" type="number" min="0.1" step="any" value="5"> 秒</label>
  <button id="call">调用</button>
  <span class="hint">时间字段写 "now"、Header 写 "auto" 自动填当前时间</span>
</div>
<div id="state">未调用</div>
<pre id="response"></pre>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  $('call').onclick = () => vscode.postMessage({ text: $('text').value, timeout: Number($('timeout').value) || 5 });
  window.addEventListener('message', (e) => {
    const msg = e.data;
    $('state').textContent = msg.text;
    $('state').className = msg.kind === 'error' ? 'error' : '';
    if (msg.kind === 'response') {
      $('response').textContent = msg.response;
    }
  });
</script>
</body>
</html>`;
}
