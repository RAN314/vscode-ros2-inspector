import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const KEY = 'setupScripts';

/** 已配置的 setup 脚本：原始配置值、展开后的路径与是否存在。 */
export interface SetupScript {
  raw: string;
  path: string;
  exists: boolean;
}

/**
 * @brief 读取 `ros2Panel.setupScripts` 并展开 `${workspaceFolder}`。
 * @return 按配置顺序排列的脚本列表（含不存在的文件）。
 */
export function listSetupScripts(): SetupScript[] {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  return config().get<string[]>(KEY, []).map((raw) => {
    const p = raw.replace(/\$\{workspaceFolder\}/g, folder);
    return { raw, path: p, exists: fs.existsSync(p) };
  });
}

/**
 * @brief 弹出候选列表，选中的 setup 脚本追加到配置末尾。
 *
 * 候选来自各工作区目录下的 `install* /setup.bash` 与 Humble 系统环境，也可浏览任意文件。
 */
export async function addSetupScript(): Promise<void> {
  const current = new Set(listSetupScripts().map((s) => s.path));
  const candidates = findCandidates().filter((p) => !current.has(p));
  const browse = '$(folder-opened) 浏览…';
  const picked = await vscode.window.showQuickPick([...candidates, browse], { placeHolder: '选择要 source 的 setup 脚本' });
  if (!picked) {
    return;
  }
  let file = picked;
  if (picked === browse) {
    const uris = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'setup 脚本': ['bash', 'sh'] } });
    if (!uris) {
      return;
    }
    file = uris[0].fsPath;
  }
  if (current.has(file)) {
    return;
  }
  await save([...config().get<string[]>(KEY, []), file]);
}

/**
 * @brief 从配置中移除一个 setup 脚本。
 * @param raw 配置中的原始值。
 */
export async function removeSetupScript(raw: string): Promise<void> {
  await save(config().get<string[]>(KEY, []).filter((s) => s !== raw));
}

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('ros2Panel');
}

/** 工作区已配置该项时写回工作区，否则写用户设置，避免改动项目仓库。 */
async function save(scripts: string[]): Promise<void> {
  const target = config().inspect(KEY)?.workspaceValue !== undefined
    ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await config().update(KEY, scripts, target);
}

/** 扫描工作区目录下 install* 子目录中的 setup.bash，并附加 Humble 系统环境。 */
function findCandidates(): string[] {
  const result: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const root = folder.uri.fsPath;
    for (const entry of safeReaddir(root)) {
      const file = path.join(root, entry, 'setup.bash');
      if (entry.startsWith('install') && fs.existsSync(file)) {
        result.push(file);
      }
    }
  }
  result.push('/opt/ros/humble/setup.bash');
  return result.filter((p) => fs.existsSync(p));
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
