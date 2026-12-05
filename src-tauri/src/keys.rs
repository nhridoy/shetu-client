use crate::db::{self, LocalDb, SyncRow, Table};
use crate::CryptoState;
use russh::keys::ssh_key::certificate::{CertType, Certificate};
use russh::keys::ssh_key::{
    getrandom::SysRng,
    private::{KeypairData, RsaKeypair},
    rand_core::UnwrapErr,
    LineEnding,
};
use russh::keys::{Algorithm, EcdsaCurve, HashAlg, PrivateKey};
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Serialize)]
pub struct KeyMetadata {
    pub(crate) key_type: String,
    public_key: String,
    pub(crate) fingerprint: String,
}

#[derive(Serialize)]
pub struct GeneratedKey {
    private_key: String,
    key_type: String,
    public_key: String,
    fingerprint: String,
}

pub(crate) fn metadata_for_key(key: &PrivateKey) -> Result<KeyMetadata, String> {
    let key_type = match key.algorithm() {
        Algorithm::Ed25519 => "ed25519",
        Algorithm::Rsa { .. } => "rsa",
        Algorithm::Ecdsa { .. } => "ecdsa",
        other => return Err(format!("Unsupported SSH key type: {other}")),
    };
    Ok(KeyMetadata {
        key_type: key_type.to_string(),
        public_key: key.public_key().to_openssh().map_err(|e| e.to_string())?,
        fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
    })
}

#[tauri::command]
pub fn inspect_private_key(
    private_key: String,
    passphrase: Option<String>,
) -> Result<KeyMetadata, String> {
    let key = russh::keys::decode_secret_key(&private_key, passphrase.as_deref())
        .map_err(|e| format!("Could not read private key: {e}"))?;
    metadata_for_key(&key)
}

fn generate_ssh_key_inner(key_type: String) -> Result<GeneratedKey, String> {
    let mut rng = UnwrapErr(SysRng);
    let key = match key_type.as_str() {
        "ed25519" => PrivateKey::random(&mut rng, Algorithm::Ed25519),
        "ecdsa" => PrivateKey::random(
            &mut rng,
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP256,
            },
        ),
        "rsa" => {
            let pair = RsaKeypair::random(&mut rng, 4096).map_err(|e| e.to_string())?;
            PrivateKey::new(KeypairData::Rsa(pair), "shetu")
        }
        _ => return Err("Unsupported SSH key type".to_string()),
    }
    .map_err(|e| format!("Could not generate SSH key: {e}"))?;
    let metadata = metadata_for_key(&key)?;
    let private_key = key
        .to_openssh(LineEnding::LF)
        .map_err(|e| e.to_string())?
        .to_string();
    Ok(GeneratedKey {
        private_key,
        key_type: metadata.key_type,
        public_key: metadata.public_key,
        fingerprint: metadata.fingerprint,
    })
}

#[tauri::command]
pub async fn generate_ssh_key(key_type: String) -> Result<GeneratedKey, String> {
    tauri::async_runtime::spawn_blocking(move || generate_ssh_key_inner(key_type))
        .await
        .map_err(|e| format!("Key generation task failed: {e}"))?
}

#[tauri::command]
pub fn derive_public_key(private_key: String) -> Result<String, String> {
    let key = russh::keys::decode_secret_key(&private_key, None)
        .map_err(|e| format!("Could not read private key: {e}"))?;
    key.public_key()
        .to_openssh()
        .map_err(|e| format!("Could not encode public key: {e}"))
}

/// Converts PuTTY `.ppk` text to OpenSSH text, re-encrypted with the same passphrase if given.
/// Runs off the main thread: Argon2 and re-encryption take noticeable time.
#[tauri::command]
pub async fn convert_ppk(text: String, passphrase: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || convert_ppk_inner(text, passphrase))
        .await
        .map_err(|e| format!("Key conversion task failed: {e}"))?
}

