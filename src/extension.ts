import * as vscode from 'vscode';
import { BackendClient, StatusEvent, TopicInfo } from './backendClient';
import { TopicPanel } from './topicPanel';

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('ROS 2 Panel');
  const client = new BackendClient(context.extensionPath, log);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);

  const restart = () => {
    setStatusText(status, undefined);
    client.start();
    TopicPanel.resubscribeAll(client);
  };

  context.subscriptions.push(
    log, client, status,
    client.onStatus((s) => setStatusText(status, s)),
    client.onExit(() => {
      status.text = '$(error) ROS 2 离线';
      status.tooltip = '后端已退出，点击重启（详情见输出面板 ROS 2 Panel）';
      status.command = 'ros2Panel.restartBackend';
    }),
    vscode.commands.registerCommand('ros2Panel.echoTopic', () => pickAndEcho(client)),
    vscode.commands.registerCommand('ros2Panel.restartBackend', restart),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ros2Panel')) {
        restart();
      }
    }),
  );

  status.show();
  restart();
}

export function deactivate(): void {}

/** 刷新状态栏；s 为空表示后端正在启动。 */
function setStatusText(item: vscode.StatusBarItem, s: StatusEvent | undefined): void {
  item.command = 'ros2Panel.echoTopic';
  if (!s) {
    item.text = '$(sync~spin) ROS 2';
    item.tooltip = '后端启动中…';
    return;
  }
  item.text = `$(radio-tower) ROS 2  D:${s.domain_id}  N:${s.node_count}`;
  item.tooltip = `ROS_DOMAIN_ID=${s.domain_id}\n节点 ${s.node_count} 个，话题 ${s.topic_count} 个\n点击查看话题`;
}

/** 弹出话题选择框，选中后打开实时查看面板。 */
async function pickAndEcho(client: BackendClient): Promise<void> {
  try {
    const topics = await client.request<TopicInfo[]>('list_topics');
    const items = topics
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({ label: t.name, description: t.types[0], type: t.types[0] }));
    const picked = await vscode.window.showQuickPick(items, { placeHolder: '选择要查看的话题', matchOnDescription: true });
    if (picked) {
      await TopicPanel.show(client, picked.label, picked.type);
    }
  } catch (e) {
    vscode.window.showErrorMessage(`ROS 2 Panel: ${(e as Error).message}`);
  }
}
