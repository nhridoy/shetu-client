# Terminal images (Sixel, iTerm inline images)

## Why

Termius shows images that programs print into the terminal (`img2sixel`, `chafa -f sixel`,
`imgcat`, `viu`, plotting tools). Our panes drop them, so the user sees nothing.

## Goal

Every terminal pane (local, SSH, Telnet, serial) draws Sixel images and iTerm inline images
(OSC 1337) where the program prints them.

## Non-goals

- Kitty graphics protocol (`@xterm/addon-image` doesn't support it).
- ZMODEM: a separate PR. It needs raw bytes from the backend, but terminal output reaches the
  front end as lossy UTF-8 text today.
- A setting to turn images off. Programs only send images when asked to.

## Approaches

1. **`@xterm/addon-image` (chosen).** xterm's own add-on (MIT), version 0.9.0 to match xterm 6.
   It decodes Sixel with a small WebAssembly decoder and iTerm images with `createImageBitmap`.
2. Decode Sixel in Rust and send bitmaps to the front end: a new image channel and drawing
   layer next to xterm's. Much more code for the same result.
3. Convert images to Unicode blocks: low fidelity, and that's what `chafa` already does
   without our help.

## Design

- `createSession` loads `ImageAddon({ sixelSupport: true, iipSupport: true, storageLimit: 32 })`.
  The storage cap is 32 MB per pane instead of the add-on's 128 MB, because many panes may be
  open at once. Older images are dropped once a pane goes past it.
- The app's CSP gains `'wasm-unsafe-eval'` in `script-src`. That lets the WebView compile the
  decoder's WebAssembly; JS `eval` stays blocked. WebView2 (Windows) and WebKit (macOS,
  WebKitGTK on Linux) support that keyword.
- Tests: a session test checks the add-on's options; a config test pins the CSP keyword and
  checks there's no `'unsafe-eval'`.
