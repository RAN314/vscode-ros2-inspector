import * as vscode from 'vscode';
import { ActionEvent, BackendClient } from './backendClient';
import { escapeHtml, makeNonce } from './webview';

/** 后端返回的目标发送结果。 */
interface GoalResponse {
  accepted: boolean;
  goal_id?: string;
}

/**
 * @brief 单个动作的 Webview：被动观察目标状态与反馈，并可发送/取消自己的目标。
 *
 * 关闭面板时后端停止观察，并取消本面板仍在执行的目标。
 */
export class ActionPanel {
  private static readonly panels = new Map<string, ActionPanel>();

  private readonly panel: vscode.WebviewPanel;

  /**
   * @brief 打开（或聚焦已有的）动作面板，编辑框预填目标模板并开始观察。
   * @param client 后端客户端。
   * @param action 动作名。
   * @param type 动作类型，如 `example_interfaces/action/Fibonacci`。
   * @exception Error 动作类型无法加载时。
   */
  static async show(client: BackendClient, action: string, type: string): Promise<void> {
    const existing = ActionPanel.panels.get(action);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    const template = await client.request<unknown>('action_template', { type });
    await client.request('watch_action', { action, type });
    ActionPanel.panels.set(action, new ActionPanel(client, action, type, JSON.stringify(template, null, 2)));
  }

  /**
   * @brief 后端重启后重新观察所有已打开的动作。
   * @param client 后端客户端。
   */
  static rewatchAll(client: BackendClient): void {
    ActionPanel.panels.forEach((p) => {
      client.request('watch_action', { action: p.action, type: p.type }).catch(() => undefined);
    });
  }

  private constructor(private readonly client: BackendClient, private readonly action: string,
                      private readonly type: string, template: string) {
    this.panel = vscode.window.createWebviewPanel('ros2Panel.action', `动作 ${action}`, vscode.ViewColumn.Active,
                                                  { enableScripts: true, retainContextWhenHidden: true });
    this.panel.webview.html = renderHtml(action, type, template);
    const listeners = [
      client.onAction((e: ActionEvent) => {
        if (e.action === action) {
          this.post(e);
        }
      }),
      client.onExit(() => this.post({ event: 'state', kind: 'error', text: '后端已退出，目标跟踪已中断' })),
      this.panel.webview.onDidReceiveMessage((m) => this.onWebviewMessage(m)),
    ];
    this.panel.onDidDispose(() => {
      listeners.forEach((l) => l.dispose());
      ActionPanel.panels.delete(action);
      client.request('unwatch_action', { action }).catch(() => undefined);
    });
  }

  private async onWebviewMessage(m: { cmd: 'send'; text: string } | { cmd: 'cancel' }): Promise<void> {
    try {
      if (m.cmd === 'cancel') {
        await this.client.request('cancel_goal', { action: this.action });
        this.post({ event: 'state', kind: 'info', text: '已请求取消' });
        return;
      }
      const data = JSON.parse(m.text);
      const res = await this.client.request<GoalResponse>('send_goal', { action: this.action, type: this.type, data });
      this.post(res.accepted
        ? { event: 'state', kind: 'info', text: `目标 ${res.goal_id} 已接受`, goalId: res.goal_id }
        : { event: 'state', kind: 'error', text: '目标被拒绝' });
    } catch (e) {
      this.post({ event: 'state', kind: 'error', text: (e as Error).message });
    }
  }

  private post(msg: object): void {
    this.panel.webview.postMessage(msg);
  }
}

/** 生成面板 HTML：目标编辑、发送/取消按钮、状态行、目标列表、最新反馈与结果。 */
function renderHtml(action: string, type: string, template: string): string {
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
  .type, .hint, .muted { color: var(--vscode-descriptionForeground); }
  textarea { width: 100%; height: 20vh; margin: .5em 0; box-sizing: border-box; font: inherit;
             color: var(--vscode-input-foreground); background: var(--vscode-input-background);
             border: 1px solid var(--vscode-input-border, transparent); }
  .controls { display: flex; gap: 1em; align-items: center; }
  button { color: var(--vscode-button-foreground); background: var(--vscode-button-background);
           border: none; padding: 2px 12px; cursor: pointer; }
  #cancel { background: var(--vscode-inputValidation-errorBackground, #a1260d);
            border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100); font-weight: bold; }
  #state { margin-top: .5em; }
  .error { color: var(--vscode-errorForeground); }
  h4 { margin: 1em 0 .3em; border-top: 1px solid var(--vscode-panel-border); padding-top: .5em; }
  pre { white-space: pre-wrap; word-break: break-all; margin: 0; }
  .mine { font-weight: bold; }
</style>
</head>
<body>
<header>
  <b>${escapeHtml(action)}</b>
  <span class="type">${escapeHtml(type)}</span>
</header>
<textarea id="text" spellcheck="false">${escapeHtml(template)}</textarea>
<div class="controls">
  <button id="send">发送目标</button>
  <button id="cancel">取消目标</button>
  <span class="hint">时间字段写 "now"、Header 写 "auto" 自动填当前时间；关闭面板会取消本面板的目标</span>
</div>
<div id="state">未发送</div>
<h4>目标状态 <span class="muted">（含其他节点发出的目标，加粗为本面板）</span></h4>
<pre id="goals" class="muted">暂无</pre>
<h4>最新反馈 <span id="fbinfo" class="muted"></span></h4>
<pre id="feedback" class="muted">暂无</pre>
<h4>结果 <span id="resinfo" class="muted"></span></h4>
<pre id="result" class="muted">暂无</pre>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const mine = new Set();  // 本面板发出的目标 ID
  $('send').onclick = () => vscode.postMessage({ cmd: 'send', text: $('text').value });
  $('cancel').onclick = () => vscode.postMessage({ cmd: 'cancel' });
  const tag = (id) => mine.has(id) ? id + '（本面板）' : id;
  window.addEventListener('message', (e) => {
    const msg = e.data;
    switch (msg.event) {
      case 'state':
        if (msg.goalId) mine.add(msg.goalId);
        $('state').textContent = msg.text;
        $('state').className = msg.kind === 'error' ? 'error' : '';
        break;
      case 'action_status':
        // 最新的目标排在最前，最多显示 10 个。
        $('goals').innerHTML = msg.goals.slice(-10).reverse()
          .map((g) => '<span class="' + (mine.has(g.id) ? 'mine' : '') + '">' + tag(g.id) + '  ' + g.status + '</span>')
          .join('\\n') || '暂无';
        break;
      case 'action_feedback':
        $('fbinfo').textContent = '目标 ' + tag(msg.goal_id) + '，累计 ' + msg.count + ' 条';
        $('feedback').textContent = JSON.stringify(msg.feedback, null, 2);
        break;
      case 'action_result':
        $('resinfo').textContent = '目标 ' + tag(msg.goal_id) + '  ' + msg.status;
        $('result').textContent = JSON.stringify(msg.result, null, 2);
        $('state').textContent = '目标 ' + msg.goal_id + ' 结束：' + msg.status;
        $('state').className = msg.status === 'SUCCEEDED' ? '' : 'error';
        break;
    }
  });
</script>
</body>
</html>`;
}
