# Changelog

## 0.1.0

- Initial release: DAP debugger for original Xbox debug kits (XDK 5849.4).
- XBDM wire client (TCP 731) plus optional native bridge over the real
  `xbdm.dll`; deploy with `xbcp.exe`, reboot with `xbreboot.exe`.
- Breakpoints (source + function, pending until module load), step in /
  over / out, call stacks, Registers and Locals scopes, watch expressions,
  memory read/write and a Memory window webview.
- Symbols from linker `.map` files (bridge PDB support is an extension
  point in `native/xbdm-bridge`).
