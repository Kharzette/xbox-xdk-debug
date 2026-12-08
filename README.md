# Original Xbox Debug Kit Debugger for VS Code (XDK 5849)

Debug titles running on an **original Xbox debug kit** from VS Code:
breakpoints, step in / over / out, call stacks, variable watch, and a
memory window — over the debug monitor your kit already runs.

This add-on is built strictly from era tooling (XDK **5849.4**):

| Piece | What it is | Used for |
|---|---|---|
| `xboxdbg.dll` | XDK host debug library (`XDK\xbox\bin`, header `XDK\include\XboxDbg.h`, import lib `XDK\lib\xboxdbg.lib`) | Optional native bridge transport (Dm* API, incl. PDB symbols). Note: `xbdm.dll` is the kit-side monitor module, not a host library |
| `xbcp.exe` | XDK file-copy tool | Deploying the `.xbe` to the kit (`xe:\`) |
| `xbreboot.exe` | XDK reboot tool | Cold-starting the kit before a launch |
| XBDM wire protocol | Text protocol on TCP **731** | Everything else (context, memory, breakpoints) |

Nothing from later Xbox generations is used or required. Symbols come from the host, where the era
debugger kept them too — a linker `.map` file built in, `.pdb` via the
bridge when you extend it (see below).

## Requirements

- An original Xbox **debug kit** (or dev kit) running the 5849 debug
  monitor, reachable on your LAN. Note its IP address or debug name.
- XDK 5849.4 installed on the Windows host VS Code runs on (default
  `C:\XDK`), for `xbcp.exe` / `xbreboot.exe` (in `XDK\xbox\bin`) and, optionally, `xboxdbg.dll`.
- Your title built as an `.xbe`, ideally with a linker `.map` (and `.pdb`)
  from the same build. Debug builds (frame pointers on) give the best
  call stacks and stepping.
- Node.js is **not** needed at run time beyond what VS Code ships; this
  repo's `npm` steps are only for building the extension.

## Quick start

1. Build the extension:

   ```
   cd xbox-xdk-debug
   npm install
   npm run compile
   npm run package   # produces xbox-xdk-debug-0.1.0.vsix
   ```

   Or press F5 in VS Code with this folder open to run an Extension
   Development Host.

2. In your title's workspace, copy
   `sample/.vscode/launch.json` to
   `.vscode/launch.json` and set `xboxAddress` (kit IP — the sample is pre-filled for the kit **Hastur** at `192.168.1.180`),
   `xbePath` (your `.xbe`), and `sdkPath` if your XDK is not in `C:\XDK`.

3. Press F5. The adapter connects to the kit, deploys with `xbcp.exe`,
   loads the title, and stops on entry. Set breakpoints, step, watch
   variables, and open the Memory window from the Command Palette:
   **Xbox Debug Kit: Open Memory Window**.

## What works

- **Breakpoints** — source breakpoints from your `.map`/`.pdb` line info,
  plus function breakpoints (Run panel → Breakpoints → `+`). Breakpoints
  set before their module loads stay *pending* and are applied when the
  kit reports the module. Raw-address stops work even with no symbols.
- **Step in / over / out (F11 / F10 / Shift+F11)** — step over/out use a
  temporary breakpoint at the call fall-through / return address when
  they can, and single-step (trap flag) otherwise, stopping at the next
  source line at the right stack depth.
- **Call stacks** — host-side EBP-chain walk over kit memory, resolved
  to function names and source lines. Frameless (optimized) frames end
  the walk early rather than showing invented frames.
- **Variables & watch** — *Registers* scope (full `getcontext`),
  *Locals & Args* scope (`[EBP±n]` slots for the selected frame), pointer
  expansion, and watch expressions such as `g_frameCount`,
  `*(int*)0x00012000`, `$eax`, `arr[3]`, `&g_table`, `x + 4 * 2`.
  Member access (`p->health`) needs PDB type info — see the bridge notes.
- **Memory window** — hex + ASCII view from live kit memory, with byte
  patching (Write). Also implements the DAP `readMemory`/`writeMemory`
  requests, so VS Code's own memory inspector works too.
- **Pause / Continue / Threads** — halt all threads, per-thread continue,
  thread list with create/exit events, exception stops with the monitor's
  text.

## Launch options

| Option | Default | Meaning |
|---|---|---|
| `xboxAddress` | — (required) | Kit IP/host name; XBDM listens on TCP 731 |
| `xboxName` | `xboxAddress` | Debug name passed to `xbcp.exe`/`xbreboot.exe`. Resolved by Xbox Neighborhood/XDK name services **on Windows only**; the wire connection always uses `xboxAddress` (an IP), so this may be left blank on other hosts. On a Linux host, also set `deploy:false` / `rebootBeforeLaunch:false` (those tools are Windows executables) and put the `.xbe` on the kit before launching |
| `xbePath` / `xbeRemotePath` | `xe:\default.xbe` | Local `.xbe` and its path on the kit |
| `deploy` | `true` | Copy with `xbcp.exe` before launch |
| `rebootBeforeLaunch` | `false` | Reboot with `xbreboot.exe` first |
| `stopOnEntry` | `true` | Break when the title loads |
| `sdkPath` | `C:\XDK` | XDK 5849 install root |
| `useXbdmBridge` / `bridgePath` | `false` | Go through `xboxdbg.dll` via the native bridge |
| `mapFile` / `symbolPaths` | — | Where to find `.map` (and future `.pdb`) symbols |
| `sourcePaths` | — | Extra roots to resolve source file names |
| `trace` | `false` | Log every XBDM command/response to the Debug Console |

Attach (`"request": "attach"`) connects and halts the running title
without deploying anything.

## Symbols: `.map` now, `.pdb` via the bridge

Line-number and function resolution needs host symbols; the kit never
had them. Ship the linker `.map` from the same build as the `.xbe`
(next to it, or via `mapFile`/`symbolPaths`). Without any symbols you
still get breakpoints by address, registers, stacks (as `sub_…` names),
and memory — only names/lines are missing.

The optional bridge in `native/xbdm-bridge` loads
the real `xboxdbg.dll` (build it 32-bit, like the dll), with all
signatures taken from `XboxDbg.h` in the SDK. PDB support is built into
that dll (`DmLoadSymbolsForModule`, `DmGetSymbolFromAddress`,
`DmGetSourceLineFromAddress`), and the bridge exposes it: with
`useXbdmBridge` on, stack frames resolve names/lines from the `.pdb`
whenever the module's symbols load, with the `.map` as fallback.
Reverse lookups (name/line -> address, for breakpoints) are not in the
Dm* API, so keep the `.map` around for those even when bridging.

## Troubleshooting

- **Kit boots to the XDK launcher instead of your title** — the launch
  sequence matters: `DmSetTitle`/`DmSetInitialBreakpoint` only work
  inside the 15-second window after a `DMBOOT_WAIT` reboot, and the
  title is released with `DmGo` (see `HandleLaunchTitle` in the
  bridge). Rebuild the bridge from the current `xbdm_bridge.c`.
- **Pause does nothing after a launch** — the debug connection drops
  across a reboot; the bridge now reopens it during launch and uses a
  `DM_PERSISTENT` notification session. Pause failures are reported in
  the Debug Console instead of failing silently.
- **Connect timeout** — kit off/asleep, wrong IP, or a firewall between
  you and TCP 731. The debug name must also resolve for `xbcp.exe`.
- **Unverified breakpoints** — symbols don't match the running build, or
  the module hadn't loaded yet. Rebuild the `.map` with the `.xbe` and
  check the Debug Console (`"trace": true`) for the `mods` output.
- **Stepping lands in frameless code** — expected for optimized titles;
  the adapter says so instead of guessing. Debug builds step cleanly.
- **Wire verb rejected by your kit** — every monitor verb lives in one
  file, `src/xbdm/wireCommands.ts`; turn on
  `trace`, find the failing exchange, adjust that one function.

## Development

```
npm install
npm run compile
npm test        # fake-kit test suite; no hardware needed
```

Tests run against a mock 5849 monitor
(`test/mockXbdmServer.ts`) plus the pure
parsers/planners: wire round-trips, EBP stack walk, stepping plans,
watch expressions, breakpoint pending/apply, and memory formatting.
