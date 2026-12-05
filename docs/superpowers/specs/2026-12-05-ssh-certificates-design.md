# SSH user certificates — design

Date: 2026-12-05 · Status: approved · Gap doc row: "SSH certificates (user certs)" (connections phase,
item 3)

## Why

Teams that run an SSH certificate authority (step-ca, Vault SSH, Teleport, or a plain
`ssh-keygen -s` CA) give users short- or long-lived certificates instead of adding public keys to
every server's `authorized_keys`. Servers then accept only certificates signed by the CA. Shetu
can't log in to those servers today: it offers the raw key, and certificates the SSH agent holds
are presented as plain keys too, which a certificate-only server rejects.

## Decisions (from the brainstorm)

- **Sources:** a certificate saved **on a saved key** (imported or pasted, synced and encrypted
  with the key), and certificates the **SSH agent** offers.
- **Where it lives:** in the saved key's encrypted payload. Hosts and identities that use the key
  get the certificate automatically. No server change.
- **RSA certificates work, like Termius** (which announces `rsa-sha2-256/512-cert-v01` since
  9.26.0). russh 0.62 announces every RSA certificate as the legacy `ssh-rsa-cert-v01@openssh.com`,
  which OpenSSH 8.8+ rejects by default, so we **vendor a patched russh** (see below).
- **Host certificates (CA trust for host keys) are out of scope** for this change. russh 0.62
  neither offers certificate host-key algorithms nor passes a host certificate to the host-key
  check, so it needs russh changes; it becomes its own later item.

## Goals

- Log in to servers that accept only CA-signed user certificates, from a saved key or the agent.
- See a saved certificate's principals, validity window and signing CA on the Keys page; spot an
  expired one before connecting.
- Import a key's certificate from ssh_config imports when it sits next to the key file.

## Non-goals

- Host certificates / `@cert-authority` trust (later item).
- Requesting or renewing certificates from a CA (no step-ca/Vault/Teleport integration).
- A certificate file path re-read on each connect (device-local); several certificates per key.
- Certificates for FIDO2/security keys (no sk-key support yet).

## Anti-goals

- Saving a certificate that doesn't belong to the key (wrong public key): it would never work and
  hides the real problem.
- Treating an expired certificate as the reason a login failed without saying so.

## Data model

- Key payload (encrypted, as today `{ privateKey, passphrase? }`) gains
  `certificate?: string` — the OpenSSH one-line format (`ssh-ed25519-cert-v01@openssh.com AAAA…
  comment`).
- No plain columns change; nothing new reaches the server in the clear.

## Saving a certificate (Rust)

