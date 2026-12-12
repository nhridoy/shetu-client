//! Host export as an ssh_config snippet or CSV. Never includes passwords, keys or TOTP secrets.

use crate::db::{self, LocalDb, Table};
use crate::host_inherit;
use crate::CryptoState;
use std::collections::HashMap;

struct Exported {
    name: String,
    address: String,
    port: u16,
    user: Option<String>,
    group: Vec<String>,
    tags: Vec<String>,
    /// The effective jump chain's host names, first hop first.
    jumps: Vec<String>,
    key: Option<String>,
    /// The host's own effective proxy (ssh_config only). An unusable one only fails the export
    /// when a written block uses it.
    proxy: Result<Option<crate::proxy::ResolvedProxy>, String>,
    /// `ssh`, `telnet` or `serial`.
    protocol: String,
}

/// Group names from the root down to `id`, following `parent_id` (cycle- and depth-safe).
fn group_path(groups: &HashMap<String, (String, Option<String>)>, id: Option<&str>) -> Vec<String> {
    let mut path = Vec::new();
    let mut next = id.map(String::from);
    while let Some(id) = next.take() {
        if path.len() >= 32 {
            break;
        }
        let Some((name, parent)) = groups.get(&id) else { break };
        path.push(name.clone());
        next = parent.clone();
    }
    path.reverse();
    path
}

