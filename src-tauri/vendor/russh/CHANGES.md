Copied from russh 0.62.6 (Apache-2.0, see LICENSE-APACHE). Every change Shetu made is listed here.

- `Cargo.toml`: removed the `[[example]]`, `[[test]]` and `[[bench]]` targets and all
  dev-dependencies (their files aren't copied); used through `[patch.crates-io]`.
- `src/lib.rs`: added `certificate_type_name(cert, hash_alg)`. RSA certificates are announced as
  `rsa-sha2-512-cert-v01@openssh.com` / `rsa-sha2-256-cert-v01@openssh.com` matching the hash their
  signature uses; OpenSSH 8.8+ rejects the legacy `ssh-rsa-cert-v01@openssh.com` by default. Other
  certificate types are unchanged.
- `src/client/encrypted.rs`: the certificate probes and `client_make_to_sign` use
  `certificate_type_name`. A saved private key passes SHA-512 (what ssh-key's `try_sign` uses for
  RSA); a custom signer (agent) passes its `hash_alg`. `client_make_to_sign` takes the hash as a new
  parameter (`None` for plain public keys).
- `src/server/encrypted.rs`: a rejection keeps the `partial_success` flag the handler returned
  (the four reject paths reset it after copying it, so the flag never reached the client). Only the
  in-process test servers use the server side.