- `key_certificate_set(id, certificate: Option<String>)`:
  - `None` removes it.
  - Parses the text (one line; leading/trailing whitespace trimmed). Errors: `"Not an OpenSSH
    certificate"`, `"This certificate is for a different key"` (its public key must equal the saved
    key's public key), `"Host certificates can't be used to log in"` (cert type must be *user*).
  - Merges into the key payload and saves (re-encrypted, synced) like other key edits.
- `key_certificate_view(id) -> Option<CertificateView>`:
  `{ keyId, principals: string[], validAfter, validBefore, forever, caFingerprint, expired, notYetValid }`
  (times as Unix seconds; `forever` when valid-before is the OpenSSH "forever" value).

## Logging in (`ssh_auth::login`)

1. **Saved key with a certificate:** if the certificate is currently valid, try
   `authenticate_openssh_cert(user, key, cert)` first. If the server rejects it, fall back to the
   plain key (some servers accept both). An expired or not-yet-valid certificate is skipped (plain
   key still tried).
2. **Saved key without a certificate:** unchanged.
3. **Agent:** certificate identities are tried **before** plain key identities *(my call: `ssh-add`
   loads a key and its certificate together, and the agent try cap would otherwise drop the
   certificate)*. A certificate identity uses `authenticate_certificate_with(cert, hash, signer)`
   (RSA: SHA-256, as for plain agent keys); a plain key identity is unchanged. The existing agent
   caps count each identity once.
4. If every method fails and a saved certificate was skipped for its validity, the error says so:
   `"… (the key's certificate expired on <date>)"` / `"… is not valid until <date>"`.
5. Jump hosts use the same login code, so certificates work on every hop.

## Vendored russh (RSA certificate names)

- `src-tauri/vendor/russh/` holds russh 0.62.6 unchanged except for the RSA certificate algorithm
  name in user authentication: an RSA certificate is announced as `rsa-sha2-512-cert-v01@openssh.com`
  or `rsa-sha2-256-cert-v01@openssh.com`, matching the hash its signature actually uses (saved key:
  the hash russh signs with; agent: the `hash_alg` passed in). Non-RSA certificates are untouched.
- Wired with `[patch.crates-io] russh = { path = "vendor/russh" }`; the crate keeps its Apache-2.0
  license and NOTICE; `vendor/russh/CHANGES.md` lists the patch (the same pattern as the patched
  OpenDAL FTP copy). Offering the patch upstream is a follow-up.

## Who can set a certificate

Anyone who can edit the key can set or remove its certificate, including on team-vault keys
*(my call: same rule as editing the key itself; no extra role check)*. Every key payload rewrite
(import, rename, passphrase change) keeps the `certificate` field.

## UI

- **Keys page, key card:** a small line under the key — `Certificate · until 12 Mar 2027` (or
  `Certificate · no expiry`, or red `Certificate expired 3 Dec 2026`).
- **Key actions:** *Add certificate…* / *Replace certificate…* / *Remove certificate*. Adding opens
  a dialog to paste the `-cert.pub` text or pick the file; errors from `key_certificate_set` show
  inline. A details view lists principals, validity, the CA fingerprint and the key id.
- **Import key modal:** an optional certificate field, so a key and its certificate can be added
  together.

## Imports

- **ssh_config import:** for each imported key file, a certificate is attached when the host has
  `CertificateFile` pointing at it, or when `<key>-cert.pub` exists next to the key file (OpenSSH's
  default). A certificate that fails `key_certificate_set` checks is noted (`"Certificate not
  imported: <reason>"`) and the key imports without it. *(My calls:)*
  - A key that already exists in Shetu (matched by fingerprint) gets the certificate only if it has
    none; if it has a different one it keeps it, noted `"Key already has another certificate; kept
    it"`.
  - Two hosts naming different certificates for the same key: the first wins, the other is noted.
  - A `CertificateFile` whose key isn't imported (missing key, agent-only host) is noted
    `"Certificate not imported: its key isn't imported"`.
- Other importers: unchanged.

## Approaches considered

| Approach | Trade-off | Picked |
|---|---|---|
| Certificate on the saved key | No server change; hosts/identities follow the key | **Yes** |
| Separate synced Certificates list | Several certs per key; server table, more screens | No |
| Certificate on each host | Easy to find; repeated per host, goes stale per host | No |
| Agent-only | Smallest; certs in files don't work | No (user chose key + agent) |
| Refuse RSA certificates | No russh changes; RSA-key users can't use certificates | No (user chose to match Termius with a patched russh) |

## Left to the builder

- Where the certificate parsing helpers live (`keys.rs` is the natural home); the exact
  `CertificateView` field names in TypeScript.
- How the web key store calls the new commands; the dialog layout.
- Tests: certificate parse/match/type errors; a saved cert logs in to an in-test SSH server that
  accepts only certificates from a test CA (russh server with `auth_openssh_certificate`); fallback
  to the plain key when the cert is rejected; expired cert skipped with the message; agent
  certificate identity uses certificate auth (agent mocked); ssh_config import attaches
  `-cert.pub`; UI states (no expiry / until / expired).
- Tests for the patch: an RSA certificate logs in to an in-test russh server and is announced as
  `rsa-sha2-512-cert-v01@openssh.com` (saved key) / `rsa-sha2-256-cert-v01@openssh.com` (agent).
- **Manual merge checklist:** an RSA certificate against OpenSSH 8.8+ with default settings; a real CA (`ssh-keygen -s ca -I me -n deploy -V +1d id_ed25519.pub`)
  with `TrustedUserCAKeys` on a server that has no `authorized_keys` for you; the same via
  `ssh-add` of key + cert into the agent; a jump host that also requires certificates.
