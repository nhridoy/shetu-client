//! Saved proxies (SOCKS5, HTTP CONNECT, command): a synced record type whose password stays in Rust.

use crate::db::{self, LocalDb, SyncRow, Table};
use crate::CryptoState;
use serde_json::{Map, Value};

const RECORD: &str = "proxies";
pub(crate) const KINDS: [&str; 3] = ["socks5", "http", "command"];
const TEXT_FIELDS: [&str; 5] = ["kind", "host", "username", "password", "command"];

/// A proxy ciphertext (personal or team): the frontend's generic decrypt must refuse it.
pub fn is_proxy_ciphertext(header: &Value) -> bool {
    use base64::Engine;
    let aad = base64::engine::general_purpose::STANDARD_NO_PAD.encode(RECORD);
    header["record_type"] == RECORD
        || header["aad"].as_str().map(|a| a.trim_end_matches('=')) == Some(aad.as_str())
}

/// The port a proxy uses when none is stored.
pub(crate) fn default_port(kind: &str) -> u16 {
    if kind == "http" {
        8080
    } else {
        1080
    }
}

/// What the edit form may see of a saved proxy: never the password.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyView {
    pub kind: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub has_password: bool,
    pub command: String,
}

fn text<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or("")
}

/// The stored port, or the kind's default when absent; `None` when it isn't a valid port.
pub(crate) fn port_of(payload: &Value) -> Option<u16> {
    match payload.get("port") {
        None | Some(Value::Null) => Some(default_port(text(payload, "kind"))),
        Some(v) => v
            .as_u64()
            .filter(|p| (1..=65535).contains(p))
            .map(|p| p as u16),
    }
}

pub(crate) fn validate(payload: &Value) -> Result<(), String> {
    let kind = text(payload, "kind");
    if !KINDS.contains(&kind) {
        return Err("Choose a proxy type".into());
    }
    if kind == "command" {
        if text(payload, "command").trim().is_empty() {
            return Err("Enter the command".into());
        }
        return Ok(());
    }
    if text(payload, "host").trim().is_empty() {
        return Err("Enter the proxy address".into());
    }
    port_of(payload)
        .map(|_| ())
        .ok_or_else(|| "Port must be 1–65535".into())
}

/// The live (not deleted) row and its decrypted payload.
pub(crate) fn live_payload(
    db: &LocalDb,
    crypto: &CryptoState,
    id: &str,
) -> Option<(SyncRow, Map<String, Value>)> {
    let row = db::get_sync_row(db, Table::Proxies, id)
        .ok()
        .flatten()
        .filter(|r| r.deleted_at.is_none())?;
    let session = crypto.session.lock().ok()?;
    let plain =
        crate::team_keys::decrypt_row_secret(db, &session, &row.data, RECORD, &row.vault_id)
            .ok()?;
    let payload = serde_json::from_str::<Value>(&plain)
        .ok()?
        .as_object()?
        .clone();
    Some((row, payload))
}

pub fn view(db: &LocalDb, crypto: &CryptoState, id: &str) -> Option<ProxyView> {
    let (_, payload) = live_payload(db, crypto, id)?;
    let payload = Value::Object(payload);
    Some(ProxyView {
        kind: text(&payload, "kind").to_string(),
        host: text(&payload, "host").to_string(),
        port: port_of(&payload).unwrap_or_else(|| default_port(text(&payload, "kind"))),
        username: text(&payload, "username").to_string(),
        has_password: !text(&payload, "password").is_empty(),
        command: text(&payload, "command").to_string(),
    })
}

/// Text fields keep on absent or `""`, clear on `null`, set on text; `port` sets on a number.
fn apply_patch(payload: &mut Map<String, Value>, patch: &Value) {
    for key in TEXT_FIELDS {
        match patch.get(key) {
            Some(Value::Null) => {
                payload.remove(key);
            }
            Some(Value::String(v)) if !v.is_empty() => {
                payload.insert(key.into(), Value::String(v.clone()));
            }
            _ => {}
        }
    }
    match patch.get("port") {
        Some(Value::Null) => {
            payload.remove("port");
        }
        Some(v @ Value::Number(_)) => {
            payload.insert("port".into(), v.clone());
        }
        _ => {}
    }
}

