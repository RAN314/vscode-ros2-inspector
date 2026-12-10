import * as vscode from 'vscode';
import { ActionPanel } from './actionPanel';
import { BackendClient, StatusEvent, TopicInfo } from './backendClient';
import { GraphTreeProvider } from './graphTree';
import { PublishPanel } from './publishPanel';
import { ServicePanel } from './servicePanel';
import { addSetupScript, removeSetupScript } from './setupScripts';
import { TopicPanel } from './topicPanel';

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('ROS 2 Inspector');
  const client = new BackendClient(context.extensionPath, log);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  const tree = new GraphTreeProvider(client);
  let lastCounts = '';  // 上次的节点数/话题数，变化时自动刷新侧边栏

  const restart = () => {
    setStatusText(status, undefined);
    lastCounts = '';
    client.start();
    TopicPanel.resubscribeAll(client);
    ActionPanel.rewatchAll(client);
  };

  context.subscriptions.push(
    log, client, status,
    vscode.window.registerTreeDataProvider('ros2Panel.graph', tree),
    client.onStatus((s) => {
      setStatusText(status, s);
      const counts = `${s.node_count}/${s.topic_count}`;
      if (counts !== lastCounts) {
        lastCounts = counts;
        tree.refresh();
      }
    }),
    client.onExit(() => {
      status.text = '$(error) ROS 2 离线';
      status.tooltip = '后端已退出，点击重启（详情见输出面板 ROS 2 Inspector）';
      status.command = 'ros2Panel.restartBackend';
    }),
    vscode.commands.registerCommand('ros2Panel.echoTopic', guarded(() => pickAndEcho(client))),
    vscode.commands.registerCommand('ros2Panel.openTopic',
      guarded((topic: string, type: string) => TopicPanel.show(client, topic, type))),
    vscode.commands.registerCommand('ros2Panel.publishTopic', guarded(() => pickAndPublish(client))),
    vscode.commands.registerCommand('ros2Panel.publishTopicItem',
      guarded((e: { topic: TopicInfo }) => PublishPanel.show(client, e.topic.name, e.topic.types[0]))),
    vscode.commands.registerCommand('ros2Panel.callService', guarded(() => pickAndCall(client, tree))),
    vscode.commands.registerCommand('ros2Panel.openService',
      guarded((service: string, type: string) => ServicePanel.show(client, service, type))),
    vscode.commands.registerCommand('ros2Panel.pickAction', guarded(() => pickAndOpenAction(client))),
    vscode.commands.registerCommand('ros2Panel.openAction',
      guarded((action: string, type: string) => ActionPanel.show(client, action, type))),
    vscode.commands.registerCommand('ros2Panel.toggleInternalServices', () => {
      tree.showInternalServices = !tree.showInternalServices;
      vscode.window.setStatusBarMessage(tree.showInternalServices ? '已显示内部服务' : '已隐藏内部服务', 2000);
      tree.refresh();
    }),
    vscode.commands.registerCommand('ros2Panel.refresh', () => tree.refresh()),
    vscode.commands.registerCommand('ros2Panel.addSetupScript', addSetupScript),
    vscode.commands.registerCommand('ros2Panel.removeSetupScript',
      (e: { script: { raw: string } }) => removeSetupScript(e.script.raw)),
    vscode.commands.registerCommand('ros2Panel.restartBackend', restart),
    vscode.commands.registerCommand('ros2Panel.setDomainId', setDomainId),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ros2Panel')) {
        restart();
        tree.refresh();
      }
    }),
  );

  status.show();
  restart();
}

export function deactivate(): void {}

/** 刷新状态栏；s 为空表示后端正在启动。 */
function setStatusText(item: vscode.StatusBarItem, s: StatusEvent | undefined): void {
  item.command = 'ros2Panel.setDomainId';
  if (!s) {
    item.text = '$(sync~spin) ROS 2';
    item.tooltip = '后端启动中…';
    return;
  }
  item.text = `$(radio-tower) ROS 2  D:${s.domain_id}  N:${s.node_count}`;
  item.tooltip = `ROS_DOMAIN_ID=${s.domain_id}\n节点 ${s.node_count} 个，话题 ${s.topic_count} 个\n点击切换 Domain`;
}

