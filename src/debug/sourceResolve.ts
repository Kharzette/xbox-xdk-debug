// Source path resolution across host/build-machine boundaries.
// Symbol data records Win32 build paths (e.g. "Z:\grogtestxbox\ship.c",
// often lower-cased by the era toolchain), while VS Code runs on the
// host filesystem (e.g. /mnt/.../GrogTestXBOX/Ship.c). Resolution:
// exact candidates first, then a case-insensitive basename search in
// the configured roots.

import * as fs from 'fs';
import * as path from 'path';

/** Basename that understands both '/' and '\\' separators on any host. */
export function baseNameAny(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : p;
}

/** Directory part that understands both separators (host separators out). */
export function dirNameAny(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '';
}

export function resolveSourcePath(file: string, roots: string[]): string {
  if (!file || !baseNameAny(file)) {
    // No recorded file (or a symbol engine answered with an empty
    // name): hand the name back untouched instead of "resolving" the
    // empty string to a root directory, which VS Code then tries to
    // open as if it were a source file.
    return file;
  }
  const normalized = file.replace(/\\/g, '/');
  // A recorded path that exists verbatim (or with a Z: drive stripped to
  // the host root, for Wine-style builds) wins immediately.
  if (path.isAbsolute(file) && fs.existsSync(file)) {
    return file;
  }
  if (/^[a-zA-Z]:\//.test(normalized)) {
    const stripped = normalized.slice(2);
    if (fs.existsSync(stripped)) {
      return stripped;
    }
  }
  if (fs.existsSync(normalized)) {
    return normalized;
  }
  const wanted = baseNameAny(file).toLowerCase();
  const matches: string[] = [];
  for (const root of roots) {
    if (!root) {
      continue;
    }
    const exact = path.join(root, baseNameAny(file));
    if (fs.existsSync(exact) && fs.statSync(exact).isFile()) {
      return exact;
    }
    // Era toolchains often recorded lower-case names; the host FS may
    // not be case-insensitive, so scan the directory once.
    try {
      const entries = fs.readdirSync(root);
      const hit = entries.find((e) => e.toLowerCase() === wanted);
      if (hit) {
        return path.join(root, hit);
      }
    } catch {
      // root missing or unreadable; try next
    }
    // Library sources live deeper (e.g. GrogLibsXBOX/UtilityLib):
    // bounded recursive basename search under the same roots.
    collectBasenameMatches(root, wanted, 5, matches);
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    // Prefer the candidate whose tail matches the recorded relative
    // path (…/groglibsxbox/utilitylib/physics.c).
    const recordedTail = normalized.toLowerCase().replace(/^[a-z]:\//, '');
    const byTail = matches.find((m) => m.replace(/\\/g, '/').toLowerCase().endsWith(recordedTail));
    return byTail ?? matches[0];
  }
  return file;
}

/** Collect case-insensitive basename matches under root, depth-bounded. */
function collectBasenameMatches(root: string, wantedLower: string, maxDepth: number, out: string[]): void {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < 4000) {
    const { dir, depth } = queue.shift()!;
    if (depth > maxDepth) {
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    visited++;
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === wantedLower) {
        out.push(full);
      } else if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }
}