/// Create (`id` None) or merge-update.
pub fn save(
    db: &LocalDb,
    crypto: &CryptoState,
    id: Option<&str>,
    vault_id: &str,
    name: &str,
    patch: &Value,
    device_id: &str,
) -> Result<SyncRow, String> {
    let (row, mut payload) = match id {
        Some(id) => {
            let (row, payload) = live_payload(db, crypto, id).ok_or("proxy not found")?;
            (Some(row), payload)
        }
        None => (None, Map::new()),
    };
    apply_patch(&mut payload, patch);
    validate(&Value::Object(payload.clone()))?;
    let mut row = row.unwrap_or_else(|| SyncRow {
        id: uuid::Uuid::new_v4().to_string(),
        vault_id: vault_id.to_string(),
        ..Default::default()
    });
    if !name.trim().is_empty() || row.name.is_none() {
        row.name = Some(name.to_string());
    }
    let session = crypto.session.lock().map_err(|e| e.to_string())?;
    row.data = crate::team_keys::encrypt_row_secret(
        db,
        &session,
        &Value::Object(payload).to_string(),
        RECORD,
        &row.vault_id,
    )?;
    drop(session);
    match id {
        // A sync deletion or edit since the read wins over this save.
        Some(_) => {
            let expected = row.operation_id.clone();
            db::local_mutate_if(db, Table::Proxies, &row, device_id, &expected)
        }
        None => db::local_mutate(db, Table::Proxies, &row, device_id),
    }
}

/// Live hosts and groups in the vault whose own `proxy` picks this proxy.
pub fn usage(db: &LocalDb, crypto: &CryptoState, proxy_id: &str, vault_id: &str) -> (u32, u32) {
    let uses = |table: Table, record_type: &str| {
        db::list_sync_rows(db, table, vault_id, false)
            .unwrap_or_default()
            .iter()
            .filter(|row| {
                crate::host_inherit::decrypt_payload(db, crypto, row, record_type)
                    .is_some_and(|p| p["proxy"]["id"] == proxy_id)
            })
            .count() as u32
    };
    (uses(Table::Hosts, "hosts"), uses(Table::Groups, "groups"))
}

