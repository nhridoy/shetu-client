# SSH User Certificates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Log in with OpenSSH user certificates saved on a key or offered by the SSH agent, including RSA certificates on OpenSSH 8.8+ servers.

**Architecture:** A vendored, patched russh announces RSA certificates with their SHA-2 names. The key's encrypted payload gains `certificate`; Rust commands validate, describe and save it. `ssh_auth::login` tries a valid saved certificate before the plain key and agent certificate identities before agent keys. The Keys page and ssh_config import attach certificates.

**Tech Stack:** Rust (russh 0.62.6 vendored, ssh-key 0.7 `Certificate`), React 19 + zustand + react-hook-form/zod, vitest, biome.

**Spec:** `docs/superpowers/specs/2026-12-05-ssh-certificates-design.md`

## Global Constraints

- Certificate text: OpenSSH one-line format, trimmed; stored as `certificate` in the key's encrypted payload; never a plain column.
- Save errors (exact): `"Not an OpenSSH certificate"`, `"This certificate is for a different key"`, `"Host certificates can't be used to log in"`.
- Login: a currently valid saved certificate is tried before the plain key; rejected → plain key; expired / not yet valid → skipped. Agent certificate identities before agent plain keys.
- Skipped-certificate note appended to a failed login: `" (the key's certificate expired on <YYYY-MM-DD>)"` / `" (the key's certificate is not valid until <YYYY-MM-DD>)"` (UTC dates).
- RSA certificate names: saved key (russh signs SHA-512) → `rsa-sha2-512-cert-v01@openssh.com`; agent → per `hash_alg` (`Sha256` → `rsa-sha2-256-cert-v01@openssh.com`, `Sha512` → `rsa-sha2-512-cert-v01@openssh.com`, `None` → `ssh-rsa-cert-v01@openssh.com`). Non-RSA unchanged.
- Vendored russh: `src-tauri/vendor/russh/`, `[patch.crates-io] russh = { path = "vendor/russh" }`, `LICENSE-APACHE` + `CHANGES.md` (pattern of `src-tauri/src/storage/ftp/`).
- No server change. Never add Claude/AI attribution. `rustfmt --edition 2021` only on new or rustfmt-clean touched files (not `ssh.rs`, `ssh_route.rs`, `host_inherit.rs`, `export.rs`, `lib.rs`); never format `vendor/`. `biome check --write` on touched web files; `bunx biome lint .` must report 0 errors; `bunx vitest run` must exit 0.
- Clean-room: never copy or run AGPL (termoso) code.

## Review Focus

- A certificate saved on key A then the key re-imported/replaced: the payload keeps the certificate only when it still matches (Task 2 `set_refuses_a_certificate_for_another_key`).
- An agent holding key + certificate behind several other keys: the certificate is tried within the agent cap (Task 3 `agent_certificate_is_tried_before_plain_keys`).
- An expired saved certificate on a server that also accepts the plain key: login succeeds with the key, no error (Task 3 `expired_certificate_is_skipped`).
- A jump host requiring a certificate: the hop logs in with it (Task 3 `certificate_logs_in_through_a_jump_host` — or covered because hops share `login`; the test pins it).
- ssh_config `CertificateFile` for a key that already exists in Shetu with another certificate: kept, noted (Task 5 `existing_key_keeps_its_certificate`).

---

### Task 1: Vendored russh with SHA-2 RSA certificate names

**Files:**
- Create: `src-tauri/vendor/russh/` (copy of `~/.cargo/registry/src/*/russh-0.62.6`: `Cargo.toml`, `README.md`, `src/`; drop the `[[example]]`/`[[test]]`/`[[bench]]` sections and dev-dependencies that need the omitted dirs), `src-tauri/vendor/russh/LICENSE-APACHE` (copy of `src-tauri/src/storage/ftp/LICENSE-APACHE`), `src-tauri/vendor/russh/CHANGES.md`
- Modify: `src-tauri/Cargo.toml` (`[patch.crates-io]`), `src-tauri/vendor/russh/src/client/encrypted.rs` (the three `cert.algorithm().to_certificate_type()` sites, ~989, ~1015, ~1051), `src-tauri/vendor/russh/src/lib.rs` (export the helper)
- Test: `src-tauri/src/keys.rs` tests (`rsa_certificate_names_follow_the_signature_hash`)

**Interfaces:**
- Produces: `pub fn russh::certificate_type_name(cert: &ssh_key::Certificate, hash_alg: Option<ssh_key::HashAlg>) -> String` — the Global Constraints names; used at all three sites (`OpenSshCertificate` passes `Some(Sha512)` for RSA, `FutureCertificate` passes its `hash_alg`).
- `CHANGES.md` first line: `Copied from russh 0.62.6 (Apache-2.0, see LICENSE-APACHE). Every change Shetu made is listed here.`, then a bullet per change.