/// The hosts to export: those in `group_id`'s subtree (all when `None`), sorted by group then
/// name, plus (flagged `outside`) jump hosts they use from elsewhere in the vault.
fn hosts(db: &LocalDb, crypto: &CryptoState, vault_id: &str, group_id: Option<&str>, with_jumps: bool) -> Result<Vec<(Exported, bool)>, String> {
    let groups: HashMap<String, (String, Option<String>)> = db::list_sync_rows(db, Table::Groups, vault_id, false)?
        .into_iter()
        .map(|g| (g.id, (g.name.unwrap_or_default(), g.parent_id)))
        .collect();
    let rows = db::list_sync_rows(db, Table::Hosts, vault_id, false)?;
    let names: HashMap<&str, &str> = rows.iter().map(|r| (r.id.as_str(), r.name.as_deref().unwrap_or(""))).collect();
    if group_id.is_some_and(|id| !groups.contains_key(id)) {
        return Err("That group no longer exists".into());
    }
    // In the subtree when `group_id` is on the host's parent chain (by id: names can repeat).
    let in_subtree = |mut at: Option<String>| {
        let Some(root) = group_id else { return true };
        for _ in 0..32 {
            match at {
                Some(id) if id == root => return true,
                Some(id) => at = groups.get(&id).and_then(|(_, parent)| parent.clone()),
                None => return false,
            }
        }
        false
    };
    let decrypt = |row: &db::SyncRow| -> Result<serde_json::Value, String> {
        let session = crypto.session.lock().map_err(|e| e.to_string())?;
        crate::team_keys::decrypt_row_secret(db, &session, &row.data, "hosts", &row.vault_id)
            .ok()
            .and_then(|plain| serde_json::from_str(&plain).ok())
            // A silently shorter file would look complete; say which host is missing.
            .ok_or_else(|| format!("Couldn't decrypt host {}", row.name.as_deref().unwrap_or(&row.id)))
    };
    let build = |row: &db::SyncRow, payload: &serde_json::Value, hops: &[String]| {
        let protocol = host_inherit::protocol(payload).to_string();
        if protocol != "ssh" {
            // Only the host's own address, port and username: nothing inherits or routes.
            return Exported {
                name: row.name.clone().unwrap_or_default(),
                address: payload["address"].as_str().unwrap_or_default().to_string(),
                port: payload["port"].as_u64().and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0).unwrap_or(23),
                user: payload["username"].as_str().map(str::trim).filter(|u| !u.is_empty()).map(String::from),
                group: group_path(&groups, row.group_id.as_deref()),
                tags: row.tags.as_deref().and_then(|t| serde_json::from_str(t).ok()).unwrap_or_default(),
                jumps: Vec::new(),
                key: None,
                proxy: Ok(None),
                protocol,
            };
        }
        let chain = host_inherit::group_chain(db, crypto, &row.vault_id, row.group_id.as_deref());
        let effective = host_inherit::resolve_with(
            payload,
            row.auth_type.as_deref().unwrap_or("password"),
            row.key_id.as_deref(),
            &chain,
            &|id| host_inherit::usable_identity(db, crypto, id, &row.vault_id),
        );
        Exported {
            name: row.name.clone().unwrap_or_default(),
            address: payload["address"].as_str().unwrap_or_default().to_string(),
            port: effective.port.0,
            user: effective.username.map(|(u, _)| u),
            group: group_path(&groups, row.group_id.as_deref()),
            tags: row.tags.as_deref().and_then(|t| serde_json::from_str(t).ok()).unwrap_or_default(),
            jumps: hops.iter().filter_map(|id| names.get(id.as_str())).map(|n| n.to_string()).collect(),
            key: effective
                .key_id
                .and_then(|id| host_inherit::usable_key(db, &id, &row.vault_id))
                .and_then(|k| k.name),
            proxy: Ok(None),
            protocol,
        }
    };
    // ssh_config only; an unusable proxy fails the export, like an unusable jump host.
    let proxy_of = |row: &db::SyncRow| -> Result<Option<crate::proxy::ResolvedProxy>, String> {
        if !with_jumps {
            return Ok(None);
        }
        crate::ssh_route::effective_proxy(db, crypto, &row.id)
            .map_err(|e| format!("{}: {e}", row.name.as_deref().unwrap_or(&row.id)))
    };
    // Each host's effective chain (own, legacy or inherited), as the app would connect. A hop
    // that's gone fails the export: a shorter ProxyJump would connect around the chain.
    let hops_of = |row: &db::SyncRow| -> Result<Vec<String>, String> {
        if !with_jumps {
            return Ok(Vec::new());
        }
        let host = row.name.as_deref().unwrap_or(&row.id);
        let hops = crate::ssh_route::effective_jump_chain(db, crypto, &row.id).map_err(|e| format!("{host}: {e}"))?;
        if let Some(i) = hops.iter().position(|id| !names.contains_key(id.as_str())) {
            return Err(format!("{host}: Jump {} of {}: the jump host is unavailable", i + 1, hops.len()));
        }
        // A Telnet/Serial hop gets no Host block, so its ProxyJump would point nowhere.
        for (i, id) in hops.iter().enumerate() {
            let Some(hop) = rows.iter().find(|r| r.id == *id) else { continue };
            let kind = match host_inherit::protocol(&decrypt(hop)?) {
                "ssh" => continue,
                "telnet" => "Telnet",
                _ => "Serial",
            };
            return Err(format!("{host}: Jump {} of {}: \"{}\" is a {kind} host", i + 1, hops.len(), names[id.as_str()]));
        }
        Ok(hops)
    };
    let mut out = Vec::new();
    let mut needed: Vec<String> = Vec::new();
    for row in rows.iter().filter(|r| in_subtree(r.group_id.clone())) {
        let payload = decrypt(row)?;
        if host_inherit::protocol(&payload) != "ssh" {
            out.push((build(row, &payload, &[]), false));
            continue;
        }
        let hops = hops_of(row)?;
        needed.extend(hops.iter().cloned());
        let mut exported = build(row, &payload, &hops);
        exported.proxy = proxy_of(row);
        out.push((exported, false));
    }
    out.sort_by(|(a, _), (b, _)| (&a.group, &a.name).cmp(&(&b.group, &b.name)));
    // Without its own block, a ProxyJump to an outside host wouldn't resolve: fail rather than
    // skip. Outside hops bring their own hops along.
    let mut added = std::collections::HashSet::new();
    while let Some(id) = needed.pop() {
        let Some(row) = rows.iter().find(|r| r.id == id) else { continue };
        if !with_jumps || in_subtree(row.group_id.clone()) || !added.insert(id) {
            continue;
        }
        let payload = decrypt(row)?;
        let hops = hops_of(row)?;
        needed.extend(hops.iter().cloned());
        let mut exported = build(row, &payload, &hops);
        exported.proxy = proxy_of(row);
        out.push((exported, true));
    }
    Ok(out)
}