/** 输入新的 Domain ID 写入 `ros2Panel.domainId`；留空表示沿用环境变量。配置变化会自动重启后端。 */
async function setDomainId(): Promise<void> {
  const config = vscode.workspace.getConfiguration('ros2Panel');
  const current = config.get<number | null>('domainId', null);
  const input = await vscode.window.showInputBox({
    prompt: 'ROS_DOMAIN_ID（0–232，留空则沿用环境变量）',
    value: current === null ? '' : String(current),
    validateInput: (v) => (v === '' || (/^\d+$/.test(v) && Number(v) <= 232) ? undefined : '请输入 0–232 的整数'),
  });
  if (input === undefined) {
    return;
  }
  // 工作区已配置该项时写回工作区，否则写用户设置。
  const target = config.inspect('domainId')?.workspaceValue !== undefined
    ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await config.update('domainId', input === '' ? null : Number(input), target);
}

/** 包装命令，异常时弹出错误提示（如后端未运行、类型无法加载）。 */
function guarded<A extends unknown[]>(task: (...args: A) => Promise<unknown>): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await task(...args);
    } catch (e) {
      vscode.window.showErrorMessage(`ROS 2 Inspector: ${(e as Error).message}`);
    }
  };
}

/** 弹出话题选择框，选中后打开实时查看面板。 */
async function pickAndEcho(client: BackendClient): Promise<void> {
  const topics = await client.request<TopicInfo[]>('list_topics');
  const picked = await vscode.window.showQuickPick(toItems(topics), { placeHolder: '选择要查看的话题', matchOnDescription: true });
  if (picked) {
    await TopicPanel.show(client, picked.label, picked.type);
  }
}

/** 弹出话题选择框（含新话题），选中后打开发布面板。 */
async function pickAndPublish(client: BackendClient): Promise<void> {
  const topics = await client.request<TopicInfo[]>('list_topics');
  const items = [{ label: '$(add) 新话题…', type: '' }, ...toItems(topics)];
  const picked = await vscode.window.showQuickPick(items, { placeHolder: '选择要发布的话题', matchOnDescription: true });
  if (!picked) {
    return;
  }
  if (picked.type) {
    await PublishPanel.show(client, picked.label, picked.type);
    return;
  }
  const topic = await vscode.window.showInputBox({
    prompt: '话题名', placeHolder: '/my_topic',
    validateInput: (v) => (/^\/?[A-Za-z_~][\w/]*$/.test(v) ? undefined : '话题名不合法'),
  });
  const type = topic && await vscode.window.showInputBox({
    prompt: '消息类型', placeHolder: 'std_msgs/msg/String',
    validateInput: (v) => (/^\w+\/msg\/\w+$/.test(v) ? undefined : '格式为 <包名>/msg/<类型>'),
  });
  if (topic && type) {
    await PublishPanel.show(client, topic, type);
  }
}

/** 弹出服务选择框（按侧边栏设置过滤内部服务），选中后打开调用面板。 */
async function pickAndCall(client: BackendClient, tree: GraphTreeProvider): Promise<void> {
  const services = tree.filterServices(await client.request<TopicInfo[]>('list_services'));
  const picked = await vscode.window.showQuickPick(toItems(services), { placeHolder: '选择要调用的服务', matchOnDescription: true });
  if (picked) {
    await ServicePanel.show(client, picked.label, picked.type);
  }
}

/** 弹出动作选择框，选中后打开动作面板。 */
async function pickAndOpenAction(client: BackendClient): Promise<void> {
  const actions = await client.request<TopicInfo[]>('list_actions');
  const picked = await vscode.window.showQuickPick(toItems(actions), { placeHolder: '选择动作', matchOnDescription: true });
  if (picked) {
    await ActionPanel.show(client, picked.label, picked.type);
  }
}

/** 名称与类型列表转为按名称排序的 QuickPick 条目。 */
function toItems(list: TopicInfo[]): { label: string; description: string; type: string }[] {
  return list
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({ label: t.name, description: t.types[0], type: t.types[0] }));
}
