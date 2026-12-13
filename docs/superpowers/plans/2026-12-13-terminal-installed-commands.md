# Terminal installed commands — plan

Spec: `docs/superpowers/specs/2026-12-13-terminal-installed-commands-design.md`

1. **Rust lister** (`src-tauri/src/shell_paths.rs`, register in `lib.rs`).
   Tests first: `commands_in_keeps_executables_and_links_to_them` (temp folder: executable file
   kept, plain file, folder and spaced name dropped, link to executable kept),
   `command_names_sorts_and_dedupes`. Then `commands_in(dir)`, `command_names(lists)`,
   `local_command_dirs(path, home)`, `remote_commands(sftp, home)`, `shell_list_commands`.
2. **Cache** (`src/lib/terminal/installedCommands.ts`). Tests first: loads once, serves the list
   after it arrives and tells listeners, reloads after 60 s while serving the old list, keeps the
   old list when a reload fails.
3. **Merge** (`suggestions.ts`). Tests first: an installed name matching the prefix is offered;
   built-in and installed names come alphabetically, described built-ins keep their description,
   no duplicates; nothing once a space is typed.
4. **Wire** (`sessionManager.ts`). Test first: a local pane's first-word typing asks
   `shell_list_commands` and offers the names; serial panes don't ask.
5. Checks, fresh review, push, PR body.