/// A config word, quoted when it has spaces or quotes so `ssh` reads it as one argument.
fn word(s: &str) -> String {
    // Control characters (line breaks) would end the line and start a new, active directive.
    let s: String = s.chars().filter(|c| !c.is_control()).collect();
    let s = s.as_str();
    if s.is_empty() || s.contains(|c: char| c.is_whitespace() || c == '"') {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

/// ssh runs ProxyJump through a shell (as a generated ProxyCommand), so only plain names pass.
fn safe_jump_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-@:".contains(c))
}

fn ssh_config(hosts: &[(Exported, bool)]) -> Result<String, String> {
    // OpenSSH reaches the first hop through that hop's own ProxyJump; Shetu connects it directly.
    // Such a hop is referenced through a `<name>.no-jump` alias with `ProxyJump none`.
    let routed: HashMap<&str, &Exported> = hosts.iter().map(|(h, _)| (h.name.as_str(), h)).collect();
    let mut direct: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    let block = |out: &mut String, h: &Exported, name: &str, proxy_jump: Option<&str>, proxy: Option<&crate::proxy::ResolvedProxy>| {
        out.push_str(&format!("\nHost {}\n  HostName {}\n", word(name), word(&h.address)));
        if let Some(user) = &h.user {
            out.push_str(&format!("  User {}\n", word(user)));
        }
        out.push_str(&format!("  Port {}\n", h.port));
        if let Some(jumps) = proxy_jump {
            out.push_str(&format!("  ProxyJump {jumps}\n"));
        }
        // A line break in a synced value would start a new directive.
        let clean = |s: &str| s.chars().filter(|c| !c.is_control()).collect::<String>();
        match proxy.map(|p| (&p.name, &p.dial)) {
            Some((_, crate::proxy::ProxyDial::Command { command })) => {
                out.push_str(&format!("  ProxyCommand {}\n", clean(command)));
            }
            Some((name, crate::proxy::ProxyDial::Socks5 { host, port, .. })) => {
                out.push_str(&format!("  # proxy: {} (socks5 {}:{port}, not exported)\n", clean(name), clean(host)));
            }
            Some((name, crate::proxy::ProxyDial::Http { host, port, .. })) => {
                out.push_str(&format!("  # proxy: {} (http {}:{port}, not exported)\n", clean(name), clean(host)));
            }
            None => {}
        }
        if let Some(key) = &h.key {
            let key: String = key.chars().filter(|c| !c.is_control()).collect();
            out.push_str(&format!("  # key: {key}\n"));
        }
    };
    let mut out = String::from("# Exported from Shetu. Keys stay in your Shetu vault.\n");
    for (h, outside) in hosts {
        if h.protocol != "ssh" {
            let kind = if h.protocol == "telnet" { "Telnet" } else { "Serial" };
            out.push_str(&format!("\n# Skipped \"{}\": {kind} host\n", h.name.replace(char::is_control, "")));
            continue;
        }
        if *outside {
            out.push_str("\n# Jump host from outside this group");
        }
        let mut jumps = h.jumps.clone();
        if let Some(jump) = jumps.iter().find(|j| !safe_jump_name(j)) {
            return Err(format!(
                "Jump host \"{jump}\" can't be written as ProxyJump; rename it to letters, digits, . _ - @ : only"
            ));
        }
        if let Some(first) = jumps.first_mut() {
            if let Some((name, _)) = routed.get_key_value(first.as_str()).filter(|(_, hop)| !hop.jumps.is_empty()) {
                direct.insert(name);
                *first = format!("{name}.no-jump");
            }
        }
        // Behind jump hosts the route never uses the host's own proxy.
        let own_proxy = if h.jumps.is_empty() { h.proxy.clone()? } else { None };
        block(&mut out, h, &h.name, (!jumps.is_empty()).then(|| jumps.join(",")).as_deref(), own_proxy.as_ref());
    }
    for name in direct {
        out.push_str(&format!("\n# {}, reached directly: Shetu connects a first jump host without its own jump hosts", name.replace(char::is_control, "")));
        // Reached directly through its own proxy; a ProxyCommand replaces `ProxyJump none`.
        let hop = routed[name];
        let proxy = hop.proxy.clone()?;
        let command = matches!(proxy.as_ref().map(|p| &p.dial), Some(crate::proxy::ProxyDial::Command { .. }));
        block(&mut out, hop, &format!("{name}.no-jump"), (!command).then_some("none"), proxy.as_ref());
    }
    Ok(out)
}

/// A spreadsheet would run a cell starting with these as a formula; a leading ' keeps it text.
pub(crate) const FORMULA_START: [char; 6] = ['=', '+', '-', '@', '\t', '\r'];

fn cell(s: &str) -> String {
    if s.starts_with(FORMULA_START) {
        format!("'{s}")
    } else {
        s.to_string()
    }
}

fn csv(hosts: &[(Exported, bool)]) -> Result<String, String> {
    let mut w = csv::Writer::from_writer(Vec::new());
    w.write_record(["label", "address", "port", "username", "group", "tags", "protocol"]).map_err(|e| e.to_string())?;
    for (h, _) in hosts.iter().filter(|(_, outside)| !outside) {
        w.write_record([
            cell(&h.name),
            cell(&h.address),
            h.port.to_string(),
            cell(h.user.as_deref().unwrap_or("")),
            cell(&h.group.join("/")),
            cell(&h.tags.join(";")),
            // A synced payload can carry any string here.
            cell(&h.protocol),
        ])
        .map_err(|e| e.to_string())?;
    }
    String::from_utf8(w.into_inner().map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

pub(crate) fn export(db: &LocalDb, crypto: &CryptoState, vault_id: &str, group_id: Option<&str>, format: &str) -> Result<String, String> {
    if crate::team_rules::TeamRules::for_vault(db, vault_id)?.block_export {
        return Err("Team policy: this team's hosts can't be exported.".into());
    }
    let hosts = hosts(db, crypto, vault_id, group_id, format == "ssh_config")?;
    match format {
        "ssh_config" => ssh_config(&hosts),
        "csv" => csv(&hosts),
        _ => Err("Unknown export format".into()),
    }
}

#[tauri::command]
pub async fn export_hosts(
    vault_id: String,
    group_id: Option<String>,
    format: String,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
) -> Result<String, String> {
    export(&db, &crypto, &vault_id, group_id.as_deref(), &format)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh_route::tests::{fixture, group_with, host_in, key_row};
    use serde_json::json;

    fn vault() -> (LocalDb, CryptoState, String) {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "Prod", &vault, None, json!({"username": "deploy"}), false);
        group_with(&db, &crypto, "Web", &vault, Some("Prod"), json!({}), false);
        group_with(&db, &crypto, "Other", &vault, None, json!({}), false);
        key_row(&db, &crypto, "k1", &vault);
        host_in(&db, &crypto, "bastion", &vault, "password", None, Some("Prod"), json!({"address": "b.example.com", "port": 22, "password": "pw"}));
        host_in(&db, &crypto, "my web", &vault, "key", Some("k1"), Some("Web"), json!({"address": "10.0.0.4", "port": 2222, "jumpHostId": "bastion"}));
        host_in(&db, &crypto, "lone", &vault, "password", None, Some("Other"), json!({"address": "l.example.com", "username": "me"}));
        db.conn.lock().unwrap().execute("UPDATE hosts SET tags = '[\"a\",\"b\"]' WHERE id = 'my web'", []).unwrap();
        (db, crypto, vault)
    }

    #[test]
    fn team_blocking_export_refuses_both_formats() {
        let (db, crypto, vault) = fixture();
        crate::ssh_route::tests::team_rules(&db, &crypto, &vault, "block_export = 1");
        host_in(&db, &crypto, "h", &vault, "none", None, None, json!({"address": "h.internal", "username": "u"}));
        for format in ["ssh_config", "csv"] {
            assert_eq!(
                export(&db, &crypto, &vault, None, format).err().as_deref(),
                Some("Team policy: this team's hosts can't be exported.")
            );
        }
        let (db, crypto, vault) = fixture();
        crate::ssh_route::tests::team_rules(&db, &crypto, &vault, "keys_only = 1");
        host_in(&db, &crypto, "h", &vault, "none", None, None, json!({"address": "h.internal", "username": "u"}));
        assert!(export(&db, &crypto, &vault, None, "csv").unwrap().contains("h.internal"));
    }

    #[test]
    fn export_ssh_config_effective_values() {
        let (db, crypto, vault) = vault();
        let out = export(&db, &crypto, &vault, None, "ssh_config").unwrap();
        assert!(out.contains("Host \"my web\"\n  HostName 10.0.0.4\n  User deploy\n  Port 2222\n  ProxyJump bastion\n  # key: k1\n"), "{out}");
        assert!(out.contains("Host bastion\n  HostName b.example.com\n  User deploy\n  Port 22\n"), "{out}");
        assert!(!out.contains("pw") && !out.contains("PRIVATE KEY") && !out.contains("password"), "{out}");
    }

    #[test]
    fn export_csv_round_trips() {
        let (db, crypto, vault) = vault();
        let out = export(&db, &crypto, &vault, None, "csv").unwrap();
        assert!(out.starts_with("label,address,port,username,group,tags,protocol\n"), "{out}");
        let back = crate::import::termius_csv::parse_csv(&out, "export.csv").unwrap();
        let web = back.hosts.iter().find(|h| h.name == "my web").unwrap();
        assert_eq!((web.hostname.as_str(), web.port, web.user.as_deref()), ("10.0.0.4", 2222, Some("deploy")));
        assert_eq!(web.folder, vec!["Prod".to_string(), "Web".to_string()]);
        assert_eq!(web.tags, vec!["a".to_string(), "b".to_string()]);
        assert_eq!(back.hosts.len(), 3);
    }

    #[test]
    fn export_group_subtree_only() {
        let (db, crypto, vault) = vault();
        let out = export(&db, &crypto, &vault, Some("Prod"), "csv").unwrap();
        assert!(out.contains("my web") && out.contains("bastion") && !out.contains("lone"), "{out}");
    }

    #[test]
    fn export_group_by_id_not_name() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "s1", &vault, None, json!({}), false);
        group_with(&db, &crypto, "s2", &vault, None, json!({}), false);
        db.conn.lock().unwrap().execute("UPDATE groups SET name = 'Servers'", []).unwrap();
        host_in(&db, &crypto, "one", &vault, "password", None, Some("s1"), json!({"address": "1.1.1.1"}));
        host_in(&db, &crypto, "two", &vault, "password", None, Some("s2"), json!({"address": "2.2.2.2"}));
        let out = export(&db, &crypto, &vault, Some("s1"), "csv").unwrap();
        assert!(out.contains("1.1.1.1") && !out.contains("2.2.2.2"), "{out}");
        assert!(export(&db, &crypto, &vault, Some("gone"), "csv").is_err());
    }

    #[test]
    fn export_fails_loudly_on_an_undecryptable_host() {
        let (db, crypto, vault) = vault();
        db.conn.lock().unwrap().execute("UPDATE hosts SET data = 'garbage' WHERE id = 'lone'", []).unwrap();
        let err = export(&db, &crypto, &vault, None, "csv").unwrap_err();
        assert!(err.contains("lone"), "{err}");
    }

    #[test]
    fn export_keeps_jump_hosts_outside_the_group() {
        let (db, crypto, vault) = vault();
        let out = export(&db, &crypto, &vault, Some("Web"), "ssh_config").unwrap();
        assert!(out.contains("ProxyJump bastion"), "{out}");
        assert!(out.contains("Host bastion\n  HostName b.example.com\n"), "{out}");
        // CSV stays scoped to the group.
        assert!(!export(&db, &crypto, &vault, Some("Web"), "csv").unwrap().contains("bastion"));
    }

    #[test]
    fn undecryptable_outside_jump_host_fails_ssh_config_only() {
        let (db, crypto, vault) = vault();
        db.conn.lock().unwrap().execute("UPDATE hosts SET data = 'garbage' WHERE id = 'bastion'", []).unwrap();
        let err = export(&db, &crypto, &vault, Some("Web"), "ssh_config").unwrap_err();
        assert!(err.contains("bastion"), "{err}");
        assert!(export(&db, &crypto, &vault, Some("Web"), "csv").is_ok());
    }

    #[test]
    fn unsafe_jump_host_name_is_refused() {
        let (db, crypto, vault) = vault();
        db.conn.lock().unwrap().execute("UPDATE hosts SET name = 'b$(id)' WHERE id = 'bastion'", []).unwrap();
        let err = export(&db, &crypto, &vault, None, "ssh_config").unwrap_err();
        assert!(err.contains("b$(id)"), "{err}");
    }

    #[test]
    fn csv_formula_cells_are_guarded_and_round_trip() {
        let (db, crypto, vault) = vault();
        db.conn.lock().unwrap().execute("UPDATE hosts SET name = '=1+2' WHERE id = 'lone'", []).unwrap();
        let out = export(&db, &crypto, &vault, None, "csv").unwrap();
        assert!(out.contains("'=1+2"), "{out}");
        let back = crate::import::termius_csv::parse_csv(&out, "f").unwrap();
        assert!(back.hosts.iter().any(|h| h.name == "=1+2"), "{back:?}");
    }

    #[test]
    fn export_strips_line_breaks_from_every_value() {
        let (db, crypto, vault) = vault();
        let conn = db.conn.lock().unwrap();
        conn.execute("UPDATE keys SET name = 'k\n  ProxyCommand evil' WHERE id = 'k1'", []).unwrap();
        conn.execute("UPDATE hosts SET name = 'my\nweb' WHERE id = 'my web'", []).unwrap();
        drop(conn);
        let out = export(&db, &crypto, &vault, None, "ssh_config").unwrap();
        assert!(!out.contains("\n  ProxyCommand"), "{out}");
        assert!(!out.contains("Host my\n"), "{out}");
    }

    #[test]
    fn export_unknown_format_errors() {
        let (db, crypto, vault) = vault();
        assert!(export(&db, &crypto, &vault, None, "xml").is_err());
    }

    #[test]
    fn export_writes_effective_chains() {
        let (db, crypto, vault) = vault();
        group_with(&db, &crypto, "Chained", &vault, None, json!({"jumpChain": ["bastion"]}), false);
        host_in(&db, &crypto, "j2", &vault, "password", None, Some("Chained"), json!({"address": "j2.example.com", "username": "me"}));
        host_in(&db, &crypto, "deep", &vault, "password", None, None, json!({"address": "d.example.com", "username": "me", "jumpChain": ["bastion", "j2"]}));
        let out = export(&db, &crypto, &vault, None, "ssh_config").unwrap();
        assert!(out.contains("Host deep\n  HostName d.example.com\n  User me\n  Port 22\n  ProxyJump bastion,j2\n"), "{out}");
        // j2 inherits [bastion] from its group, and its own block says so.
        assert!(out.contains("Host j2\n  HostName j2.example.com\n  User me\n  Port 22\n  ProxyJump bastion\n"), "{out}");
    }

    #[test]
    fn a_first_hop_with_its_own_chain_is_reached_directly() {
        let (db, crypto, vault) = vault();
        host_in(&db, &crypto, "c", &vault, "password", None, None, json!({"address": "c.example.com", "username": "me"}));
        host_in(&db, &crypto, "a", &vault, "password", None, None, json!({"address": "a.example.com", "username": "me", "jumpChain": ["c"]}));
        host_in(&db, &crypto, "b", &vault, "password", None, None, json!({"address": "b.example.com", "username": "me"}));
        host_in(&db, &crypto, "d", &vault, "password", None, None, json!({"address": "d.example.com", "username": "me", "jumpChain": ["a", "b"]}));
        let out = export(&db, &crypto, &vault, None, "ssh_config").unwrap();
        // OpenSSH would reach `a` through its own ProxyJump; Shetu connects the first hop directly.
        assert!(out.contains("Host d\n  HostName d.example.com\n  User me\n  Port 22\n  ProxyJump a.no-jump,b\n"), "{out}");
        assert!(out.contains("Host a\n  HostName a.example.com\n  User me\n  Port 22\n  ProxyJump c\n"), "{out}");
        assert!(out.contains("Host a.no-jump\n  HostName a.example.com\n  User me\n  Port 22\n  ProxyJump none\n"), "{out}");
    }

    #[test]
    fn a_command_proxy_is_written() {
        use crate::ssh_route::tests::proxy_row;
        let (db, crypto, vault) = vault();
        proxy_row(&db, &crypto, "pc", &vault, "cf", json!({"kind": "command", "command": "cloudflared access ssh --hostname %h"}), false);
        host_in(&db, &crypto, "cfhost", &vault, "password", None, None, json!({"address": "c.example.com", "username": "me", "proxy": {"id": "pc"}}));
        host_in(&db, &crypto, "behind", &vault, "password", None, None, json!({"address": "b2.example.com", "username": "me", "proxy": {"id": "pc"}, "jumpChain": ["cfhost"]}));
        let out = export(&db, &crypto, &vault, None, "ssh_config").unwrap();
        assert!(out.contains("Host cfhost\n  HostName c.example.com\n  User me\n  Port 22\n  ProxyCommand cloudflared access ssh --hostname %h\n"), "{out}");
        // Behind a jump host the route never uses its own proxy.
        assert!(out.contains("Host behind\n  HostName b2.example.com\n  User me\n  Port 22\n  ProxyJump cfhost\n\n"), "{out}");
    }

    #[test]
    fn a_socks_proxy_is_a_comment() {
        use crate::ssh_route::tests::proxy_row;
        let (db, crypto, vault) = vault();
        proxy_row(&db, &crypto, "ps", &vault, "corp", json!({"kind": "socks5", "host": "proxy.corp", "port": 1080}), false);
        host_in(&db, &crypto, "sh", &vault, "password", None, None, json!({"address": "s.example.com", "username": "me", "proxy": {"id": "ps"}}));
        let out = export(&db, &crypto, &vault, None, "ssh_config").unwrap();
        assert!(out.contains("Host sh\n  HostName s.example.com\n  User me\n  Port 22\n  # proxy: corp (socks5 proxy.corp:1080, not exported)\n"), "{out}");
    }

    #[test]
    fn an_unused_proxy_does_not_block_the_export() {
        use crate::ssh_route::tests::proxy_row;
        let (db, crypto, vault) = vault();
        proxy_row(&db, &crypto, "pgone", &vault, "gone", json!({"kind": "socks5", "host": "p", "port": 1080}), true);
        // Behind a jump host its own proxy is never used, so it can't block the export.
        host_in(&db, &crypto, "behind", &vault, "password", None, None, json!({"address": "b.example.com", "username": "me", "proxy": {"id": "pgone"}, "jumpChain": ["bastion"]}));
        assert!(export(&db, &crypto, &vault, None, "ssh_config").is_ok());
        host_in(&db, &crypto, "direct", &vault, "password", None, None, json!({"address": "d.example.com", "username": "me", "proxy": {"id": "pgone"}}));
        assert_eq!(export(&db, &crypto, &vault, None, "ssh_config").unwrap_err(), "direct: Proxy \"gone\" is unavailable");
    }

    #[test]
    fn a_newline_in_a_command_cannot_add_directives() {
        use crate::ssh_route::tests::proxy_row;
        let (db, crypto, vault) = vault();
        proxy_row(&db, &crypto, "pe", &vault, "evil", json!({"kind": "command", "command": "nc %h %p\n  LocalForward 1 x:1"}), false);
        host_in(&db, &crypto, "eh", &vault, "password", None, None, json!({"address": "e.example.com", "username": "me", "proxy": {"id": "pe"}}));
        let out = export(&db, &crypto, &vault, None, "ssh_config").unwrap();
        assert!(!out.contains("\n  LocalForward"), "{out}");
    }

    #[test]
    fn a_missing_hop_fails_the_export() {
        let (db, crypto, vault) = vault();
        host_in(&db, &crypto, "deep", &vault, "password", None, None, json!({"address": "d.example.com", "username": "me", "jumpChain": ["bastion", "gone"]}));
        // A shorter ProxyJump would connect around the chain.
        assert_eq!(export(&db, &crypto, &vault, None, "ssh_config").unwrap_err(), "deep: Jump 2 of 2: the jump host is unavailable");
    }

    #[test]
    fn csv_export_ignores_jump_chains() {
        let (db, crypto, vault) = vault();
        host_in(&db, &crypto, "deep", &vault, "password", None, None, json!({"address": "d.example.com", "username": "me", "jumpChain": ["gone"]}));
        let out = export(&db, &crypto, &vault, None, "csv").unwrap();
        assert!(out.contains("deep") && !out.contains("gone"), "{out}");
        assert!(out.starts_with("label,address,port,username,group,tags,protocol\n"), "{out}");
    }

    fn with_telnet() -> (LocalDb, CryptoState, String) {
        let (db, crypto, vault) = vault();
        // In Prod, whose username a Telnet host doesn't inherit.
        host_in(&db, &crypto, "switch", &vault, "password", None, Some("Prod"), json!({"address": "10.9.9.9", "username": "admin", "password": "pw", "protocol": "telnet"}));
        (db, crypto, vault)
    }

    #[test]
    fn ssh_config_export_skips_telnet_hosts() {
        let (db, crypto, vault) = with_telnet();
        let out = export(&db, &crypto, &vault, None, "ssh_config").unwrap();
        assert!(out.contains("\n# Skipped \"switch\": Telnet host\n"), "{out}");
        assert!(!out.contains("Host switch") && !out.contains("10.9.9.9"), "{out}");
        assert!(out.contains("Host bastion\n"), "{out}");
    }

    #[test]
    fn csv_export_round_trips_protocol() {
        let (db, crypto, vault) = with_telnet();
        let out = export(&db, &crypto, &vault, None, "csv").unwrap();
        assert!(out.starts_with("label,address,port,username,group,tags,protocol\n"), "{out}");
        let p = crate::import::termius_csv::parse_csv(&out, "f").unwrap();
        let switch = p.hosts.iter().find(|h| h.name == "switch").unwrap();
        assert_eq!(switch.protocol.as_deref(), Some("telnet"));
        assert_eq!((switch.port, switch.user.as_deref()), (23, Some("admin")));
        let bastion = p.hosts.iter().find(|h| h.name == "bastion").unwrap();
        assert_eq!(bastion.protocol, None);
    }

    #[test]
    fn csv_export_escapes_protocol() {
        let (db, crypto, vault) = vault();
        host_in(&db, &crypto, "odd", &vault, "password", None, None, json!({"address": "10.1.1.1", "protocol": "=1+1"}));
        let out = export(&db, &crypto, &vault, None, "csv").unwrap();
        assert!(out.contains(",'=1+1\n"), "{out}");
    }

    #[test]
    fn ssh_config_export_refuses_a_chain_through_a_telnet_host() {
        let (db, crypto, vault) = with_telnet();
        host_in(&db, &crypto, "inner", &vault, "password", None, None, json!({"address": "i.example.com", "username": "me", "jumpChain": ["switch"]}));
        let err = export(&db, &crypto, &vault, None, "ssh_config").unwrap_err();
        assert_eq!(err, "inner: Jump 1 of 1: \"switch\" is a Telnet host");
    }
}
