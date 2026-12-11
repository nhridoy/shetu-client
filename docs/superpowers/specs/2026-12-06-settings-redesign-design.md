# Settings redesign — design (2026-12-06)

Client only, branch `feat/settings-redesign` from `origin/main` 962dccc. The user asked for a
from-scratch redesign of Settings, "modern and professional", following Termius and termoso.
They took the builder's pick on scope ("go with your pick, dive in"), so everything below
marked *call* is the builder's.

## Intent

Settings today is a 70%-height modal with six top tabs, stacked headings and checkboxes, and
account, security and session controls mixed together. It looks like a form dump. The goal is
a settings surface that reads like a modern desktop app (Termius, Linear, VS Code): a category
list on the left, one page per category, options in rounded groups, each row a title plus a
one-line explanation on the left and its control on the right.

## Scope (*call*, offered and accepted)

- New shell, layout and look for every existing setting. Every setting keeps its behaviour.
- Fix two broken pieces:
  - **Known hosts:** the list in the SSH tab is a stub that always shows empty. Rust gains
    list, remove and clear commands, and the page shows the real list.
  - **Export/import:** today it covers 7 settings. It will cover every portable setting plus
    the theme and keyboard shortcuts, and validate what it imports.
- No new settings (copy-on-select etc. are later work).

## Anti-goals

- No setting changes meaning, default or storage key.
- An imported file must never weaken security silently. These stay out of export/import:
  - agent-forwarding decisions, ProxyCommand approvals, serial port choices and open-with
    apps (per-device approvals);
  - `trustNewHosts` and `recordTerminalOutput` (they relax host checks or start capturing
    output, which may hold secrets);
  - `sshAgentPath` (a path on this device).
- The window controls stay reachable (the app draws its own title bar).

## Shell (*call*, revised after review)

- A large centred dialog (about 1000px wide, fixed height of min(800px, 90vh)) over the
  dimmed app, not a page that replaces the view. The user asked for settings to open
  apart from the page, "a new window or the modal, whichever is better". A native second
  window was rejected: it would have to boot its own copy of the app (session, unlocked
  vault key, stores) and sync every theme or font change back to the main window. A
  dialog keeps one app state, and it's what Slack, Notion, Figma and Arc do.
- `Modal` gains a `bare` variant: no title bar or padding, fixed height so switching pages
  doesn't resize it, and Enter never clicks a "primary" button (a settings page has no
  single primary action). The modal stack, Escape, focus restore and the "modal open"
  guard used by close-tab are unchanged.
- It opens from the same places as today (gear in the sidebar and header, menu, shortcut).
  It closes on Escape or the close button. A shortcut or palette action that changes the
  page or the active terminal tab also closes it. In the search box, the first Escape
  clears the query.
- Left column (240px):
  - "Settings" title and a search box;
  - the categories with icons: Account, Security, Appearance, Terminal, SSH, Keyboard, About.
  The app version shows on the About page.
- Right column: the page, scrolled independently, max width ~720px.
  - Header: title and one-line description.
  - Groups: an optional label, then a rounded bordered card with rows divided by hairlines.
  - Danger actions sit in a red-tinted group at the bottom of their page.
- Search: every row has an id in one index (category, title, keywords). Typing replaces the
  category list with matching rows. Picking one opens its page, scrolls to the row and
  highlights it briefly. A test checks that every index entry renders on its page.
- New `Switch` component (role `switch`) replaces checkboxes for on/off settings.

## Pages

| Page | Groups |
|---|---|
| Account | Profile card (avatar, name, email); Profile form; Change password; Danger zone (delete account) |
| Security | Two-factor (signed in to a server); App lock (lock after idle, lock on sleep, ask password every launch); Devices and Recent activity (server); Sessions (close all) |
| Appearance | Theme grid, each card a small terminal preview in that theme's colours; Font (family, size); live terminal preview |
| Terminal | Cursor (style, blink); Scrollback; Bell; Session recording |
| SSH | Connection defaults (keepalive, connect timeout, terminal type, agent socket); Host keys (trust new hosts); Known hosts list (refresh, remove, clear all with confirm) |
| Keyboard | One group per context (App, Terminal, Files, Editor), key caps on the right, Reset all |
| About | Version and updates; Backup (export, import); Troubleshooting (export logs, report a problem) |

Profile, password and delete account show whenever they do today. Two-factor, devices and
recent activity still need a server sign-in.

## Known hosts (Rust)

- `KnownHosts::list()` returns `{host, port, fingerprint}` sorted by host, then port.
- `KnownHosts::remove(host, port)` saves the file.
- Commands `list_known_hosts`, `remove_known_host` and `clear_known_hosts` on `SshSessions`.
- Removing a host means the next connection asks to verify it again, so removing one host
  and clearing all both need confirmation.

## Export/import

- File: `{"app":"shetu","version":1,"settings":{…},"theme":"…","shortcuts":{id: binding}}`.
- Import validates each key on its own and skips anything invalid: numbers in their UI
  ranges, enums against their options, the theme against the known themes, shortcut ids
  against the registry.
- Shortcuts are reset, then the file's overrides applied, so the result matches the export.
  An override that still clashes with another shortcut afterwards goes back to its default
  and counts as skipped. A `shortcuts` value that isn't an object leaves shortcuts alone.
- It reports how many settings it applied and how many it skipped.

## Left to the builder

File layout, component names, exact spacing and colours within the existing tokens, icons.
