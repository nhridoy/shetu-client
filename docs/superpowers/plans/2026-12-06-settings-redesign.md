# Settings Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Replace the tabbed settings modal with a full-window, category-based settings surface; wire a real known-hosts list; make export/import complete and validated.

**Architecture:** `Modal fullScreen` hosts `SettingsView` (nav + search + page). Pages read stores directly (no prop drilling). Shared row primitives in `settings/ui.tsx`; one search index in `settings/sections.ts`. Rust adds three known-hosts commands.

**Tech Stack:** React 19, zustand, Tailwind tokens (`dark-*`, `primary-*`), vitest + happy-dom, Rust/Tauri.

**Spec:** `docs/superpowers/specs/2026-12-06-settings-redesign-design.md`

## Global Constraints

- No setting changes key, default or meaning. Old visible copy for each option is kept unless it was wrong.
- Never `cargo fmt`; never rustfmt `ssh.rs` or `lib.rs`. `bunx biome check --write` on touched files only.
- Excluded from export/import: `agentForwardingDecisions`, `proxyCommandApprovals`, `serialPortChoices`, `openWithApps`, `trustNewHosts`, `recordTerminalOutput`, `sshAgentPath`.
- Ranges: fontSize 10–24; scrollback 1000–100000; keepalive 0 or 5–600; connect timeout 5–60; term ∈ xterm-256color/xterm/vt100; cursor ∈ block/underline/bar; bell ∈ none/sound/visual; lock idle ∈ `LOCK_IDLE_MINUTES`.

## Review Focus

- Enter in a settings text field must not trigger any button (Modal full-screen).
- Escape in a nested dialog (delete account, confirm) closes only that dialog.
- Import of junk JSON, wrong types, unknown theme or unknown shortcut id changes nothing it can't validate.
- Known hosts list when not running in Tauri (invoke rejects): an error line, no crash.
- Search query with no matches: "No settings match".

---

### Task 1: Primitives — Switch, Modal fullScreen, settings ui

**Files:** Create `src/components/ui/Switch.tsx` (+test), `src/components/settings/ui.tsx`. Modify `src/components/ui/Modal.tsx` (+`Modal.test.tsx`).

- [ ] Test: `Switch` has role `switch`, `aria-checked`, click calls `onCheckedChange(!checked)`, disabled does nothing.
- [ ] Test: `Modal fullScreen` — Enter in an input does not click the last non-ghost button; panel fills the area below the toolbar.
- [ ] Implement; run `bunx vitest run src/components/ui`.
- [ ] `ui.tsx`: `SettingsPage({title, description, children})`, `SettingsGroup({title?, description?, actions?, danger?, children})`, `SettingsRow({id, title, description?, htmlFor?, children})` (renders `data-setting={id}`).
- [ ] Commit `feat(settings): switch, full-screen modal and settings row primitives`.

### Task 2: Known hosts commands (Rust)

**Files:** `src-tauri/src/ssh.rs` (impl + tests + commands), `src-tauri/src/lib.rs` (register).

- [ ] Tests in `ssh.rs`: `known_hosts_list_sorted`, `known_hosts_remove_persists`.
- [ ] `pub fn list(&self) -> Vec<KnownHostView>` (`#[derive(Serialize)] {host, port, fingerprint}`), `pub fn remove(&mut self, host, port) -> io::Result<bool>`.
- [ ] Commands `list_known_hosts`, `remove_known_host(host, port)`, `clear_known_hosts`.
- [ ] `cargo test --lib known_hosts`; commit `feat(ssh): list, remove and clear known hosts`.

### Task 3: Backup (export/import)

**Files:** Create `src/lib/settings/backup.ts` (+test).

- [ ] Tests: export omits every excluded key and carries theme + shortcut overrides; import applies valid keys, skips invalid (`fontSize: 99`, `cursorStyle: "x"`, `theme: "nope"`, unknown shortcut id), returns `{applied, skipped}`; non-object / wrong `app` throws "Not a Shetu settings file".
- [ ] `buildBackup(): SettingsBackup`, `applyBackup(raw: unknown): Promise<{applied: number; skipped: number}>`.
- [ ] Commit `feat(settings): complete, validated settings export and import`.

### Task 4: Pages

**Files:** Create `src/components/settings/pages/{Account,Security,Appearance,Terminal,Ssh,Keyboard,About}Page.tsx`, `pages/KnownHostsGroup.tsx`; move `tabs/{TwoFactorSettings,DevicesSettings,RecentActivity,DeleteAccountDialog}` (+tests) to `settings/security/`; port tests `SshTab.test` → `SshPage.test`, `KeyboardTab.test` → `KeyboardPage.test`, `AppLockSettings.test` → `SecurityPage.test` (switch roles).

- [ ] Tests: SSH page — keepalive validation messages as before; trust switch calls `updateSetting("trustNewHosts", true)`; known hosts render from `list_known_hosts`, Remove → confirm → `remove_known_host {host, port}`; invoke rejection shows "Couldn't load known hosts".
- [ ] Keyboard page — existing KeyboardTab tests pass against the new page.
- [ ] About page — import shows "Imported N settings" / skipped count.
- [ ] Commit per page group.

### Task 5: Shell, search, wiring

**Files:** Create `src/components/settings/SettingsView.tsx` (+test), `src/components/settings/sections.ts`. Modify `src/components/layout/shell/Layout.tsx`. Delete `settings/modal/*`, `settings/tabs/*`, `src/types/settings/types.ts`.

- [ ] Tests: nav switches page; search "scroll" lists "Scrollback lines" and opening it lands on Terminal with the row present; "zzz" shows "No settings match"; every `SETTINGS_INDEX` id renders a `[data-setting]` on its page.
- [ ] Layout renders `SettingsView` in `Modal fullScreen`; closes on pathname change.
- [ ] Full `bunx vitest run`, `bunx tsc --noEmit`, biome on touched files, `graphify update .`; commit.