/// Rejects v3 headers whose Argon2 cost would run before the MAC check can catch a crafted file.
fn check_argon2_limits(text: &str) -> Result<(), String> {
    const MAX_MEMORY_KIB: u64 = 1_048_576; // 1 GiB
    const MAX_PARALLELISM: u64 = 16;
    // Total work (KiB × passes): 1 GiB × 64. puttygen picks passes by timing,
    // so passes alone is not capped.
    const MAX_WORK: u64 = MAX_MEMORY_KIB * 64;
    let (mut memory, mut passes) = (0u64, 0u64);
    // Unparsable values are left for ssh-key to reject.
    for (key, value) in text.lines().filter_map(|l| l.split_once(": ")) {
        let Ok(v) = value.parse::<u64>() else {
            continue;
        };
        match key {
            "Argon2-Memory" => memory = memory.max(v),
            "Argon2-Passes" => passes = passes.max(v),
            "Argon2-Parallelism" if v > MAX_PARALLELISM => return Err(too_large()),
            _ => {}
        }
    }
    if memory > MAX_MEMORY_KIB || memory.saturating_mul(passes) > MAX_WORK {
        return Err(too_large());
    }
    Ok(())
}

fn too_large() -> String {
    "Could not read PuTTY key: Argon2 parameters too large".into()
}

pub(crate) fn convert_ppk_inner(
    text: String,
    passphrase: Option<String>,
) -> Result<String, String> {
    use russh::keys::ssh_key::Error;
    check_argon2_limits(&text)?;
    let passphrase = passphrase.filter(|p| !p.is_empty());
    let key = PrivateKey::from_ppk(&text, passphrase.clone()).map_err(|e| match &e {
        // PpkParseError is not re-exported by ssh-key, so match its variant name.
        Error::Ppk(p) if format!("{p:?}") == "Encrypted" => "PPK_ENCRYPTED".to_string(),
        Error::Ppk(p) if format!("{p:?}") == "IncorrectMac" => "PPK_BAD_PASSPHRASE".to_string(),
        e => format!("Could not read PuTTY key: {e}"),
    })?;
    let key = match passphrase {
        Some(p) => key
            .encrypt(&mut UnwrapErr(SysRng), p)
            .map_err(|e| format!("Could not encrypt key: {e}"))?,
        None => key,
    };
    key.to_openssh(LineEnding::LF)
        .map(|s| s.to_string())
        .map_err(|e| format!("Could not encode key: {e}"))
}

/// A user certificate parsed from its OpenSSH one-line form.
pub(crate) fn parse_certificate(text: &str) -> Result<Certificate, String> {
    let cert = Certificate::from_openssh(text.trim())
        .map_err(|_| "Not an OpenSSH certificate".to_string())?;
    if cert.cert_type() != CertType::User {
        return Err("Host certificates can't be used to log in".into());
    }
    Ok(cert)
}

/// What the Keys page shows about a saved certificate. Times are Unix seconds.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CertificateView {
    pub(crate) key_id: String,
    pub(crate) principals: Vec<String>,
    pub(crate) valid_after: u64,
    pub(crate) valid_before: u64,
    pub(crate) forever: bool,
    pub(crate) ca_fingerprint: String,
    pub(crate) expired: bool,
    pub(crate) not_yet_valid: bool,
    /// The certificate's OpenSSH text (public), for comparing with another copy.
    pub(crate) text: String,
}

pub(crate) fn certificate_view(cert: &Certificate, now: u64) -> CertificateView {
    // OpenSSH: valid while valid_after <= now < valid_before; u64::MAX means "forever".
    let forever = cert.valid_before() == u64::MAX;
    CertificateView {
        key_id: cert.key_id().to_string(),
        principals: cert.valid_principals().to_vec(),
        valid_after: cert.valid_after(),
        valid_before: cert.valid_before(),
        forever,
        ca_fingerprint: cert
            .signature_key()
            .fingerprint(HashAlg::Sha256)
            .to_string(),
        expired: !forever && now >= cert.valid_before(),
        not_yet_valid: now < cert.valid_after(),
        text: cert.to_openssh().unwrap_or_default(),
    }
}

pub(crate) fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// The live key row and its decrypted payload.
pub(crate) fn key_payload(
    db: &LocalDb,
    crypto: &CryptoState,
    id: &str,
) -> Result<(SyncRow, Map<String, Value>), String> {
    let row = db::get_sync_row(db, Table::Keys, id)?
        .filter(|r| r.deleted_at.is_none())
        .ok_or("key not found")?;
    let session = crypto.session.lock().map_err(|e| e.to_string())?;
    let plain =
        crate::team_keys::decrypt_row_secret(db, &session, &row.data, "keys", &row.vault_id)?;
    let payload = serde_json::from_str::<Value>(&plain)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .ok_or("key not found")?;
    Ok((row, payload))
}