#[tauri::command]
pub fn proxy_view(
    id: String,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
) -> Option<ProxyView> {
    view(&db, &crypto, &id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn proxy_save(
    id: Option<String>,
    vault_id: String,
    name: String,
    patch: Value,
    device_id: String,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
) -> Result<SyncRow, String> {
    save(
        &db,
        &crypto,
        id.as_deref(),
        &vault_id,
        &name,
        &patch,
        &device_id,
    )
}

#[derive(serde::Serialize)]
pub struct ProxyUsage {
    hosts: u32,
    groups: u32,
}

/// How many hosts and groups use the proxy, for the delete warning.
#[tauri::command]
pub fn proxy_usage(
    proxy_id: String,
    vault_id: String,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
) -> ProxyUsage {
    let (hosts, groups) = usage(&db, &crypto, &proxy_id, &vault_id);
    ProxyUsage { hosts, groups }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh_route::tests::{fixture, group_with, host_in};
    use serde_json::json;

    const DEVICE: &str = "6f1c1b2e-6b7a-4c1e-9a65-1f2a3b4c5d6e";

    fn socks(db: &LocalDb, crypto: &CryptoState, vault: &str) -> String {
        let patch = json!({"kind": "socks5", "host": "proxy.corp", "port": 1080, "username": "u", "password": "s3cret"});
        save(db, crypto, None, vault, "corp", &patch, DEVICE)
            .unwrap()
            .id
    }

    #[test]
    fn save_and_view_round_trip_hides_the_password() {
        let (db, crypto, vault) = fixture();
        let id = socks(&db, &crypto, &vault);
        let v = view(&db, &crypto, &id).unwrap();
        assert_eq!(
            (
                v.kind.as_str(),
                v.host.as_str(),
                v.port,
                v.username.as_str(),
                v.has_password,
                v.command.as_str()
            ),
            ("socks5", "proxy.corp", 1080, "u", true, "")
        );
        assert!(!serde_json::to_string(&v).unwrap().contains("s3cret"));
        let row = db::get_sync_row(&db, Table::Proxies, &id).unwrap().unwrap();
        assert!(!row.data.contains("s3cret") && !row.data.contains("proxy.corp"));
        assert_eq!(row.name.as_deref(), Some("corp"));
    }

    #[test]
    fn empty_password_keeps_and_null_clears() {
        let (db, crypto, vault) = fixture();
        let id = socks(&db, &crypto, &vault);
        save(
            &db,
            &crypto,
            Some(&id),
            &vault,
            "corp",
            &json!({"password": ""}),
            DEVICE,
        )
        .unwrap();
        assert!(view(&db, &crypto, &id).unwrap().has_password);
        save(
            &db,
            &crypto,
            Some(&id),
            &vault,
            "corp",
            &json!({"password": null}),
            DEVICE,
        )
        .unwrap();
        assert!(!view(&db, &crypto, &id).unwrap().has_password);
    }

    #[test]
    fn validate_rejects_bad_payloads() {
        assert_eq!(validate(&json!({})).unwrap_err(), "Choose a proxy type");
        assert_eq!(
            validate(&json!({"kind": "socks4", "host": "p"})).unwrap_err(),
            "Choose a proxy type"
        );
        assert_eq!(
            validate(&json!({"kind": "socks5", "host": " "})).unwrap_err(),
            "Enter the proxy address"
        );
        assert_eq!(
            validate(&json!({"kind": "http", "host": "p", "port": 0})).unwrap_err(),
            "Port must be 1–65535"
        );
        assert_eq!(
            validate(&json!({"kind": "http", "host": "p", "port": 70000})).unwrap_err(),
            "Port must be 1–65535"
        );
        assert_eq!(
            validate(&json!({"kind": "command", "command": "  "})).unwrap_err(),
            "Enter the command"
        );
        assert!(validate(&json!({"kind": "socks5", "host": "p"})).is_ok());
        assert!(validate(
            &json!({"kind": "command", "command": "cloudflared access ssh --hostname %h"})
        )
        .is_ok());
    }

    #[test]
    fn default_ports_fill_in() {
        let (db, crypto, vault) = fixture();
        let id = save(
            &db,
            &crypto,
            None,
            &vault,
            "web",
            &json!({"kind": "http", "host": "squid"}),
            DEVICE,
        )
        .unwrap()
        .id;
        assert_eq!(view(&db, &crypto, &id).unwrap().port, 8080);
    }

    #[test]
    fn proxy_ciphertext_is_recognised() {
        let (db, crypto, vault) = fixture();
        let id = socks(&db, &crypto, &vault);
        let row = db::get_sync_row(&db, Table::Proxies, &id).unwrap().unwrap();
        let header: Value = serde_json::from_str(&row.data).unwrap();
        assert!(is_proxy_ciphertext(&header));
        assert!(is_proxy_ciphertext(&json!({"record_type": "proxies"})));
        assert!(!is_proxy_ciphertext(&json!({"record_type": "hosts"})));
    }

    #[test]
    fn usage_counts_hosts_and_groups() {
        let (db, crypto, vault) = fixture();
        let id = socks(&db, &crypto, &vault);
        host_in(
            &db,
            &crypto,
            "a",
            &vault,
            "none",
            None,
            None,
            json!({"address": "a", "proxy": {"id": id}}),
        );
        host_in(
            &db,
            &crypto,
            "b",
            &vault,
            "none",
            None,
            None,
            json!({"address": "b", "proxy": {"id": "other"}}),
        );
        group_with(
            &db,
            &crypto,
            "g",
            &vault,
            None,
            json!({"proxy": {"id": id}}),
            false,
        );
        group_with(
            &db,
            &crypto,
            "gone",
            &vault,
            None,
            json!({"proxy": {"id": id}}),
            true,
        );
        assert_eq!(usage(&db, &crypto, &id, &vault), (1, 1));
    }
}
