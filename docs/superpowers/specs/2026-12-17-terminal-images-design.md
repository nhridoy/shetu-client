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
   It decodes Sixel with a small WebAssembly decoder, and iTerm images' base64 with another
   one before `createImageBitmap`.
2. Decode Sixel in Rust and send bitmaps to the front end: a new image channel and drawing
   layer next to xterm's. Much more code for the same result.
3. Convert images to Unicode blocks: low fidelity, and that's what `chafa` already does
   without our help.

## Design

- `createSession` loads `ImageAddon({ sixelSupport: true, iipSupport: true, storageLimit: 32,
  pixelLimit: 8_000_000 })`. The storage cap is 32 MB per pane instead of the add-on's 128 MB,
  because many panes may be open at once. Older images are dropped once a pane goes past it.
  Dropping only evicts older images, so a new image is never refused for size by storage; the
  pixel limit (8 million pixels, about 2828×2828, 32 MB at 4 bytes a pixel) keeps any one image
  within the cap. Larger images are refused before decoding.
- The app's CSP gains `'wasm-unsafe-eval'` in `script-src`. That lets the WebView compile the
  decoder's WebAssembly; JS `eval` stays blocked. WebView2 (Windows) and WebKit (macOS,
  WebKitGTK on Linux) support that keyword.
- The add-on answers the device-attributes query (`CSI c`) as a VT220 with Sixel
  (`ESC[?62;4;9;22c`) instead of xterm's `ESC[?1;2c`, and answers pixel-size and graphics
  queries (`CSI 14/16/18 t`, `CSI ? … S`). Programs use these to decide whether to send images.
  `TERMINAL_REPLY` matches the new size and graphics replies, so broadcast keeps them in their
  own pane and shell integration doesn't take them for typing.
- Memory a hostile server can force, per pane: at most 32 MB of stored images, plus up to 32 MB
  briefly while one Sixel decodes, plus up to 20 MB of iTerm image data. Sizes are checked
  before decoding.
- A WebView that refuses `'wasm-unsafe-eval'` (an old WebKitGTK, or Safari 15 and older on
  macOS; the exact minimum versions are unchecked) can't compile the decoders. The iTerm
  decoder compiles synchronously inside the parser, so its failure would throw there on every
  retry and stop the pane's output. `createSession` therefore compiles an empty 8-byte module
  first and loads the add-on only if that works. Otherwise the pane has no images and keeps
  xterm's own device-attributes answer, so programs don't offer images.
- Known gap: after a font change the add-on keeps a rescaled copy next to each drawn image and
  doesn't evict while rescaling, so a pane can go past 32 MB until its next image arrives
  (which evicts by the full count). Only the user can change the font (10–24 px), so at most
  2.4× per side. Fixing it would mean patching the add-on.
- Tests: a session test checks the add-on's options and that it isn't loaded when WebAssembly
  can't compile; a config test pins the CSP keyword and checks there's no `'unsafe-eval'`.
