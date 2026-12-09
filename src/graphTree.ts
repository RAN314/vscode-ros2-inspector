import * as vscode from 'vscode';
import { BackendClient, TopicInfo } from './backendClient';
import { listSetupScripts, SetupScript } from './setupScripts';

/** 节点列表条目。 */
interface NodeEntry {
  name: string;
  namespace: string;
  full_name: string;
}

/** 节点的发布、订阅与服务。 */
interface NodeInfo {
  publishers: TopicInfo[];
  subscribers: TopicInfo[];
  services: TopicInfo[];
}

/** 树节点种类：分组、setup 脚本、节点、节点下的分类、话题叶子、服务叶子。 */
type Element =
  | { kind: 'group'; group: 'env' | 'topics' | 'services' | 'nodes' }
  | { kind: 'script'; script: SetupScript }
  | { kind: 'node'; node: NodeEntry }
  | { kind: 'category'; label: string; items: TopicInfo[]; leaf: 'topic' | 'service' }
  | { kind: 'topic'; topic: TopicInfo }
  | { kind: 'service'; service: TopicInfo };

const GROUPS = {
  env: { label: '环境', icon: 'terminal-bash' },
  topics: { label: '话题', icon: 'symbol-event' },
  services: { label: '服务', icon: 'symbol-method' },
  nodes: { label: '节点', icon: 'circuit-board' },
};

/**
 * @brief 侧边栏 ROS 图视图：环境、话题、服务、节点四组，节点可展开查看发布/订阅/服务。
 */
export class GraphTreeProvider implements vscode.TreeDataProvider<Element> {
  private readonly changeEmitter = new vscode.EventEmitter<void>();

  /** 树数据变化，触发 VS Code 重新查询。 */
  readonly onDidChangeTreeData = this.changeEmitter.event;

  /** 是否显示每个节点自带的参数服务（rcl_interfaces/srv/*）。 */
  showParameterServices = false;

  /**
   * @brief 构造视图数据源。
   * @param client 后端客户端。
   */
  constructor(private readonly client: BackendClient) {}

  /**
   * @brief 重新查询整棵树。
   */
  refresh(): void {
    this.changeEmitter.fire();
  }

  getTreeItem(e: Element): vscode.TreeItem {
    const Collapsed = vscode.TreeItemCollapsibleState.Collapsed;
    switch (e.kind) {
      case 'group': {
        const item = new vscode.TreeItem(GROUPS[e.group].label, Collapsed);
        item.iconPath = new vscode.ThemeIcon(GROUPS[e.group].icon);
        return item;
      }
      case 'script': {
        const item = new vscode.TreeItem(e.script.path);
        item.contextValue = 'setupScript';
        item.tooltip = e.script.exists ? e.script.raw : `${e.script.raw}\n文件不存在，已跳过`;
        item.iconPath = new vscode.ThemeIcon(e.script.exists ? 'pass' : 'warning');
        return item;
      }
      case 'node': {
        const item = new vscode.TreeItem(e.node.full_name, Collapsed);
        item.iconPath = new vscode.ThemeIcon('symbol-class');
        return item;
      }
      case 'category': {
        const item = new vscode.TreeItem(`${e.label} (${e.items.length})`,
          e.items.length ? Collapsed : vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon('list-tree');
        return item;
      }
      case 'topic': {
        const item = new vscode.TreeItem(e.topic.name);
        item.contextValue = 'topic';
        item.description = e.topic.types[0];
        item.tooltip = `${e.topic.name}\n${e.topic.types.join(', ')}\n点击实时查看`;
        item.iconPath = new vscode.ThemeIcon('symbol-event');
        item.command = { command: 'ros2Panel.openTopic', title: '实时查看',
                         arguments: [e.topic.name, e.topic.types[0]] };
        return item;
      }
      case 'service': {
        const item = new vscode.TreeItem(e.service.name);
        item.description = e.service.types[0];
        item.tooltip = `${e.service.name}\n${e.service.types.join(', ')}\n点击调用`;
        item.iconPath = new vscode.ThemeIcon('symbol-method');
        item.command = { command: 'ros2Panel.openService', title: '调用',
                         arguments: [e.service.name, e.service.types[0]] };
        return item;
      }
    }
  }

  async getChildren(e?: Element): Promise<Element[]> {
    try {
      if (!e) {
        return (['env', 'topics', 'services', 'nodes'] as const).map((g) => ({ kind: 'group', group: g }));
      }
      if (e.kind === 'group' && e.group === 'env') {
        return listSetupScripts().map((s) => ({ kind: 'script', script: s }));
      }
      if (e.kind === 'group' && e.group === 'topics') {
        const topics = await this.client.request<TopicInfo[]>('list_topics');
        return topics.sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ kind: 'topic', topic: t }));
      }
      if (e.kind === 'group' && e.group === 'services') {
        const services = this.filterServices(await this.client.request<TopicInfo[]>('list_services'));
        return services.sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ kind: 'service', service: t }));
      }
      if (e.kind === 'group' && e.group === 'nodes') {
        const nodes = await this.client.request<NodeEntry[]>('list_nodes');
        return nodes.sort((a, b) => a.full_name.localeCompare(b.full_name)).map((n) => ({ kind: 'node', node: n }));
      }
      if (e.kind === 'node') {
        const info = await this.client.request<NodeInfo>('node_info',
          { name: e.node.name, namespace: e.node.namespace });
        return [
          { kind: 'category', label: '发布', items: info.publishers, leaf: 'topic' },
          { kind: 'category', label: '订阅', items: info.subscribers, leaf: 'topic' },
          { kind: 'category', label: '服务', items: this.filterServices(info.services), leaf: 'service' },
        ];
      }
      if (e.kind === 'category') {
        return e.items.map((t) => (e.leaf === 'topic' ? { kind: 'topic', topic: t } : { kind: 'service', service: t }));
      }
    } catch {
      // 后端未运行或节点已退出时显示为空，状态栏会提示离线。
    }
    return [];
  }

  private filterServices(services: TopicInfo[]): TopicInfo[] {
    return this.showParameterServices
      ? services : services.filter((t) => !t.types[0]?.startsWith('rcl_interfaces/srv/'));
  }
}
