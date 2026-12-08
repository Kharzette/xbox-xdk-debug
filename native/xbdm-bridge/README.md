# xbdm-bridge (native helper)

32-bit helper that loads the real host debug library from an XDK 5849
install — `xboxdbg.dll` (`XDK\xbox\bin\xboxdbg.dll`; header
`XDK\include\XboxDbg.h`; import lib `XDK\lib\xboxdbg.lib`) — and exposes
its `Dm*` API to the VS Code debug adapter as JSON lines on stdio.
(`xbdm.dll` is the kit-side debug monitor module, not a host library.)

The adapter works without it (built-in wire client to TCP 731 /
`DEBUGGER_PORT 0x2db`). Use the bridge when you want the host to go
through the SDK's own library — including its built-in PDB support
(`DmLoadSymbolsForModule`, `DmGetSymbolFromAddress`,
`DmGetSourceLineFromAddress`), which powers PDB names/lines in stacks.

## Build

From an **x86** developer command prompt (the dll is 32-bit, so the exe
must be too):

```
cl /W3 /I"%XDK%\include" /Fe:xbdm-bridge.exe xbdm_bridge.c
```

With the Wine toolchain (verified in this repo):

```
winegcc -m32 -I<sdk>\include xbdm_bridge.c -o xbdm-bridge.exe
```

The bridge is ordinary C (`xbdm_bridge.c`, top-of-block declarations,
`_snprintf` shim) so the MSVC shipped with the SDK compiles it.
All `Dm*` signatures are taken verbatim from `XboxDbg.h`; if the
header is on the include path it is used directly.

Then set in `launch.json`:

```json
"useXbdmBridge": true,
"bridgePath": "C:\\dev\\xbdm-bridge.exe",
"sdkPath": "C:\\XDK"
```

Connection flow (from the header and the SDK's DebugConsole sample):
`DmSetXboxName` → `DmOpenConnection` → `DmOpenNotificationSession` +
`DmNotify` per `DM_*` type. Launch is `DmSetTitle` + `DmReboot`, with
`DmSetInitialBreakpoint` first when stopping on entry.

Protocol: one JSON object per line on stdin
(`{"id":1,"method":"getContext","params":{"threadId":42}}`), one JSON
response per line on stdout, plus unsolicited `{"notification":"..."}`
lines (typed `DMN_*` structs rendered as canonical monitor text) and
`{"output":"..."}` lines carrying title debug strings (`DM_DEBUGSTR`).