- [ ] **Step 1:** Write `rsa_certificate_names_follow_the_signature_hash` in `keys.rs` tests: build an RSA user cert (ssh-key `certificate::Builder`, test CA) and assert `certificate_type_name(&cert, Some(Sha512)) == "rsa-sha2-512-cert-v01@openssh.com"`, `Some(Sha256)` → `rsa-sha2-256-cert-v01@openssh.com`, `None` → `ssh-rsa-cert-v01@openssh.com`; an Ed25519 cert → `ssh-ed25519-cert-v01@openssh.com` for any hash.
- [ ] **Step 2:** `cargo test --lib keys::` → FAIL (function missing).
- [ ] **Step 3:** Vendor russh, add `[patch.crates-io]`, implement and use `certificate_type_name`, write `CHANGES.md`.
- [ ] **Step 4:** `cargo test --lib` → PASS (whole suite: russh-sftp now builds on the patched russh too).
- [ ] **Step 5:** Commit `build(ssh): vendor russh with SHA-2 names for RSA certificates`.

### Task 2: Certificate parse, view and save (Rust)

**Files:**
- Modify: `src-tauri/src/keys.rs` (new functions + commands), `src-tauri/src/lib.rs` (register commands)
- Test: `src-tauri/src/keys.rs` tests (fixture: `crate::ssh_route::tests::fixture`, key rows inserted like `ssh_route` tests' `key_row`)

**Interfaces:**
- Produces:
  - `pub(crate) fn parse_certificate(text: &str) -> Result<ssh_key::Certificate, String>` (user type only; errors per Global Constraints).
  - `#[derive(Serialize)] #[serde(rename_all = "camelCase")] pub struct CertificateView { key_id: String, principals: Vec<String>, valid_after: u64, valid_before: u64, forever: bool, ca_fingerprint: String, expired: bool, not_yet_valid: bool }`
  - `pub(crate) fn certificate_view(cert: &Certificate, now: u64) -> CertificateView`
  - `#[tauri::command] pub fn key_certificate_view(id: String, db, crypto) -> Option<CertificateView>`
  - `#[tauri::command] pub fn key_certificate_set(id: String, certificate: Option<String>, device_id: String, db, crypto) -> Result<(), String>` — reads the key row (`Table::Keys`, live), decrypts its payload, validates the cert against the payload's private key's public key, merges/removes `certificate`, re-encrypts with `team_keys::encrypt_row_secret(.., "keys", ..)`, `db::local_mutate_if` with the read row's operation id.

- [ ] **Step 1: Failing tests:** `parse_rejects_junk_and_host_certificates` (`"not a cert"` → `"Not an OpenSSH certificate"`; host-type cert → `"Host certificates can't be used to log in"`); `set_refuses_a_certificate_for_another_key` (`"This certificate is for a different key"`); `set_saves_view_reads_remove_clears` (principals `["deploy"]`, `key_id "me"`, `forever: false`, `expired: false`; set `None` → view `None`; payload keeps `privateKey`); `view_flags_expired_and_future` (`certificate_view` with `now` past `valid_before` → `expired`, before `valid_after` → `not_yet_valid`; OpenSSH forever value → `forever: true`).
- [ ] **Step 2:** `cargo test --lib keys::` → FAIL.
- [ ] **Step 3:** Implement; `rustfmt --edition 2021 src/keys.rs` if it was clean.
- [ ] **Step 4:** `cargo test --lib keys::` → PASS.
- [ ] **Step 5:** Commit `feat(keys): save, check and describe a key's SSH certificate`.

### Task 3: Log in with certificates

**Files:**
- Modify: `src-tauri/src/ssh.rs` (`SshConfig` gains `#[serde(skip)] pub certificate: Option<String>`; `load_host_config_as` reads `key_payload["certificate"]` next to `privateKey` ~1714; literal ~1683), `src-tauri/src/ssh_auth.rs` (`try_login` saved-key block ~198 and agent block ~221)
- Test: `src-tauri/src/ssh_auth.rs` tests (`Srv` gains `ca: Option<PublicKey>` and `auth_openssh_certificate` accepting certs signed by it, logging `"cert <principal>"`)

**Interfaces:**
- Consumes: Task 1 patched russh; Task 2 `parse_certificate`.
- Produces: login behaviour per Global Constraints. A saved cert attempt counts as `saved_key_tried` for the agent cap.

- [ ] **Step 1: Failing tests:** `saved_certificate_logs_in_to_a_certificate_only_server` (server accepts only certs from its CA; Ed25519 key + cert → success, log has `cert deploy`); `rsa_certificate_logs_in` (RSA key + cert → success); `rejected_certificate_falls_back_to_the_key` (server accepts the plain key, not the cert's CA → success via publickey); `expired_certificate_is_skipped` (expired cert, server accepts key → success, no cert attempt in log); `expired_certificate_is_named_when_login_fails` (cert-only server, expired cert → error ends with `" (the key's certificate expired on <date>)"`); `agent_certificate_is_tried_before_plain_keys` (agent holds 4 plain keys then a cert identity, cap 3 → cert accepted); `certificate_logs_in_through_a_jump_host` (in `ssh_route.rs` tests: a cert-only jump server, route through it succeeds).
- [ ] **Step 2:** `cargo test --lib ssh_auth:: ssh_route::` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `cargo test --lib` → PASS; clippy adds no warnings in touched hunks.
- [ ] **Step 5:** Commit `feat(ssh): log in with saved and agent SSH certificates`.

### Task 4: Keys page certificate UI

**Files:**
- Create: `src/components/keys/modals/CertificateModal.tsx`
- Modify: `src/stores/keys/keyStore.ts` (`KeyPayload.certificate?: string`; `getCertificate(id): Promise<CertificateView | null>` → `key_certificate_view`; `setCertificate(id, certificate: string | null): Promise<string | null>` → `key_certificate_set`, returns an error message or null, then `notifyLocalMutation("keys", vaultId)` and refreshes), `src/components/keys/lists/KeyList.tsx` (certificate line + actions), `src/components/keys/modals/ImportKeyModal.tsx` (optional certificate field; on import, `setCertificate` after `importKey`)
- Test: `src/components/keys/modals/CertificateModal.test.tsx`, `src/components/keys/lists/KeyList.test.tsx` (create if absent), `ImportKeyModal.test.tsx`

**Interfaces:**
- Consumes: Task 2 commands and `CertificateView` (camelCase fields).
- Copy: card line `Certificate · until 12 Mar 2027` / `Certificate · no expiry` / red `Certificate expired 3 Dec 2026` (date formatted `D Mon YYYY`); actions `Add certificate…`, `Replace certificate…`, `Remove certificate`; modal title `Add certificate` / `Replace certificate`, a textarea (`name="certificate"`) or file pick (`*.pub`), Save shows the Rust error inline; details list `Principals`, `Valid`, `CA`, `Key ID`.

- [ ] **Step 1: Failing tests:** modal saves pasted text via `setCertificate(id, text)` and shows a returned error inline; KeyList shows the three line states from mocked `getCertificate`, and Remove calls `setCertificate(id, null)`; ImportKeyModal with a certificate calls `setCertificate(newId, text)` after `importKey`.
- [ ] **Step 2:** `bunx vitest run src/components/keys src/stores/keys` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `bunx vitest run` (exit 0), `bunx tsc --noEmit -p .`, `bunx biome lint .` (0 errors).
- [ ] **Step 5:** Commit `feat(keys): add, replace and remove a key's certificate`.

### Task 5: Import certificates with ssh_config keys

**Files:**
- Modify: `src-tauri/src/ssh_config_import.rs` (`ParsedHost.certificate_file: Option<PathBuf>` from `p.certificate_file`), `src-tauri/src/import/mod.rs` (`ImportKey.certificate: Option<String>` — the cert text read with `read_limited` and `parse_certificate`-checked, from `CertificateFile` when set, else `<key path>-cert.pub` if it exists; `None` from other importers), `src/lib/import/hostImport.ts` (`ImportKey.certificate?: string | null`; `ImportDeps.setKeyCertificate(keyId, certificate): Promise<string | null>`; attach rules), `src/components/hosts/modals/ImportModal.tsx` (wire `setKeyCertificate` to `useKeyStore.setCertificate`), `docs/analysis/2026-11-14-termoso-gap-analysis.md` (row 54 → done)
- Test: `ssh_config_import.rs`, `hostImport.test.ts`

**Interfaces:**
- Consumes: Task 2 `parse_certificate`; Task 4 `setCertificate`.
- Attach rules (exact notes): new key → attach; reused key (fingerprint match) without a certificate → attach; reused key with one → keep, note `"Key already has another certificate; kept it"`; second different certificate for the same key in one import → first wins, note `"Another certificate for this key was already imported"`; `setKeyCertificate` error → note `"Certificate not imported: <reason>"`; `CertificateFile` without an imported key → note `"Certificate not imported: its key isn't imported"`.

- [ ] **Step 1: Failing tests:** Rust `certificate_file_is_read` and `cert_pub_next_to_the_key_is_read`, `a_bad_certificate_file_is_left_out`; web `certificate_is_attached_to_the_new_key`, `existing_key_keeps_its_certificate`, `second_certificate_for_a_key_is_noted`, `certificate_without_its_key_is_noted`.
- [ ] **Step 2:** `cargo test --lib ssh_config_import import::` and `bunx vitest run src/lib/import` → FAIL.
- [ ] **Step 3:** Implement; update the gap doc row: `| SSH certificates (user certs) — **done** (2026-12-05, \`feat/ssh-certificates\`) | M | med |`.
- [ ] **Step 4:** `cargo test --lib`, `bunx vitest run` (exit 0), `bunx tsc --noEmit -p .`, `bunx biome lint .` → PASS.
- [ ] **Step 5:** Commit `feat(import): bring SSH certificates along with ssh_config keys`.
