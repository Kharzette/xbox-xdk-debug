// Memory window: a WebviewPanel hex viewer/editor backed by the active
// debug session's DAP readMemory/writeMemory requests, so it always shows
// live kit memory. Refresh after each stop; edit bytes and Write to patch.

import * as vscode from 'vscode';
import { formatHexDump, parseHexBytes, parseAddressInput } from './memoryFormat';

export class MemoryWindow {
  private panel?: vscode.WebviewPanel;
  private address = '0x00010000';
  private length = 256;

  async show(): Promise<void> {
    if (!vscode.debug.activeDebugSession) {
      void vscode.window.showWarningMessage('Start an Xbox debug session first, then open the Memory window.');
      return;
    }
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('xboxMemory', 'Xbox Memory', vscode.ViewColumn.Two, {
        enableScripts: true,
        retainContextWhenHidden: true,
      });
      this.panel.webview.html = this.html();
      this.panel.webview.onDidReceiveMessage((msg) => void this.onMessage(msg as Record<string, string>));
      this.panel.onDidDispose(() => (this.panel = undefined));
    }
    this.panel.reveal();
    await this.refresh();
  }

  private async onMessage(msg: Record<string, string>): Promise<void> {
    if (msg.type === 'read') {
      this.address = msg.address || this.address;
      this.length = Math.min(65536, Math.max(16, parseInt(msg.length, 10) || 256));
      await this.refresh();
    } else if (msg.type === 'write') {
      await this.write(msg.address, msg.bytes);
    }
  }

  private async readBytes(addressText: string, count: number): Promise<Buffer> {
    const session = vscode.debug.activeDebugSession;
    if (!session) {
      throw new Error('No active debug session.');
    }
    const address = parseAddressInput(addressText);
    const result = await session.customRequest('readMemory', {
      memoryReference: '0x' + address.toString(16),
      count,
    });
    const body = result as { data?: string };
    return body.data ? Buffer.from(body.data, 'base64') : Buffer.alloc(0);
  }

  private async refresh(): Promise<void> {
    if (!this.panel) {
      return;
    }
    try {
      const address = parseAddressInput(this.address);
      const data = await this.readBytes(this.address, this.length);
      const dump = formatHexDump(data, address);
      void this.panel.webview.postMessage({ type: 'dump', dump, address: this.address });
    } catch (err) {
      void this.panel.webview.postMessage({ type: 'dump', dump: `Error: ${(err as Error).message}`, address: this.address });
    }
  }

  private async write(addressText: string, bytesText: string): Promise<void> {
    const session = vscode.debug.activeDebugSession;
    if (!session) {
      return;
    }
    try {
      const address = parseAddressInput(addressText);
      const bytes = parseHexBytes(bytesText);
      await session.customRequest('writeMemory', {
        memoryReference: '0x' + address.toString(16),
        data: bytes.toString('base64'),
      });
      void vscode.window.showInformationMessage(`Wrote ${bytes.length} byte(s) at 0x${address.toString(16)}.`);
      await this.refresh();
    } catch (err) {
      void vscode.window.showErrorMessage((err as Error).message);
    }
  }

  private html(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8">
<style>
  body { font-family: var(--vscode-editor-font-family, monospace); padding: 10px; }
  input { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, #444); padding: 4px; }
  button { padding: 4px 10px; cursor: pointer; }
  pre { white-space: pre; overflow: auto; }
  .row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
</style></head>
<body>
  <div class="row">
    <label>Address <input id="address" size="14" value="0x00010000"></label>
    <label>Bytes <input id="length" size="6" value="256"></label>
    <button id="read">Read</button>
  </div>
  <div class="row">
    <label>Write bytes <input id="bytes" size="32" placeholder="DE AD BE EF"></label>
    <button id="write">Write</button>
  </div>
  <pre id="dump">Reading...</pre>
<script>
  const vscodeApi = acquireVsCodeApi();
  const addressEl = document.getElementById('address');
  const lengthEl = document.getElementById('length');
  document.getElementById('read').addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'read', address: addressEl.value, length: lengthEl.value });
  });
  document.getElementById('write').addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'write', address: addressEl.value, bytes: document.getElementById('bytes').value });
  });
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'dump') {
      document.getElementById('dump').textContent = msg.dump;
      addressEl.value = msg.address;
    }
  });
</script>
</body></html>`;
  }
}
