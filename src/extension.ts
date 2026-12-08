// Extension host side: commands for the era SDK tools and the memory
// window. The debugger itself runs as a DAP process (out/debugAdapter.js).

import * as vscode from 'vscode';
import { MemoryWindow } from './views/memoryView';
import { deployWithXbcp, rebootWithXbreboot } from './deploy/sdkTools';

interface XboxLaunchConfig {
  xboxAddress?: string;
  xboxName?: string;
  sdkPath?: string;
  xbePath?: string;
  xbeRemotePath?: string;
}

async function firstXboxLaunchConfig(): Promise<XboxLaunchConfig> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders) {
    return {};
  }
  try {
    const uri = vscode.Uri.joinPath(folders[0].uri, '.vscode', 'launch.json');
    const raw = (await vscode.workspace.fs.readFile(uri)).toString();
    const stripped = raw.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const parsed = JSON.parse(stripped) as { configurations?: Array<Record<string, unknown>> };
    const hit = (parsed.configurations ?? []).find((c) => c.type === 'xbox');
    if (!hit) {
      return {};
    }
    return {
      xboxAddress: hit.xboxAddress as string | undefined,
      xboxName: hit.xboxName as string | undefined,
      sdkPath: hit.sdkPath as string | undefined,
      xbePath: hit.xbePath as string | undefined,
      xbeRemotePath: hit.xbeRemotePath as string | undefined,
    };
  } catch {
    return {};
  }
}

async function askKit(config: XboxLaunchConfig): Promise<{ name: string; sdkPath: string } | undefined> {
  const name = await vscode.window.showInputBox({
    prompt: 'Debug name or IP of the Xbox debug kit',
    value: config.xboxName || config.xboxAddress || '',
  });
  if (!name) {
    return undefined;
  }
  return { name, sdkPath: config.sdkPath || 'C:\\XDK' };
}

export function activate(context: vscode.ExtensionContext): void {
  const memoryWindow = new MemoryWindow();

  context.subscriptions.push(
    vscode.commands.registerCommand('xboxDebug.rebootKit', async () => {
      const config = await firstXboxLaunchConfig();
      const kit = await askKit(config);
      if (!kit) {
        return;
      }
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Rebooting ${kit.name} (xbreboot.exe)...` },
          () => rebootWithXbreboot(kit.sdkPath, kit.name),
        );
        void vscode.window.showInformationMessage(`Reboot sent to ${kit.name}.`);
      } catch (err) {
        void vscode.window.showErrorMessage((err as Error).message);
      }
    }),

    vscode.commands.registerCommand('xboxDebug.deployXbe', async () => {
      const config = await firstXboxLaunchConfig();
      const kit = await askKit(config);
      if (!kit) {
        return;
      }
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { 'Xbox executable': ['xbe'] },
        defaultUri: config.xbePath ? vscode.Uri.file(config.xbePath.replace('${workspaceFolder}', vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '')) : undefined,
      });
      if (!picked || picked.length === 0) {
        return;
      }
      const remote = await vscode.window.showInputBox({
        prompt: 'Path on the kit (xe:\\...)',
        value: config.xbeRemotePath || 'xe:\\default.xbe',
      });
      if (!remote) {
        return;
      }
      try {
        await deployWithXbcp(kit.sdkPath, kit.name, picked[0].fsPath, remote);
        void vscode.window.showInformationMessage(`Deployed ${picked[0].fsPath} -> ${remote} on ${kit.name}.`);
      } catch (err) {
        void vscode.window.showErrorMessage((err as Error).message);
      }
    }),

    vscode.commands.registerCommand('xboxDebug.openMemoryWindow', async () => {
      await memoryWindow.show();
    }),
  );
}

export function deactivate(): void {
  // Nothing to tear down; debug sessions end with their DAP process.
}
