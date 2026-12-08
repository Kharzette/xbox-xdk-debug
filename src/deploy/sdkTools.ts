// Wrappers around the era XDK 5849 command-line tools.
// Only tools that shipped with the 5849 XDK are used here:
//   xbcp.exe     -- copy files to/from the kit hard disk
//   xbreboot.exe -- reboot the kit
// Both locate the kit by its debug name (the name registered with the XDK).

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface ToolResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function runTool(exePath: string, args: string[]): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    args.unshift(exePath);
    const child = spawn("/usr/bin/wine", args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      reject(        
        new Error(
          `Could not run ${exePath}. Check "sdkPath" in launch.json points at the XDK 5849 install ` +
            `(expected ${exePath}). Original error: ${err.message}`,
        ),
      );
    });
    child.on('close', (code) => resolve({ stdout, stderr, exitCode: code ?? -1 }));
  });
}

/**
 * Era layout (verified against a 5849 install): host tools live in
 * <XDK>\xbox\bin\xbcp.exe and <XDK>\xbox\bin\xbreboot.exe, the host
 * debug DLL is <XDK>\xbox\bin\xboxdbg.dll, its header is
 * <XDK>\include\XboxDbg.h and its import lib <XDK>\lib\xboxdbg.lib.
 * (xbdm.dll is the kit-side monitor module, not a host tool.)
 * Falls back to <XDK>\bin for trimmed installs.
 */
export function toolPath(sdkPath: string, exe: string): string {
  const candidates = [path.win32.join(sdkPath, 'xbox', 'bin', exe), path.win32.join(sdkPath, 'bin', exe)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

/** Copy a local file (usually the .xbe) to the kit with xbcp.exe. */
export async function deployWithXbcp(sdkPath: string, xboxName: string, localPath: string, remotePath: string): Promise<ToolResult> {
  const exe = toolPath(sdkPath, 'xbcp.exe');
  // xbcp syntax (5849): xbcp /x:<debug name> <source> <destination>
  // where an xe:\ destination addresses the kit hard disk.
  const result = await runTool(exe, [`/x:${xboxName}`, localPath, remotePath]);
  if (result.exitCode !== 0) {
    throw new Error(`xbcp.exe failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`.trim());
  }
  return result;
}

/** Reboot the kit with xbreboot.exe. */
export async function rebootWithXbreboot(sdkPath: string, xboxName: string): Promise<ToolResult> {
  const exe = toolPath(sdkPath, 'xbreboot.exe');
  const result = await runTool(exe, [xboxName]);
  if (result.exitCode !== 0) {
    throw new Error(`xbreboot.exe failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`.trim());
  }
  return result;
}