pub(crate) fn view_for_key(
    db: &LocalDb,
    crypto: &CryptoState,
    id: &str,
    now: u64,
) -> Option<CertificateView> {
    let (_, payload) = key_payload(db, crypto, id).ok()?;
    let cert = parse_certificate(payload.get("certificate")?.as_str()?).ok()?;
    Some(certificate_view(&cert, now))
}

/// Saves (or with `None`, removes) the key's certificate after checking it belongs to the key.
/// `if_absent` (imports) keeps a different certificate the key already has, checked in this write.
pub(crate) fn set_certificate(
    db: &LocalDb,
    crypto: &CryptoState,
    id: &str,
    certificate: Option<&str>,
    if_absent: bool,
    device_id: &str,
) -> Result<(), String> {
    let (mut row, mut payload) = key_payload(db, crypto, id)?;
    match certificate {
        None => {
            payload.remove("certificate");
        }
        Some(text) => {
            if let Some(existing) = payload
                .get("certificate")
                .and_then(Value::as_str)
                .filter(|_| if_absent)
            {
                if existing.trim() == text.trim() {
                    return Ok(());
                }
                return Err("Key already has another certificate".into());
            }
            let cert = parse_certificate(text)?;
            let pem = payload
                .get("privateKey")
                .and_then(Value::as_str)
                .unwrap_or("");
            // An encrypted OpenSSH key still carries its public key in the clear;
            // PEM/PKCS#8 keys (which login also accepts) need the saved passphrase.
            let passphrase = payload.get("passphrase").and_then(Value::as_str);
            let key = PrivateKey::from_openssh(pem)
                .or_else(|_| russh::keys::decode_secret_key(pem, passphrase))
                .map_err(|_| "key not readable".to_string())?;
            if cert.public_key() != key.public_key().key_data() {
                return Err("This certificate is for a different key".into());
            }
            payload.insert("certificate".into(), Value::String(text.trim().to_string()));
        }
    }
    let session = crypto.session.lock().map_err(|e| e.to_string())?;
    row.data = crate::team_keys::encrypt_row_secret(
        db,
        &session,
        &Value::Object(payload).to_string(),
        "keys",
        &row.vault_id,
    )?;
    drop(session);
    // A sync deletion or edit since the read wins over this save.
    let expected = row.operation_id.clone();
    db::local_mutate_if(db, Table::Keys, &row, device_id, &expected).map(|_| ())
}

#[tauri::command]
pub fn key_certificate_view(
    id: String,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
) -> Option<CertificateView> {
    view_for_key(&db, &crypto, &id, now_secs())
}

