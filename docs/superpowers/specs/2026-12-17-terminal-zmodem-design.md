# ZMODEM in the terminal (`sz` / `rz`)

## Why

Termius lets you run `sz file` on a server and get the file, or run `rz` and pick files to
upload, without opening SFTP. People use it on jump hosts and boxes without SFTP. Our panes
showed the protocol as garbage.

## Goal

In a local or SSH pane:

- `sz <files>` on the other side: we ask for a folder, save the files there, and show
  progress with Cancel.
- `rz`: we ask for files, send them, and show progress with Cancel.

## Non-goals

- **Serial:** its writer queues up to 1 MB and then drops input. A streaming send at serial
  speeds would overrun that and corrupt the transfer, so serial needs flow-controlled writes
  first.
- **Telnet:** input goes through NVT/IAC encoding (CR handling), which needs binary mode
  negotiated before ZMODEM data is safe. Follow-up.
- Resuming a cut transfer, or using ZMODEM's own file-time and mode fields.
- A setting to turn detection off: declining the picker cancels the transfer.

## Approaches

1. **Rust, on raw bytes (chosen).** The read loops already have bytes before turning them into
   text. A gate there spots the start of a transfer and hands what follows to a transfer task.
   The protocol is the `zmodem2` crate (MIT OR Apache-2.0, sans-IO: we do all reads and
   writes). Files are read and written in Rust.
2. zmodem.js in the web view: terminal output reaches the front end as lossy UTF-8 text, so
   binary is already corrupted by then. Fixing that means a binary output channel for every
   connection type.
3. Run `lrzsz` locally and pipe through it: an external binary to ship on three platforms.

## Design

- **`zmodem::Detector`** finds `**` ZDLE `B0` followed by `0` (ZRQINIT: the other side runs
  `sz`, so we receive) or `1` (ZRINIT: it runs `rz`, so we send). It also finds a start split
  between two reads.
- **`zmodem::Gate`** sits in each read loop:
  - The local PTY thread (`lib.rs`) and the SSH loop (`ssh.rs`) pass each chunk through it.
  - It returns the bytes to show. Once a transfer starts, everything goes to that transfer's
    task until the task ends; then output shows again.
- **`Transfers::start`** registers the transfer under a new id and emits a `zmodem` event
  (`offer`, with the direction and the id). Every later event carries the id, and
  `zmodem_answer` / `zmodem_cancel` must name it, so a picker left open from an earlier
  offer can't answer a later one. The registry is keyed by that id, so a terminal can hold a
  transfer on its line and earlier ones whose files still wait for a folder; a task ending
  only clears its own entry.
  - **Receive:** the receiver answers `sz` at once and takes its files straight away, into a
    staging folder under the user's cache folder. Real `sz` (lrzsz 0.12.21rc) gives up about
    60 s after offering a file nobody takes. When the session ends first, the terminal gets
    its line back at once (output shows, typing goes through) while the folder is chosen.
    Once `zmodem_answer` brings a folder (up to 2 minutes), each file is hard-linked in under
    a free name, which never replaces anything. Where links fail (another file system, FAT),
    it is copied into the file created exclusively for it, off the async workers, in chunks
    Cancel can stop, and synced. Declining aborts the session, or drops the staged files if
    it already ended. A staging folder that can't be created sends the cancel sequence. If
    the files can't go to the chosen folder, the staging folder is kept and the error names
    it.
  - **Send:** it waits up to 2 minutes for the files. What `rz` sends meanwhile is dropped,
    so it can't pile up, and the sender starts with a ZRQINIT so `rz` repeats its ZRINIT. A
    connection closing during the wait ends the transfer.
  - Then it emits `progress` (at most every 200 ms), and finally `done` or `failed`.
  - Any failure on our side (no files chosen, a file over 4 GB, a disk error) sends lrzsz's
    cancel sequence (ten CANs), so the other side stops instead of retrying.
  - `zmodem_cancel` aborts a running transfer.
  - The retry deadline is absolute and moves only on real progress (file data, a file
    starting or ending) or a retry. A shell printing on its own can't keep a dead transfer
    alive.
  - A received file whose length differs from the announced size fails the transfer, and
    is synced before it counts as saved.
  - A file the other side skips (ZSKIP) is reported as skipped, not sent.
  - A full output queue doesn't block Cancel or a closing connection (the feed is checked
    every 250 ms), and a line that takes nothing for 60 s is given up. The cancel sequence
    gets 5 s to go out.
  - Sending streams without pausing for acknowledgements (`set_streaming_window(usize::MAX)`).
    The bounded output channel pushes back instead.
- **Bytes out:**
  - Local: a thread writes them to the PTY.
  - SSH: a task forwards them to the session's input queue (`SessionCmd::Input`).
  - Both are bounded, so a slow link slows the sender rather than piling up memory.
- **Typing during a transfer** is dropped (`send_input`, `send_input_local`). A key would
  corrupt the transfer, and Cancel is the way out.
- **Received files:**
  - Only the name's last part is kept, because a sender can name `../../.bashrc`.
  - Control characters and `<>:"|?*` become `_`.
  - An existing file is never replaced; the new one is saved as `name (1).ext` instead.
  - A file cut short by an error or Cancel is removed.
- **Sending:** files over 4 GB are refused up front, since ZMODEM offsets are 32-bit.
- **Ending a session:** the session ends only once nothing is left to write, so our closing
  reply reaches the other side and `sz` exits cleanly.
- **Front end:** `listenForZmodem` (started in `App.tsx`) shows the folder or files picker,
  answers, and shows the SFTP transfer toast with Cancel, then success or the error. A picker
  closed without a choice declines the transfer with no toast. While the app is locked, no
  picker opens and offers are declined; a choice made in a picker that was open when the
  app locked is dropped. With no announced size, the toast shows bytes without a share.

## Plan

1. `zmodem.rs`: detector, gate and safe file names, tests first.
2. `receive` / `send` drivers, tested against the crate's own Sender/Receiver playing the other
   side; cancel removes the part file.
3. `Transfers` (offer, answer, cancel, decline sends CANs) and its commands.
4. Wire the gate and the input drop into the local PTY loop and the SSH loop.
5. Front end `zmodem.tsx`, test first, started in `App.tsx`.
