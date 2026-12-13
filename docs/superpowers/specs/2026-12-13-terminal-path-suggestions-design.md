# Terminal path suggestions

Status: approved ("go", 2026-12-13). Extends `2026-12-13-terminal-autocomplete-design.md` (PR #70).

## Why

Other terminals (Termius, termoso) list folders under `cd ` in the suggestion dropdown. Ours offers
only history, snippets and command names, so the list goes quiet exactly where people need it.

## What

- At an argument (the input has a space), the list also shows entries of the folder being typed:
  - after `cd` and `pushd`, folders only;
  - after any other command, folders and files.
- Rows show the entry's name (`Music/`, `notes.txt`) with the typed part in bold, a folder or file
  icon and `directory` / `file` on the right, like the screenshot.
- Taking a folder types the rest of its name plus `/`; taking a file types the rest plus a space.
  Spaces and shell characters in names are escaped with `\`.
- Path rows come first, folders before files, by name (case ignored); history, snippets and the
  rest follow.
- Dot entries show only once the typed name starts with `.`.
- `orca/wo` lists `orca/` filtered by `wo`; `/etc/` and `~/` work from anywhere.

## Where the current folder comes from (no shell setup)

- **Local terminal:** the app asks the OS for the shell process's folder (Linux `/proc/<pid>/cwd`,
  macOS `lsof`). Only while the shell itself is in the foreground; with another program running
  (`ssh`, `vim`) there are no path rows, so a remote prompt never gets local files. Windows: none.
- **SSH:** the folder the shell last reported with OSC 7 (fish does by default), else the path in the
  prompt (`user@host:~/src$`, `[user@host ~]$`, `host:/etc#`). Listed over SFTP opened on the
  terminal's own SSH connection: no second login. A server without SFTP gives no rows.
- **Telnet, serial:** none.

## Approaches

1. **Read the folder from the shell process / OSC 7 / the prompt; list via local fs or SFTP on the
   same connection.** No setup. Chosen.
2. Ask the user to add an OSC 7 line to their shell config. Rejected: the user ruled out setup.
3. Run `ls` on a second SSH channel. Rejected: a new channel doesn't know the shell's folder.

## Calls made without asking

- Path rows above history at an argument (user was told; said "go").
- Listings cached 5 s per folder, so typing doesn't re-list on every key.
- Symlinks to folders count as folders.
- At most 5000 entries read per folder.

## Known limits

- SSH prompts that show only part of the folder (zsh `%1~`, starship, fish's abbreviated path
  without OSC 7) give no relative path rows; `/` and `~/` paths still work.
- A nested `ssh` inside an SSH pane lists the first host's folders if the inner prompt shows a path.
- Quoted arguments get no path rows.