#[tauri::command]
pub fn key_certificate_set(
    id: String,
    certificate: Option<String>,
    if_absent: Option<bool>,
    device_id: String,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
) -> Result<(), String> {
    set_certificate(
        &db,
        &crypto,
        &id,
        certificate.as_deref(),
        if_absent.unwrap_or(false),
        &device_id,
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{
        convert_ppk_inner, derive_public_key, generate_ssh_key, generate_ssh_key_inner,
        inspect_private_key,
    };
    use russh::keys::{
        ssh_key::private::{Ed25519Keypair, KeypairData},
        PrivateKey,
    };

    use russh::keys::ssh_key::certificate::{Builder, CertType, Certificate};

    /// A certificate for `key` signed by `ca`, valid between the two Unix times.
    pub(crate) fn sign_cert(
        key: &PrivateKey,
        ca: &PrivateKey,
        cert_type: CertType,
        valid_after: u64,
        valid_before: u64,
    ) -> Certificate {
        let mut b = Builder::new_with_random_nonce(
            &mut rand10::rng(),
            key.public_key().key_data().clone(),
            valid_after,
            valid_before,
        )
        .unwrap();
        b.serial(1).unwrap();
        b.key_id("me").unwrap();
        b.cert_type(cert_type).unwrap();
        b.valid_principal("deploy").unwrap();
        b.sign(ca).unwrap()
    }

    pub(crate) fn random_key(alg: russh::keys::Algorithm) -> PrivateKey {
        PrivateKey::random(&mut rand10::rng(), alg).unwrap()
    }

    const DEVICE: &str = "6f1c1b2e-6b7a-4c1e-9a65-1f2a3b4c5d6e";

    /// A saved key row whose encrypted payload holds `key` (OpenSSH PEM).
    fn key_row(
        db: &crate::db::LocalDb,
        crypto: &crate::CryptoState,
        id: &str,
        vault: &str,
        key: &PrivateKey,
    ) {
        let pem = key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .unwrap()
            .to_string();
        key_row_pem(db, crypto, id, vault, &pem);
    }

    /// A saved key row whose encrypted payload holds `pem` as-is.
    fn key_row_pem(
        db: &crate::db::LocalDb,
        crypto: &crate::CryptoState,
        id: &str,
        vault: &str,
        pem: &str,
    ) {
        let payload = serde_json::json!({ "privateKey": pem }).to_string();
        let data = crate::crypto::encrypt_secret(&payload, "keys", &crypto.session.lock().unwrap())
            .unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO keys (id, vault_id, name, data, created_at, updated_at) VALUES (?1, ?2, ?1, ?3, '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z')",
            rusqlite::params![id, vault, data],
        ).unwrap();
    }

    fn openssh(cert: &Certificate) -> String {
        cert.to_openssh().unwrap()
    }

    #[test]
    fn parse_rejects_junk_and_host_certificates() {
        use russh::keys::Algorithm;
        assert_eq!(
            super::parse_certificate("not a cert").unwrap_err(),
            "Not an OpenSSH certificate"
        );
        let ca = random_key(Algorithm::Ed25519);
        let key = random_key(Algorithm::Ed25519);
        let host = sign_cert(&key, &ca, CertType::Host, 0, u64::MAX);
        assert_eq!(
            super::parse_certificate(&openssh(&host)).unwrap_err(),
            "Host certificates can't be used to log in"
        );
        let user = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        assert!(super::parse_certificate(&format!("  {}\n", openssh(&user))).is_ok());
    }

    #[test]
    fn set_refuses_a_certificate_for_another_key() {
        use russh::keys::Algorithm;
        let (db, crypto, vault) = crate::ssh_route::tests::fixture();
        let (ca, key, other) = (
            random_key(Algorithm::Ed25519),
            random_key(Algorithm::Ed25519),
            random_key(Algorithm::Ed25519),
        );
        key_row(&db, &crypto, "k1", &vault, &key);
        let cert = sign_cert(&other, &ca, CertType::User, 0, u64::MAX);
        assert_eq!(
            super::set_certificate(&db, &crypto, "k1", Some(&openssh(&cert)), false, DEVICE)
                .unwrap_err(),
            "This certificate is for a different key"
        );
    }

    /// A throwaway P-256 key in the older SEC1 PEM format (`ssh-keygen -m PEM`).
    const EC_PEM: &str = "-----BEGIN EC PRIVATE KEY-----
MHcCAQEEINFF24z/LkB2b3EcxJ9BZ/1oVtF/YL7DCNSppI0mB4XcoAoGCCqGSM49
AwEHoUQDQgAE6t2UtuheT/uKrdQw77MLqzsQUvhEptVO9PXCyqRiFXac3IiHz+q/
2/iKptZnfozMqAsShyb5dnWFrDDVmdHf2g==
-----END EC PRIVATE KEY-----
";

    #[test]
    fn set_accepts_a_certificate_for_a_pem_key() {
        let (db, crypto, vault) = crate::ssh_route::tests::fixture();
        key_row_pem(&db, &crypto, "k1", &vault, EC_PEM);
        let key = russh::keys::decode_secret_key(EC_PEM, None).unwrap();
        let ca = random_key(russh::keys::Algorithm::Ed25519);
        let cert = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        super::set_certificate(&db, &crypto, "k1", Some(&openssh(&cert)), false, DEVICE).unwrap();
        assert!(super::view_for_key(&db, &crypto, "k1", 2_000).is_some());
    }

    #[test]
    fn set_if_absent_keeps_another_certificate() {
        use russh::keys::Algorithm;
        let (db, crypto, vault) = crate::ssh_route::tests::fixture();
        let (ca, other_ca, key) = (
            random_key(Algorithm::Ed25519),
            random_key(Algorithm::Ed25519),
            random_key(Algorithm::Ed25519),
        );
        key_row(&db, &crypto, "k1", &vault, &key);
        let first = openssh(&sign_cert(&key, &ca, CertType::User, 0, u64::MAX));
        let second = openssh(&sign_cert(&key, &other_ca, CertType::User, 0, u64::MAX));
        super::set_certificate(&db, &crypto, "k1", Some(&first), true, DEVICE).unwrap();
        assert_eq!(
            super::set_certificate(&db, &crypto, "k1", Some(&second), true, DEVICE).unwrap_err(),
            "Key already has another certificate"
        );
        // The same certificate again is fine, and an explicit replace still works.
        super::set_certificate(&db, &crypto, "k1", Some(&first), true, DEVICE).unwrap();
        super::set_certificate(&db, &crypto, "k1", Some(&second), false, DEVICE).unwrap();
        assert_eq!(
            super::view_for_key(&db, &crypto, "k1", 2_000).unwrap().text,
            second
        );
    }

    #[test]
    fn set_saves_view_reads_remove_clears() {
        use russh::keys::Algorithm;
        let (db, crypto, vault) = crate::ssh_route::tests::fixture();
        let (ca, key) = (
            random_key(Algorithm::Ed25519),
            random_key(Algorithm::Ed25519),
        );
        key_row(&db, &crypto, "k1", &vault, &key);
        let cert = sign_cert(&key, &ca, CertType::User, 1_000, 4_000_000_000);
        super::set_certificate(&db, &crypto, "k1", Some(&openssh(&cert)), false, DEVICE).unwrap();
        let view = super::view_for_key(&db, &crypto, "k1", 2_000).unwrap();
        assert_eq!(
            (
                view.key_id.as_str(),
                view.principals.clone(),
                view.forever,
                view.expired,
                view.not_yet_valid
            ),
            ("me", vec!["deploy".to_string()], false, false, false)
        );
        assert_eq!(
            view.ca_fingerprint,
            ca.public_key()
                .fingerprint(russh::keys::HashAlg::Sha256)
                .to_string()
        );
        // The certificate's own text, for comparing with another copy (imports).
        assert_eq!(view.text, openssh(&cert));
        // The private key is still in the payload.
        assert!(super::key_payload(&db, &crypto, "k1").unwrap().1["privateKey"].is_string());
        super::set_certificate(&db, &crypto, "k1", None, false, DEVICE).unwrap();
        assert!(super::view_for_key(&db, &crypto, "k1", 2_000).is_none());
    }

    #[test]
    fn view_flags_expired_and_future() {
        use russh::keys::Algorithm;
        let (ca, key) = (
            random_key(Algorithm::Ed25519),
            random_key(Algorithm::Ed25519),
        );
        let cert = sign_cert(&key, &ca, CertType::User, 1_000, 2_000);
        assert!(super::certificate_view(&cert, 2_000).expired);
        assert!(super::certificate_view(&cert, 999).not_yet_valid);
        let forever = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        let v = super::certificate_view(&forever, 5_000_000_000);
        assert!(v.forever && !v.expired);
    }

    #[test]
    fn rsa_certificate_names_follow_the_signature_hash() {
        use russh::keys::{Algorithm, HashAlg};
        let ca = random_key(Algorithm::Ed25519);
        let rsa = random_key(Algorithm::Rsa { hash: None });
        let cert = sign_cert(&rsa, &ca, CertType::User, 0, u64::MAX);
        assert_eq!(
            russh::certificate_type_name(&cert, Some(HashAlg::Sha512)),
            "rsa-sha2-512-cert-v01@openssh.com"
        );
        assert_eq!(
            russh::certificate_type_name(&cert, Some(HashAlg::Sha256)),
            "rsa-sha2-256-cert-v01@openssh.com"
        );
        assert_eq!(
            russh::certificate_type_name(&cert, None),
            "ssh-rsa-cert-v01@openssh.com"
        );
        let ed = random_key(Algorithm::Ed25519);
        let cert = sign_cert(&ed, &ca, CertType::User, 0, u64::MAX);
        assert_eq!(
            russh::certificate_type_name(&cert, Some(HashAlg::Sha512)),
            "ssh-ed25519-cert-v01@openssh.com"
        );
    }

    #[test]
    fn derives_openssh_public_key_from_private_key() {
        let private = PrivateKey::new(
            KeypairData::Ed25519(Ed25519Keypair::from_seed(&[7u8; 32])),
            "test",
        )
        .unwrap();
        let pem = private
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .unwrap();
        let expected = private.public_key().to_openssh().unwrap();
        assert_eq!(derive_public_key(pem.to_string()).unwrap(), expected);
    }

    #[test]
    fn rejects_invalid_private_key() {
        assert!(derive_public_key("not a private key".into()).is_err());
    }
    #[test]
    fn inspects_private_key_algorithm_and_rejects_bad_passphrase() {
        let private = PrivateKey::new(
            KeypairData::Ed25519(Ed25519Keypair::from_seed(&[7u8; 32])),
            "test",
        )
        .unwrap();
        let pem = private
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .unwrap();
        let metadata = inspect_private_key(pem.to_string(), None).unwrap();
        assert_eq!(metadata.key_type, "ed25519");
        assert_eq!(
            metadata.public_key,
            private.public_key().to_openssh().unwrap()
        );
        assert!(!metadata.fingerprint.is_empty());
    }

    #[test]
    fn inspects_encrypted_private_key_only_with_correct_passphrase() {
        let private = PrivateKey::new(
            KeypairData::Ed25519(Ed25519Keypair::from_seed(&[9u8; 32])),
            "test",
        )
        .unwrap();
        let encrypted = private
            .encrypt(
                &mut russh::keys::ssh_key::getrandom::SysRng,
                "correct-passphrase",
            )
            .unwrap();
        let pem = encrypted
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .unwrap()
            .to_string();
        assert!(inspect_private_key(pem.clone(), None).is_err());
        assert!(inspect_private_key(pem.clone(), Some("wrong-passphrase".into())).is_err());
        let metadata = inspect_private_key(pem, Some("correct-passphrase".into())).unwrap();
        assert_eq!(metadata.key_type, "ed25519");
        assert_eq!(
            metadata.public_key,
            private.public_key().to_openssh().unwrap()
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn rsa_generation_does_not_block_the_runtime() {
        let task = tokio::spawn(generate_ssh_key("rsa".to_string()));
        tokio::task::yield_now().await;
        assert!(
            !task.is_finished(),
            "RSA generation blocked the runtime thread"
        );
        let generated = task.await.unwrap().unwrap();
        assert_eq!(generated.key_type, "rsa");
    }

    #[test]
    fn generates_valid_keys_for_each_offered_algorithm() {
        for algorithm in ["ed25519", "rsa", "ecdsa"] {
            let generated = generate_ssh_key_inner(algorithm.to_string()).unwrap();
            let metadata = inspect_private_key(generated.private_key.clone(), None).unwrap();
            assert_eq!(metadata.key_type, algorithm);
            assert_eq!(metadata.public_key, generated.public_key);
            assert!(!generated.fingerprint.is_empty());
        }
        assert!(generate_ssh_key_inner("unsupported".into()).is_err());
    }

    // PPK fixtures are generated at test time (no puttygen available) following the
    // PuTTY format spec, from a fixed ed25519 seed, and validated by ssh-key's parser.
    pub(crate) fn ppk_fixture(version: u8, passphrase: Option<&str>) -> String {
        ppk_fixture_seeded(version, passphrase, 5)
    }

    fn ppk_fixture_seeded(version: u8, passphrase: Option<&str>, seed_byte: u8) -> String {
        use aes::Aes256;
        use base64::{engine::general_purpose::STANDARD, Engine};
        use cbc::cipher::{block_padding::NoPadding, BlockModeEncrypt, KeyIvInit};
        use hmac::{Hmac, Mac};
        use sha1::{Digest, Sha1};

        fn string(buf: &mut Vec<u8>, data: &[u8]) {
            buf.extend((data.len() as u32).to_be_bytes());
            buf.extend(data);
        }
        let key = ed_key(seed_byte);
        let KeypairData::Ed25519(kp) = key.key_data() else {
            unreachable!()
        };
        let mut public = vec![];
        string(&mut public, b"ssh-ed25519");
        string(&mut public, &kp.public.0);
        // PuTTY writes the ed25519 secret as a fixed 32-byte string, never with an mpint
        // sign byte (see PUTTYGEN_ED25519 below, whose secret starts with 0xb6).
        let mut private = vec![];
        string(&mut private, &kp.private.to_bytes());
        private.resize(private.len().div_ceil(16) * 16, 0);

        let (encryption, comment) = (
            if passphrase.is_some() {
                "aes256-cbc"
            } else {
                "none"
            },
            "fixture",
        );
        let mut mac_input = vec![];
        for field in [
            &b"ssh-ed25519"[..],
            encryption.as_bytes(),
            comment.as_bytes(),
            &public,
            &private,
        ] {
            string(&mut mac_input, field);
        }
        let encrypt = |key: &[u8], iv: &[u8]| {
            let mut enc = private.clone();
            let len = enc.len();
            cbc::Encryptor::<Aes256>::new_from_slices(key, iv)
                .unwrap()
                .encrypt_padded::<NoPadding>(&mut enc, len)
                .unwrap();
            enc
        };
        let mut kdf_header = String::new();
        let (mac, stored_private) = match (version, passphrase) {
            (3, None) => {
                let mut m = Hmac::<sha2::Sha256>::new_from_slice(&[]).unwrap();
                m.update(&mac_input);
                (m.finalize().into_bytes().to_vec(), private)
            }
            (2, Some(pass)) => {
                let sha = |n: u32| {
                    let mut h = Sha1::new();
                    h.update(n.to_be_bytes());
                    h.update(pass.as_bytes());
                    h.finalize()
                };
                let mut aes_key = sha(0).to_vec();
                aes_key.extend(sha(1));
                aes_key.truncate(32);
                let mut h = Sha1::new();
                h.update(b"putty-private-key-file-mac-key");
                h.update(pass.as_bytes());
                let mut m = Hmac::<Sha1>::new_from_slice(&h.finalize()).unwrap();
                m.update(&mac_input);
                (
                    m.finalize().into_bytes().to_vec(),
                    encrypt(&aes_key, &[0u8; 16]),
                )
            }
            (3, Some(pass)) => {
                // Small Argon2id parameters keep the test fast.
                let salt = [0x5au8; 16];
                let mut out = [0u8; 80];
                argon2::Argon2::new(
                    argon2::Algorithm::Argon2id,
                    argon2::Version::V0x13,
                    argon2::Params::new(256, 1, 1, None).unwrap(),
                )
                .hash_password_into(pass.as_bytes(), &salt, &mut out)
                .unwrap();
                let salt_hex: String = salt.iter().map(|b| format!("{b:02x}")).collect();
                kdf_header = format!(
                    "Key-Derivation: Argon2id\nArgon2-Memory: 256\nArgon2-Passes: 1\nArgon2-Parallelism: 1\nArgon2-Salt: {salt_hex}\n"
                );
                let mut m = Hmac::<sha2::Sha256>::new_from_slice(&out[48..]).unwrap();
                m.update(&mac_input);
                (
                    m.finalize().into_bytes().to_vec(),
                    encrypt(&out[..32], &out[32..48]),
                )
            }
            _ => panic!("unsupported fixture combination"),
        };
        let lines = |b: &[u8]| {
            let e = STANDARD.encode(b);
            let l: Vec<&str> = e
                .as_bytes()
                .chunks(64)
                .map(|c| std::str::from_utf8(c).unwrap())
                .collect();
            format!("{}\n{}\n", l.len(), l.join("\n"))
        };
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        let (pub_l, priv_l) = (lines(&public), lines(&stored_private));
        format!(
            "PuTTY-User-Key-File-{version}: ssh-ed25519\nEncryption: {encryption}\nComment: {comment}\nPublic-Lines: {pub_l}{kdf_header}Private-Lines: {priv_l}Private-MAC: {hex}\n"
        )
    }

    fn ed_key(seed: u8) -> PrivateKey {
        PrivateKey::new(
            KeypairData::Ed25519(Ed25519Keypair::from_seed(&[seed; 32])),
            "",
        )
        .unwrap()
    }

    #[test]
    fn ppk_fixtures_parse_with_ssh_key() {
        PrivateKey::from_ppk(ppk_fixture(3, None), None).unwrap();
        PrivateKey::from_ppk(ppk_fixture(2, Some("pw")), Some("pw".into())).unwrap();
    }

    #[test]
    fn ppk_v3_unencrypted_converts() {
        let out = convert_ppk_inner(ppk_fixture(3, None), None).unwrap();
        let key = russh::keys::decode_secret_key(&out, None).unwrap();
        assert_eq!(
            key.public_key().key_data(),
            ed_key(5).public_key().key_data()
        );
    }

    #[test]
    fn ppk_v2_encrypted_converts_with_passphrase() {
        let out = convert_ppk_inner(ppk_fixture(2, Some("pw")), Some("pw".into())).unwrap();
        assert!(russh::keys::decode_secret_key(&out, None).is_err());
        let key = russh::keys::decode_secret_key(&out, Some("pw")).unwrap();
        assert_eq!(
            key.public_key().key_data(),
            ed_key(5).public_key().key_data()
        );
    }

    #[test]
    fn ppk_encrypted_without_passphrase() {
        assert_eq!(
            convert_ppk_inner(ppk_fixture(2, Some("pw")), None).unwrap_err(),
            "PPK_ENCRYPTED"
        );
    }

    #[test]
    fn ppk_wrong_passphrase() {
        assert_eq!(
            convert_ppk_inner(ppk_fixture(2, Some("pw")), Some("nope".into())).unwrap_err(),
            "PPK_BAD_PASSPHRASE"
        );
    }

    // Seed byte 0x85 sets the high bit of the secret's first byte (the reported failure case).
    const HIGH_BIT_SEED: u8 = 0x85;

    #[test]
    fn ppk_high_bit_seed_converts_in_every_format() {
        for (version, pass) in [(2, Some("pw")), (3, None), (3, Some("pw"))] {
            let text = ppk_fixture_seeded(version, pass, HIGH_BIT_SEED);
            let out = convert_ppk_inner(text, pass.map(Into::into)).unwrap();
            let key = russh::keys::decode_secret_key(&out, pass).unwrap();
            assert_eq!(
                key.public_key().key_data(),
                ed_key(HIGH_BIT_SEED).public_key().key_data(),
                "v{version} encrypted={}",
                pass.is_some()
            );
        }
    }

    #[test]
    fn ppk_high_bit_seed_passphrase_errors() {
        for version in [2, 3] {
            let text = ppk_fixture_seeded(version, Some("pw"), HIGH_BIT_SEED);
            assert_eq!(
                convert_ppk_inner(text.clone(), None).unwrap_err(),
                "PPK_ENCRYPTED"
            );
            assert_eq!(
                convert_ppk_inner(text, Some("nope".into())).unwrap_err(),
                "PPK_BAD_PASSPHRASE"
            );
        }
    }

    // Real puttygen output (ssh-key's tests/examples/id_ed25519.ppk, a public test vector):
    // the secret's first byte is 0xb6 and PuTTY stores it as a plain 32-byte string.
    const PUTTYGEN_ED25519: &str = "PuTTY-User-Key-File-3: ssh-ed25519
Encryption: none
Comment: user@example.com
Public-Lines: 2
AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XF
Sqti
Private-Lines: 1
AAAAILYGwiLRDBba4WxwpNRRc0cuxhfgXGVpINJuVsCPtZHt
Private-MAC: 94140d0344fad6aa1bf7b71e9c93db11ccac8a232f8a51e11c024869d608c82d
";

    #[test]
    fn real_puttygen_ed25519_with_high_bit_secret_converts() {
        let out = convert_ppk_inner(PUTTYGEN_ED25519.into(), None).unwrap();
        let key = russh::keys::decode_secret_key(&out, None).unwrap();
        assert_eq!(
            key.public_key().to_openssh().unwrap(),
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XFSqti user@example.com"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn ppk_conversion_does_not_block_the_runtime() {
        let task = tokio::spawn(super::convert_ppk(
            ppk_fixture(3, Some("pw")),
            Some("pw".into()),
        ));
        tokio::task::yield_now().await;
        assert!(
            !task.is_finished(),
            "PPK conversion blocked the runtime thread"
        );
        assert!(task.await.unwrap().is_ok());
    }

    #[test]
    fn argon2_limit_allows_many_passes_at_default_memory() {
        // puttygen picks passes by timing, so fast machines can exceed 64.
        assert!(super::check_argon2_limits(
            "Argon2-Memory: 8192\nArgon2-Passes: 2000\nArgon2-Parallelism: 1\n"
        )
        .is_ok());
    }

    #[test]
    fn ppk_rejects_oversized_argon2_parameters() {
        let text = ppk_fixture(3, Some("pw"));
        for (from, to) in [
            ("Argon2-Memory: 256", "Argon2-Memory: 4194304"),
            (
                "Argon2-Memory: 256\nArgon2-Passes: 1",
                "Argon2-Memory: 1048576\nArgon2-Passes: 65",
            ),
            ("Argon2-Parallelism: 1", "Argon2-Parallelism: 17"),
        ] {
            let started = std::time::Instant::now();
            assert_eq!(
                convert_ppk_inner(text.replace(from, to), Some("pw".into())).unwrap_err(),
                "Could not read PuTTY key: Argon2 parameters too large",
                "{to}"
            );
            assert!(
                started.elapsed() < std::time::Duration::from_secs(1),
                "{to}"
            );
        }
    }
}
