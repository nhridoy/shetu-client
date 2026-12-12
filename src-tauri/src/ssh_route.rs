use crate::ssh::SshHandler;
use crate::{
    db::{self, LocalDb, Table},
    ssh::{self, SshConfig},
    CryptoState,
};

pub struct RouteConnection {
    pub target: russh::client::Handle<SshHandler>,
    /// Every jump host's session, first hop first; kept open as long as the target is used.
    pub jumps: Vec<russh::client::Handle<SshHandler>>,
}

/// Which hop of a route failed, so callers need not parse the message; also which hop a login prompt is for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RouteHop {
    /// 1-based position among `count` jump hosts.
    Jump { index: u8, count: u8 },
    Target,
}

impl RouteHop {
    /// "Jump 2 of 3" for a jump host; `None` for the destination.
    pub fn label(&self) -> Option<String> {
        match self {
            RouteHop::Jump { index, count } => Some(format!("Jump {index} of {count}")),
            RouteHop::Target => None,
        }
    }
}

impl serde::Serialize for RouteHop {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(match self {
            RouteHop::Jump { .. } => "jump",
            RouteHop::Target => "target",
        })
    }
}

#[derive(Debug)]
pub struct RouteError {
    pub hop: RouteHop,
    pub message: String,
}

impl From<RouteError> for String {
    fn from(error: RouteError) -> Self {
        error.message
    }
}

async fn open_target_channel<H: russh::client::Handler>(
    bastion: &russh::client::Handle<H>,
    target_host: &str,
    target_port: u16,
) -> Result<russh::ChannelStream<russh::client::Msg>, String> {
    bastion
        .channel_open_direct_tcpip(target_host, target_port as u32, "127.0.0.1", 0)
        .await
        .map(|channel| channel.into_stream())
        .map_err(|error| format!("channel through the previous hop: {error}"))
}

/// One hop to connect: where it is, which hop it is, and what its errors start with.
pub(crate) struct Hop {
    pub host: String,
    pub port: u16,
    pub hop: RouteHop,
    pub prefix: Option<String>,
}

/// Connects `hops` in order: the first with `connect`, each next one with `over` on a
/// `direct-tcpip` channel from the previous session. Returns every session, last = destination.
pub(crate) async fn connect_hops<H, C, CF, O, OF>(
    hops: &[Hop],
    connect: C,
    over: O,
    channel_timeout: std::time::Duration,
) -> Result<Vec<russh::client::Handle<H>>, RouteError>
where
    H: russh::client::Handler,
    C: FnOnce(usize) -> CF,
    CF: std::future::Future<Output = Result<russh::client::Handle<H>, String>>,
    O: Fn(usize, russh::ChannelStream<russh::client::Msg>) -> OF,
    OF: std::future::Future<Output = Result<russh::client::Handle<H>, String>>,
{
    let fail = |i: usize, message: String| RouteError {
        hop: hops[i].hop,
        message: match &hops[i].prefix {
            Some(prefix) => format!("{prefix}: {message}"),
            None => message,
        },
    };
    let mut handles: Vec<russh::client::Handle<H>> = Vec::with_capacity(hops.len());
    let mut connect = Some(connect);
    for (i, next) in hops.iter().enumerate() {
        let handle = match handles.last() {
            None => (connect.take().expect("only the first hop connects directly"))(i)
                .await
                .map_err(|e| fail(i, e))?,
            Some(previous) => {
                let stream = tokio::time::timeout(channel_timeout, open_target_channel(previous, &next.host, next.port))
                    .await
                    .map_err(|_| "didn't open a channel in time".to_string())
                    .and_then(|opened| opened)
                    // The previous hop is the one that couldn't forward; name it too.
                    .map_err(|e| {
                        let previous = hops[i - 1].prefix.as_deref().unwrap_or("the previous hop");
                        fail(i, format!("{previous} couldn't open a connection to it: {e}"))
                    })?;
                over(i, stream).await.map_err(|e| fail(i, e))?
            }
        };
        handles.push(handle);
    }
    Ok(handles)
}

/// The SSH handshake and login over a hop's channel, timed out unless a login prompt is open.
async fn over_with_timeout(
    handler: SshHandler,
    config: &SshConfig,
    stream: russh::ChannelStream<russh::client::Msg>,
    progress: Option<(&tauri::AppHandle, &str)>,
    timeout: std::time::Duration,
) -> Result<russh::client::Handle<SshHandler>, String> {
    let prompt_watch = handler.prompt_watch();
    let mut connection = Box::pin(ssh::authenticate_over_stream(handler, config, stream, progress));
    let mut network_wait = std::time::Duration::ZERO;
    loop {
        tokio::select! {
            result = &mut connection => return result,
            _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {
                if !prompt_watch.is_waiting() {
                    network_wait += std::time::Duration::from_millis(100);
                    if network_wait >= timeout {
                        return Err("SSH handshake through the previous hop timed out".to_string());
                    }
                }
            }
        }
    }
}

/// Connects through every jump host on the route, then to the destination. `jump_handler` builds
/// the handler for a jump host's own config.
pub async fn connect_saved_route(
    route: &SavedRoute,
    target_handler: SshHandler,
    jump_handler: impl Fn(&SshConfig) -> SshHandler,
    progress: Option<(&tauri::AppHandle, &str)>,
) -> Result<RouteConnection, RouteError> {
    let count = route.jumps.len() as u8;
    let mut hops: Vec<Hop> = route
        .jumps
        .iter()
        .enumerate()
        .map(|(i, jump)| Hop {
            host: jump.config.host.clone(),
            port: jump.config.port,
            hop: RouteHop::Jump { index: i as u8 + 1, count },
            prefix: Some(format!("Jump {} of {count} ({})", i + 1, jump.name)),
        })
        .collect();
    hops.push(Hop {
        host: route.target.host.clone(),
        port: route.target.port,
        hop: RouteHop::Target,
        prefix: (count > 0).then(|| "destination connection".to_string()),
    });
    let configs: Vec<&SshConfig> = route.jumps.iter().map(|j| &j.config).chain([&route.target]).collect();
    let last = configs.len() - 1;
    let target_handler = std::sync::Mutex::new(Some(target_handler));
    let handler_for = |i: usize| -> SshHandler {
        if i == last {
            target_handler.lock().ok().and_then(|mut h| h.take()).expect("the destination connects once")
        } else {
            jump_handler(configs[i]).at_hop(hops[i].hop)
        }
    };
    let timeout = crate::ssh_options::connect_timeout(&crate::ssh_options::defaults());
    let mut handles = connect_hops(
        &hops,
        |i| ssh::connect_authenticated(handler_for(i), configs[i], progress),
        |i, stream| over_with_timeout(handler_for(i), configs[i], stream, progress, timeout),
        timeout,
    )
    .await?;
    let target = handles.pop().expect("the destination is always the last hop");
    Ok(RouteConnection { target, jumps: handles })
}

/// One jump host on a route, in connection order.
#[derive(Clone)]
pub struct RouteJump {
    pub id: String,
    pub name: String,
    pub config: SshConfig,
}

#[derive(Clone)]
pub struct SavedRoute {
    pub target_id: String,
    pub target: SshConfig,
    /// First hop first; empty for a direct connection.
    pub jumps: Vec<RouteJump>,
}

/// Most jump hosts one route may go through.
pub const MAX_JUMPS: usize = 8;

fn host_payload(db: &LocalDb, crypto: &CryptoState, row: &db::SyncRow) -> Result<serde_json::Value, String> {
    let keys = crypto.session.lock().map_err(|e| e.to_string())?;
    let plaintext = crate::team_keys::decrypt_row_secret(db, &keys, &row.data, "hosts", &row.vault_id)?;
    serde_json::from_str(&plaintext).map_err(|_| "invalid saved host payload".to_string())
}

/// A payload's own chain; `None` means inherit. `jumpChain` wins; a legacy `jumpHostId` is a
/// one-hop chain, and a legacy `null` inherits like an absent chain.
fn own_chain(payload: &serde_json::Value) -> Result<Option<Vec<String>>, String> {
    use serde_json::Value;
    match payload.get("jumpChain") {
        Some(Value::Array(items)) => {
            return items
                .iter()
                .map(|v| v.as_str().filter(|s| !s.is_empty()).map(String::from).ok_or_else(|| "invalid jump chain".to_string()))
                .collect::<Result<Vec<_>, _>>()
                .map(Some)
        }
        None | Some(Value::Null) => {}
        Some(_) => return Err("invalid jump chain".into()),
    }
    match payload.get("jumpHostId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if id.is_empty() => Ok(None),
        Some(Value::String(id)) => Ok(Some(vec![id.clone()])),
        _ => Err("invalid bastion reference".into()),
    }
}

/// The nearest group's chain. A walk that stops early (a deleted, unreadable or other-vault
/// group) before finding one fails rather than quietly connecting without it.
fn inherited_chain(db: &LocalDb, crypto: &CryptoState, vault: &str, group_id: Option<&str>) -> Result<Vec<String>, String> {
    let (groups, stopped) = crate::host_inherit::group_walk(db, crypto, vault, group_id);
    for group in &groups {
        if let Some(chain) = group.payload.get("jumpChain").filter(|v| !v.is_null()) {
            if let Some(chain) = own_chain(&serde_json::json!({ "jumpChain": chain }))? {
                return Ok(chain);
            }
        }
    }
    match stopped {
        Some(group) => Err(format!("Couldn't read the jump hosts set on group {group}")),
        None => Ok(Vec::new()),
    }
}

/// The hop ids a host connects through, after every rule (inheritance, the hop limit, no
/// repeats, an inherited chain stopping before the host itself).
pub fn effective_jump_chain(db: &LocalDb, crypto: &CryptoState, host_id: &str) -> Result<Vec<String>, String> {
    let row = db::get_sync_row(db, Table::Hosts, host_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or("destination host unavailable")?;
    let chain = match own_chain(&host_payload(db, crypto, &row)?)? {
        Some(chain) => {
            if chain.iter().any(|hop| hop == host_id) {
                return Err("A host can't be in its own jump chain".into());
            }
            chain
        }
        None => {
            let mut chain = inherited_chain(db, crypto, &row.vault_id, row.group_id.as_deref())?;
            // The group's own jump boxes use only the hops before them.
            if let Some(at) = chain.iter().position(|hop| hop == host_id) {
                chain.truncate(at);
            }
            chain
        }
    };
    if chain.len() > MAX_JUMPS {
        return Err(format!("A jump chain can have at most {MAX_JUMPS} jump hosts"));
    }
    let mut seen = std::collections::HashSet::new();
    if !chain.iter().all(|hop| seen.insert(hop)) {
        return Err("A jump chain can't use the same host twice".into());
    }
    Ok(chain)
}

fn load_proxy(db: &LocalDb, crypto: &CryptoState, id: &str, vault: &str) -> Result<crate::proxy::ResolvedProxy, String> {
    use serde_json::Value;
    let row = db::get_sync_row(db, Table::Proxies, id).ok().flatten();
    let name = row.as_ref().and_then(|r| r.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| id.to_string());
    let unavailable = || format!("Proxy \"{name}\" is unavailable");
    row.filter(|r| r.deleted_at.is_none() && r.vault_id == vault).ok_or_else(unavailable)?;
    let (_, payload) = crate::proxies::live_payload(db, crypto, id).ok_or_else(unavailable)?;
    let payload = Value::Object(payload);
    crate::proxies::validate(&payload).map_err(|_| unavailable())?;
    let text = |key: &str| payload.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    let port = crate::proxies::port_of(&payload).ok_or_else(unavailable)?;
    let dial = match text("kind").as_str() {
        "socks5" => crate::proxy::ProxyDial::Socks5 { host: text("host"), port, username: text("username"), password: text("password") },
        "http" => crate::proxy::ProxyDial::Http { host: text("host"), port, username: text("username"), password: text("password") },
        _ => crate::proxy::ProxyDial::Command { command: text("command") },
    };
    Ok(crate::proxy::ResolvedProxy { id: id.to_string(), name, dial })
}

/// The proxy a host is reached through: its own `proxy`, else its nearest group's. A set but
/// unusable proxy fails rather than quietly connecting without it.
pub fn effective_proxy(db: &LocalDb, crypto: &CryptoState, host_id: &str) -> Result<Option<crate::proxy::ResolvedProxy>, String> {
    use serde_json::Value;
    let row = db::get_sync_row(db, Table::Hosts, host_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or("host unavailable")?;
    let own = host_payload(db, crypto, &row)?.get("proxy").filter(|v| !v.is_null()).cloned();
    let pick = match own {
        Some(pick) => pick,
        None => {
            let (groups, stopped) = crate::host_inherit::group_walk(db, crypto, &row.vault_id, row.group_id.as_deref());
            match groups.iter().find_map(|g| g.payload.get("proxy").filter(|v| !v.is_null()).cloned()) {
                Some(pick) => pick,
                None => {
                    return match stopped {
                        Some(group) => Err(format!("Couldn't read the proxy set on group {group}")),
                        None => Ok(None),
                    }
                }
            }
        }
    };
    if pick.get("none") == Some(&Value::Bool(true)) {
        return Ok(None);
    }
    let id = pick.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()).ok_or("invalid proxy setting")?;
    load_proxy(db, crypto, id, &row.vault_id).map(Some)
}

/// The proxy that carries a route's first connection (the destination, or its first jump host).
pub(crate) fn first_hop_proxy(route: &SavedRoute) -> Option<&crate::proxy::ResolvedProxy> {
    match route.jumps.first() {
        Some(jump) => jump.config.proxy.as_ref(),
        None => route.target.proxy.as_ref(),
    }
}

/// True when connecting would run a local command (never done by background checks).
pub(crate) fn runs_a_command(proxy: Option<&crate::proxy::ResolvedProxy>) -> bool {
    matches!(proxy.map(|p| &p.dial), Some(crate::proxy::ProxyDial::Command { .. }))
}

/// What the web needs to ask before a connect: the first hop's proxy.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub command: Option<String>,
}

pub(crate) fn first_hop_proxy_info(db: &LocalDb, crypto: &CryptoState, host_id: &str) -> Result<Option<ProxyInfo>, String> {
    let chain = effective_jump_chain(db, crypto, host_id)?;
    let first = chain.first().map_or(host_id, String::as_str);
    Ok(effective_proxy(db, crypto, first)?.map(|p| {
        let (kind, command) = match p.dial {
            crate::proxy::ProxyDial::Socks5 { .. } => ("socks5", None),
            crate::proxy::ProxyDial::Http { .. } => ("http", None),
            crate::proxy::ProxyDial::Command { command } => ("command", Some(command)),
        };
        ProxyInfo { id: p.id, name: p.name, kind: kind.into(), command }
    }))
}

#[tauri::command]
pub fn effective_proxy_for_host(
    host_id: String,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
) -> Result<Option<ProxyInfo>, String> {
    first_hop_proxy_info(&db, &crypto, &host_id)
}

pub fn resolve_saved_route(
    db: &LocalDb,
    crypto: &CryptoState,
    host_id: &str,
) -> Result<SavedRoute, String> {
    resolve_saved_route_as(db, crypto, host_id, None)
}

/// `username` applies to the destination only, as in [`ssh::load_host_config_as`].
pub fn resolve_saved_route_as(
    db: &LocalDb,
    crypto: &CryptoState,
    host_id: &str,
    username: Option<&str>,
) -> Result<SavedRoute, String> {
    let row = db::get_sync_row(db, Table::Hosts, host_id)?
        .filter(|row| row.deleted_at.is_none())
        .ok_or("destination host unavailable")?;
    if host_payload(db, crypto, &row).is_ok_and(|p| crate::host_inherit::protocol(&p) != "ssh") {
        return Err(format!("\"{}\" isn't an SSH host", row.name.as_deref().unwrap_or(host_id)));
    }
    let rules = crate::team_rules::TeamRules::for_vault(db, &row.vault_id)?;
    let target = ssh::load_host_config_as(db, crypto, host_id, username)?;
    let chain = effective_jump_chain(db, crypto, host_id)?;
    if rules.require_jump_host && chain.is_empty() {
        return Err("Team policy: connect to this host through a jump host.".into());
    }
    let count = chain.len();
    let mut jumps = Vec::with_capacity(count);
    for (i, id) in chain.into_iter().enumerate() {
        let at = format!("Jump {} of {count}", i + 1);
        let hop = db::get_sync_row(db, Table::Hosts, &id)?
            .filter(|hop| hop.deleted_at.is_none() && hop.vault_id == row.vault_id)
            .ok_or_else(|| format!("{at}: the jump host is unavailable"))?;
        let name = hop.name.clone().unwrap_or_else(|| id.clone());
        match host_payload(db, crypto, &hop).ok().as_ref().map(crate::host_inherit::protocol) {
            Some("telnet") => return Err(format!("Jump host \"{name}\" is a Telnet host")),
            Some("serial") => return Err(format!("Jump host \"{name}\" is a Serial host")),
            _ => {}
        }
        let config = ssh::load_host_config(db, crypto, &id).map_err(|e| format!("{at} ({name}): {e}"))?;
        jumps.push(RouteJump { id, name, config });
    }
    // Only the first connection goes through a proxy: that host's own.
    let mut target = target;
    if rules.keys_only {
        for config in std::iter::once(&mut target).chain(jumps.iter_mut().map(|jump| &mut jump.config)) {
            config.keys_only = true;
            config.password = None;
        }
    }
    match jumps.first_mut() {
        Some(first) => {
            first.config.proxy = effective_proxy(db, crypto, &first.id).map_err(|e| format!("Jump 1 of {count} ({}): {e}", first.name))?
        }
        None => target.proxy = effective_proxy(db, crypto, host_id)?,
    }
    Ok(SavedRoute {
        target_id: host_id.into(),
        target,
        jumps,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{crypto, db, CryptoState};
    use std::sync::Arc;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct TestBastion;

    impl russh::server::Handler for TestBastion {
        type Error = russh::Error;
        async fn auth_none(&mut self, _: &str) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }
        async fn channel_open_direct_tcpip(
            &mut self,
            channel: russh::Channel<russh::server::Msg>,
            _: &str,
            port: u32,
            _: &str,
            _: u32,
            reply: russh::server::ChannelOpenHandle,
            _: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            match tokio::net::TcpStream::connect(("127.0.0.1", port as u16)).await {
                Ok(mut socket) => {
                    reply.accept().await;
                    tokio::spawn(async move {
                        let mut stream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut stream, &mut socket).await;
                    });
                }
                Err(_) => {
                    reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                }
            }
            Ok(())
        }
    }

    struct TestClient;
    impl russh::client::Handler for TestClient {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _: &russh::keys::ssh_key::PublicKey,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    #[tokio::test]
    async fn direct_tcp_channel_carries_bytes_through_bastion() {
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_port = target.local_addr().unwrap().port();
        let target_task = tokio::spawn(async move {
            let (mut socket, _) = target.accept().await.unwrap();
            let mut buffer = [0u8; 4];
            socket.read_exact(&mut buffer).await.unwrap();
            socket.write_all(&buffer).await.unwrap();
        });
        let bastion = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bastion_addr = bastion.local_addr().unwrap();
        let mut config = russh::server::Config::default();
        config.keys.push(
            russh::keys::ssh_key::PrivateKey::random(
                &mut rand10::rng(),
                russh::keys::ssh_key::Algorithm::Ed25519,
            )
            .unwrap(),
        );
        let config = Arc::new(config);
        let bastion_task = tokio::spawn(async move {
            let (socket, _) = bastion.accept().await.unwrap();
            russh::server::run_stream(config, socket, TestBastion)
                .await
                .unwrap();
        });
        let mut client = russh::client::connect(
            Arc::new(russh::client::Config::default()),
            bastion_addr,
            TestClient,
        )
        .await
        .unwrap();
        assert!(client.authenticate_none("user").await.unwrap().success());
        let mut stream = open_target_channel(&client, "target.internal", target_port)
            .await
            .unwrap();
        stream.write_all(b"ping").await.unwrap();
        let mut echo = [0u8; 4];
        stream.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"ping");
        target_task.await.unwrap();
        drop(stream);
        drop(client);
        bastion_task.abort();
    }

    pub(crate) fn fixture() -> (db::LocalDb, CryptoState, String) {
        let db = db::open(":memory:").unwrap();
        let mut keys = crypto::KeySession::new();
        crypto::generate_account_material(&mut keys).unwrap();
        (
            db,
            CryptoState {
                session: Mutex::new(keys),
            },
            uuid::Uuid::new_v4().to_string(),
        )
    }

    fn host(db: &db::LocalDb, crypto: &CryptoState, id: &str, vault: &str, jump: Option<&str>) {
        let payload = serde_json::json!({"address": format!("{id}.internal"), "port": 22, "username": "user", "jumpHostId": jump});
        let data = crypto::encrypt_secret(
            &payload.to_string(),
            "hosts",
            &crypto.session.lock().unwrap(),
        )
        .unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO hosts (id, vault_id, name, data, auth_type, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'none', '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z')",
            rusqlite::params![id, vault, id, data],
        ).unwrap();
    }

    #[test]
    fn resolves_one_bastion_without_exposing_route_as_plaintext_metadata() {
        let (db, crypto, vault) = fixture();
        host(&db, &crypto, "bastion", &vault, None);
        host(&db, &crypto, "target", &vault, Some("bastion"));
        let route = resolve_saved_route(&db, &crypto, "target").unwrap();
        assert_eq!(route.target.host, "target.internal");
        assert_eq!(route.jumps.len(), 1);
        assert_eq!(route.jumps[0].config.host, "bastion.internal");
        let row = db::get_sync_row(&db, db::Table::Hosts, "target")
            .unwrap()
            .unwrap();
        assert!(!row.data.contains("bastion.internal"));
    }

    #[test]
    fn rejects_missing_cross_vault_and_self_bastions() {
        let (db, crypto, vault) = fixture();
        let other = uuid::Uuid::new_v4().to_string();
        host(&db, &crypto, "missing-target", &vault, Some("gone"));
        host(&db, &crypto, "cross-target", &vault, Some("other"));
        host(&db, &crypto, "other", &other, None);
        host(&db, &crypto, "self", &vault, Some("self"));
        for id in ["missing-target", "cross-target", "self"] {
            assert!(resolve_saved_route(&db, &crypto, id).is_err(), "{id}");
        }
    }

    fn plain(id: &str) -> serde_json::Value {
        serde_json::json!({"address": format!("{id}.internal"), "port": 22, "username": "user"})
    }

    fn with(id: &str, extra: serde_json::Value) -> serde_json::Value {
        let mut v = plain(id);
        for (k, val) in extra.as_object().unwrap() {
            v[k] = val.clone();
        }
        v
    }

    fn hops(db: &db::LocalDb, crypto: &CryptoState, id: &str) -> Result<Vec<String>, String> {
        resolve_saved_route(db, crypto, id).map(|r| r.jumps.into_iter().map(|j| j.id).collect())
    }

    #[test]
    fn own_chain_resolves_in_order() {
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "a", &vault, "none", None, None, plain("a"));
        host_in(&db, &crypto, "b", &vault, "none", None, None, plain("b"));
        host_in(&db, &crypto, "t", &vault, "none", None, None, with("t", serde_json::json!({"jumpChain": ["a", "b"]})));
        let route = resolve_saved_route(&db, &crypto, "t").unwrap();
        let ids: Vec<_> = route.jumps.iter().map(|j| j.id.as_str()).collect();
        assert_eq!(ids, ["a", "b"]);
        assert_eq!(route.jumps[0].config.host, "a.internal");
        assert_eq!(route.jumps[1].config.host, "b.internal");
        assert_eq!(route.jumps[1].name, "b");
    }

    #[test]
    fn legacy_jump_host_id_is_a_one_hop_chain() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "g", &vault, None, serde_json::json!({"jumpChain": ["a"]}), false);
        host_in(&db, &crypto, "a", &vault, "none", None, None, plain("a"));
        host_in(&db, &crypto, "b", &vault, "none", None, None, plain("b"));
        host_in(&db, &crypto, "old", &vault, "none", None, None, with("old", serde_json::json!({"jumpHostId": "b"})));
        host_in(&db, &crypto, "direct", &vault, "none", None, Some("g"), with("direct", serde_json::json!({"jumpHostId": null})));
        assert_eq!(hops(&db, &crypto, "old").unwrap(), ["b"]);
        assert_eq!(hops(&db, &crypto, "direct").unwrap(), ["a"]);
    }

    #[test]
    fn group_chain_is_inherited_and_empty_list_opts_out() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "parent", &vault, None, serde_json::json!({"jumpChain": ["b"]}), false);
        group_with(&db, &crypto, "g", &vault, Some("parent"), serde_json::json!({"jumpChain": ["a"]}), false);
        group_with(&db, &crypto, "plain", &vault, Some("parent"), serde_json::json!({}), false);
        host_in(&db, &crypto, "a", &vault, "none", None, None, plain("a"));
        host_in(&db, &crypto, "b", &vault, "none", None, None, plain("b"));
        host_in(&db, &crypto, "x", &vault, "none", None, Some("g"), plain("x"));
        host_in(&db, &crypto, "y", &vault, "none", None, Some("g"), with("y", serde_json::json!({"jumpChain": []})));
        host_in(&db, &crypto, "z", &vault, "none", None, Some("plain"), plain("z"));
        assert_eq!(hops(&db, &crypto, "x").unwrap(), ["a"]);
        assert!(hops(&db, &crypto, "y").unwrap().is_empty());
        assert_eq!(hops(&db, &crypto, "z").unwrap(), ["b"]);
    }

    #[test]
    fn inherited_chain_stops_before_the_host() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "prod", &vault, None, serde_json::json!({"jumpChain": ["bastion", "jump2"]}), false);
        for id in ["bastion", "jump2", "web"] {
            host_in(&db, &crypto, id, &vault, "none", None, Some("prod"), plain(id));
        }
        assert!(hops(&db, &crypto, "bastion").unwrap().is_empty());
        assert_eq!(hops(&db, &crypto, "jump2").unwrap(), ["bastion"]);
        assert_eq!(hops(&db, &crypto, "web").unwrap(), ["bastion", "jump2"]);
    }

    #[test]
    fn own_chain_rules() {
        let (db, crypto, vault) = fixture();
        let ids: Vec<String> = (0..9).map(|i| format!("h{i}")).collect();
        for id in &ids {
            host_in(&db, &crypto, id, &vault, "none", None, None, plain(id));
        }
        host_in(&db, &crypto, "selfish", &vault, "none", None, None, with("selfish", serde_json::json!({"jumpChain": ["h0", "selfish"]})));
        host_in(&db, &crypto, "twice", &vault, "none", None, None, with("twice", serde_json::json!({"jumpChain": ["h0", "h1", "h0"]})));
        host_in(&db, &crypto, "long", &vault, "none", None, None, with("long", serde_json::json!({"jumpChain": ids})));
        host_in(&db, &crypto, "eight", &vault, "none", None, None, with("eight", serde_json::json!({"jumpChain": ids[..8]})));
        for id in ["selfish", "twice", "long"] {
            assert!(hops(&db, &crypto, id).is_err(), "{id}");
        }
        assert_eq!(hops(&db, &crypto, "eight").unwrap().len(), 8);
    }

    #[test]
    fn a_deleted_hop_fails_the_route() {
        let (db, crypto, vault) = fixture();
        let other = uuid::Uuid::new_v4().to_string();
        host_in(&db, &crypto, "far", &other, "none", None, None, plain("far"));
        host_in(&db, &crypto, "t", &vault, "none", None, None, with("t", serde_json::json!({"jumpChain": ["gone"]})));
        host_in(&db, &crypto, "u", &vault, "none", None, None, with("u", serde_json::json!({"jumpChain": ["far"]})));
        for id in ["t", "u"] {
            let err = hops(&db, &crypto, id).unwrap_err();
            assert!(err.contains("Jump 1 of 1"), "{id}: {err}");
        }
    }

    #[test]
    fn a_chain_beyond_the_depth_limit_fails_the_route() {
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "a", &vault, "none", None, None, plain("a"));
        group_with(&db, &crypto, "g0", &vault, None, serde_json::json!({"jumpChain": ["a"]}), false);
        for i in 1..=16 {
            group_with(&db, &crypto, &format!("g{i}"), &vault, Some(&format!("g{}", i - 1)), serde_json::json!({}), false);
        }
        host_in(&db, &crypto, "t", &vault, "none", None, Some("g16"), plain("t"));
        // g0 is never read, so connecting directly could skip its chain.
        assert!(hops(&db, &crypto, "t").unwrap_err().contains("g0"));
    }

    #[test]
    fn a_broken_group_walk_fails_the_route() {
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "a", &vault, "none", None, None, plain("a"));
        group_with(&db, &crypto, "gone", &vault, None, serde_json::json!({"jumpChain": ["a"]}), true);
        group_with(&db, &crypto, "child", &vault, Some("gone"), serde_json::json!({}), false);
        db.conn.lock().unwrap().execute(
            "INSERT INTO groups (id, vault_id, name, parent_id, data, created_at, updated_at) VALUES ('junk', ?1, 'junk', NULL, 'not-encrypted', '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z')",
            rusqlite::params![vault],
        ).unwrap();
        group_with(&db, &crypto, "under-junk", &vault, Some("junk"), serde_json::json!({}), false);
        group_with(&db, &crypto, "intact", &vault, None, serde_json::json!({}), false);
        host_in(&db, &crypto, "t", &vault, "none", None, Some("child"), plain("t"));
        host_in(&db, &crypto, "u", &vault, "none", None, Some("under-junk"), plain("u"));
        host_in(&db, &crypto, "v", &vault, "none", None, Some("intact"), plain("v"));
        assert!(hops(&db, &crypto, "t").unwrap_err().contains("gone"));
        assert!(hops(&db, &crypto, "u").unwrap_err().contains("junk"));
        assert!(hops(&db, &crypto, "v").unwrap().is_empty());
    }

    use crate::ssh::StartupAction;

    fn host_with(db: &db::LocalDb, crypto: &CryptoState, id: &str, vault: &str, payload: serde_json::Value) {
        let data = crypto::encrypt_secret(&payload.to_string(), "hosts", &crypto.session.lock().unwrap()).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO hosts (id, vault_id, name, data, auth_type, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'none', '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z')",
            rusqlite::params![id, vault, id, data],
        ).unwrap();
    }

    fn snippet(db: &db::LocalDb, crypto: &CryptoState, id: &str, vault: &str, command: &str, deleted: bool) {
        let data = crypto::encrypt_secret(&serde_json::json!({"command": command}).to_string(), "snippets", &crypto.session.lock().unwrap()).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO snippets (id, vault_id, name, data, created_at, updated_at, deleted_at) VALUES (?1, ?2, ?1, ?3, '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z', ?4)",
            rusqlite::params![id, vault, data, deleted.then_some("2026-10-03T00:00:00Z")],
        ).unwrap();
    }

    fn startup_of(startup: serde_json::Value) -> Option<StartupAction> {
        let (db, crypto, vault) = fixture();
        snippet(&db, &crypto, "s1", &vault, "htop", false);
        snippet(&db, &crypto, "s2", "other-vault", "top", false);
        snippet(&db, &crypto, "s3", &vault, "gone", true);
        snippet(&db, &crypto, "s4", &vault, "tail -n {{ lines }} app.log", false);
        host_with(&db, &crypto, "h", &vault, serde_json::json!({"address": "a", "startup": startup}));
        crate::ssh::load_host_config(&db, &crypto, "h").unwrap().startup
    }

    #[test]
    fn host_options_parse_keepalive_env_and_command() {
        let (db, crypto, vault) = fixture();
        host_with(&db, &crypto, "h", &vault, serde_json::json!({"address": "a", "keepaliveSecs": 120,
            "env": [{"name":"LANG","value":"C.UTF-8"},{"name":"1BAD","value":"x"},{"name":"OK_2","value":"y"},{"name":"NUM","value":5}],
            "startup": {"command": "tmux a"}}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!(c.keepalive_secs, Some(120));
        assert_eq!(c.env, vec![("LANG".to_string(), "C.UTF-8".to_string()), ("OK_2".to_string(), "y".to_string())]);
        assert_eq!(c.startup, Some(StartupAction::Command("tmux a".into())));
    }

    #[test]
    fn startup_snippet_resolves_in_same_vault() {
        assert_eq!(startup_of(serde_json::json!({"snippetId": "s1"})), Some(StartupAction::Command("htop".into())));
    }

    #[test]
    fn startup_snippet_in_other_vault_is_missing() {
        assert_eq!(startup_of(serde_json::json!({"snippetId": "s2"})), Some(StartupAction::MissingSnippet));
    }

    #[test]
    fn startup_snippet_with_variables_is_not_sent() {
        // Nothing can fill {{lines}} at connect time; typing the braces would run junk.
        assert_eq!(startup_of(serde_json::json!({"snippetId": "s4"})), Some(StartupAction::SnippetHasVariables));
    }

    #[test]
    fn deleted_or_absent_snippet_is_missing() {
        for id in ["s3", "nope"] {
            assert_eq!(startup_of(serde_json::json!({"snippetId": id})), Some(StartupAction::MissingSnippet), "{id}");
        }
    }

    #[test]
    fn host_options_tolerate_junk_payload() {
        let (db, crypto, vault) = fixture();
        host_with(&db, &crypto, "h", &vault, serde_json::json!({"address": "a", "keepaliveSecs": "abc", "env": "x", "startup": {}}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!(c.keepalive_secs, None);
        assert!(c.env.is_empty());
        assert_eq!(c.startup, None);
        assert!(resolve_saved_route(&db, &crypto, "h").is_ok());
        assert_eq!(startup_of(serde_json::json!({"command": "  "})), None);
    }

    #[test]
    fn legacy_payload_has_no_options() {
        let (db, crypto, vault) = fixture();
        host(&db, &crypto, "h", &vault, None);
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.keepalive_secs, c.env.is_empty(), c.startup), (None, true, None));
    }

    #[test]
    fn forward_agent_parsed_from_payload() {
        let (db, crypto, vault) = fixture();
        for (i, (v, want)) in [(serde_json::json!(true), true), (serde_json::json!("yes"), false), (serde_json::Value::Null, false)].into_iter().enumerate() {
            let id = format!("h{i}");
            host_with(&db, &crypto, &id, &vault, serde_json::json!({"address": "a", "forwardAgent": v}));
            assert_eq!(crate::ssh::load_host_config(&db, &crypto, &id).unwrap().forward_agent, want);
        }
    }

    #[allow(clippy::too_many_arguments)]
    #[test]
    fn jump_through_a_telnet_host_is_refused() {
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "j", &vault, "none", None, None, with("j", serde_json::json!({"protocol": "telnet"})));
        host_in(&db, &crypto, "s", &vault, "none", None, None, with("s", serde_json::json!({"protocol": "serial"})));
        host_in(&db, &crypto, "t", &vault, "none", None, None, with("t", serde_json::json!({"jumpChain": ["j"]})));
        host_in(&db, &crypto, "u", &vault, "none", None, None, with("u", serde_json::json!({"jumpChain": ["s"]})));
        assert_eq!(resolve_saved_route(&db, &crypto, "t").err().as_deref(), Some("Jump host \"j\" is a Telnet host"));
        assert_eq!(resolve_saved_route(&db, &crypto, "u").err().as_deref(), Some("Jump host \"s\" is a Serial host"));
    }

    /// Makes `vault` a team vault (key included) in a cached team with the given guard-rail columns set.
    /// Call before adding hosts: host_in encrypts with the vault's key.
    pub(crate) fn team_rules(db: &db::LocalDb, crypto: &CryptoState, vault: &str, set: &str) {
        let team = uuid::Uuid::new_v4().to_string();
        let key = crate::team_keys::generate_vault_key();
        let wrapped = crypto::wrap_team_key(&key, &team, vault, 1, &crypto.session.lock().unwrap()).unwrap();
        db::store_wrapped_team_key(db, vault, &team, 1, &wrapped).unwrap();
        db::store_team_vault_meta(db, vault, &team, 1, "ready").unwrap();
        db.conn.lock().unwrap().execute(
            &format!("INSERT INTO team_records (account_id,id,owner_id,name,created_at,updated_at,sync_status) VALUES ('{a}','{team}','{a}','T','c','u','synced')", a = uuid::Uuid::new_v4()),
            [],
        ).unwrap();
        db.conn.lock().unwrap().execute(&format!("UPDATE team_records SET {set} WHERE id = ?1"), [&team]).unwrap();
    }

    #[test]
    fn team_requiring_a_jump_host_refuses_direct_routes() {
        let (db, crypto, vault) = fixture();
        team_rules(&db, &crypto, &vault, "require_jump_host = 1");
        host_in(&db, &crypto, "j", &vault, "none", None, None, plain("j"));
        host_in(&db, &crypto, "direct", &vault, "none", None, None, plain("direct"));
        host_in(&db, &crypto, "t", &vault, "none", None, None, with("t", serde_json::json!({"jumpChain": ["j"]})));
        assert_eq!(
            resolve_saved_route(&db, &crypto, "direct").err().as_deref(),
            Some("Team policy: connect to this host through a jump host.")
        );
        assert!(resolve_saved_route(&db, &crypto, "t").is_ok());
        // A personal vault has no team rules.
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "direct", &vault, "none", None, None, plain("direct"));
        assert!(resolve_saved_route(&db, &crypto, "direct").is_ok());
    }

    #[test]
    fn keys_only_team_marks_every_hop_and_drops_saved_passwords() {
        let (db, crypto, vault) = fixture();
        team_rules(&db, &crypto, &vault, "keys_only = 1");
        host_in(&db, &crypto, "j", &vault, "password", None, None, with("j", serde_json::json!({"password": "pw"})));
        host_in(&db, &crypto, "t", &vault, "password", None, None, with("t", serde_json::json!({"password": "pw", "jumpChain": ["j"]})));
        let route = resolve_saved_route(&db, &crypto, "t").unwrap();
        assert!(route.target.keys_only && route.jumps[0].config.keys_only);
        assert_eq!((route.target.password, route.jumps[0].config.password.clone()), (None, None));
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "t", &vault, "password", None, None, with("t", serde_json::json!({"password": "pw"})));
        let route = resolve_saved_route(&db, &crypto, "t").unwrap();
        assert!(!route.target.keys_only);
        assert_eq!(route.target.password.as_deref(), Some("pw"));
    }

    /// Forwards (runtime `prepare`) and SFTP resolve through this same route.
    #[test]
    fn connecting_ssh_to_a_telnet_host_is_refused() {
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "t", &vault, "none", None, None, with("t", serde_json::json!({"protocol": "telnet"})));
        assert_eq!(resolve_saved_route(&db, &crypto, "t").err().as_deref(), Some("\"t\" isn't an SSH host"));
    }

    pub(crate) fn host_in(db: &db::LocalDb, crypto: &CryptoState, id: &str, vault: &str, auth: &str, key_id: Option<&str>, group: Option<&str>, payload: serde_json::Value) {
        let data = crate::team_keys::encrypt_row_secret(db, &crypto.session.lock().unwrap(), &payload.to_string(), "hosts", vault).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO hosts (id, vault_id, name, data, auth_type, key_id, group_id, created_at, updated_at) VALUES (?1, ?2, ?1, ?3, ?4, ?5, ?6, '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z')",
            rusqlite::params![id, vault, data, auth, key_id, group],
        ).unwrap();
    }

    pub(crate) fn group_with(db: &db::LocalDb, crypto: &CryptoState, id: &str, vault: &str, parent: Option<&str>, payload: serde_json::Value, deleted: bool) {
        let data = crypto::encrypt_secret(&payload.to_string(), "groups", &crypto.session.lock().unwrap()).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO groups (id, vault_id, name, parent_id, data, created_at, updated_at, deleted_at) VALUES (?1, ?2, ?1, ?3, ?4, '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z', ?5)",
            rusqlite::params![id, vault, parent, data, deleted.then_some("2026-10-03T00:00:00Z")],
        ).unwrap();
    }

    const PEM: &str = "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-key-body\n-----END OPENSSH PRIVATE KEY-----";

    pub(crate) fn key_row(db: &db::LocalDb, crypto: &CryptoState, id: &str, vault: &str) {
        let data = crypto::encrypt_secret(&serde_json::json!({"privateKey": PEM}).to_string(), "keys", &crypto.session.lock().unwrap()).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO keys (id, vault_id, name, data, created_at, updated_at) VALUES (?1, ?2, ?1, ?3, '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z')",
            rusqlite::params![id, vault, data],
        ).unwrap();
    }

    #[test]
    fn chain_stops_on_loop_and_depth() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "A", &vault, Some("B"), serde_json::json!({"username": "a"}), false);
        group_with(&db, &crypto, "B", &vault, Some("A"), serde_json::json!({}), false);
        assert_eq!(crate::host_inherit::group_chain(&db, &crypto, &vault, Some("A")).len(), 2);
        for i in 0..20 {
            let parent = (i < 19).then(|| format!("g{}", i + 1));
            group_with(&db, &crypto, &format!("g{i}"), &vault, parent.as_deref(), serde_json::json!({}), false);
        }
        assert_eq!(crate::host_inherit::group_chain(&db, &crypto, &vault, Some("g0")).len(), 16);
        host_in(&db, &crypto, "h", &vault, "inherit", None, Some("A"), serde_json::json!({"address": "a"}));
        host_in(&db, &crypto, "h2", &vault, "inherit", None, Some("g0"), serde_json::json!({"address": "a"}));
        assert_eq!(resolve_saved_route(&db, &crypto, "h").unwrap().target.username, "a");
        // Credentials stop at the limit; a route can't, since g16 may set a chain.
        assert!(resolve_saved_route(&db, &crypto, "h2").err().unwrap().contains("g16"));
    }

    #[test]
    fn chain_stops_at_deleted_or_other_vault_group() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "root", &vault, None, serde_json::json!({"keepaliveSecs": 60}), false);
        group_with(&db, &crypto, "gone", &vault, Some("root"), serde_json::json!({"username": "x"}), true);
        group_with(&db, &crypto, "child", &vault, Some("gone"), serde_json::json!({"username": "c"}), false);
        group_with(&db, &crypto, "foreign", "other-vault", None, serde_json::json!({"username": "f"}), false);
        group_with(&db, &crypto, "mixed", &vault, Some("foreign"), serde_json::json!({}), false);
        let names = |g| crate::host_inherit::group_chain(&db, &crypto, &vault, Some(g)).into_iter().map(|l| l.id).collect::<Vec<_>>();
        assert_eq!(names("child"), vec!["child"]);
        assert_eq!(names("mixed"), vec!["mixed"]);
        assert!(names("foreign").is_empty());
        host_in(&db, &crypto, "h", &vault, "inherit", None, Some("child"), serde_json::json!({"address": "a"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.username.as_str(), c.keepalive_secs), ("c", None));
    }

    #[test]
    fn group_key_from_other_vault_is_ignored() {
        let (db, crypto, vault) = fixture();
        key_row(&db, &crypto, "k-other", "other-vault");
        key_row(&db, &crypto, "k-mine", &vault);
        group_with(&db, &crypto, "g", &vault, None, serde_json::json!({"authType": "key", "keyId": "k-other"}), false);
        group_with(&db, &crypto, "ok", &vault, None, serde_json::json!({"authType": "key", "keyId": "k-mine"}), false);
        host_in(&db, &crypto, "h", &vault, "inherit", None, Some("g"), serde_json::json!({"address": "a"}));
        host_in(&db, &crypto, "h2", &vault, "inherit", None, Some("ok"), serde_json::json!({"address": "a"}));
        assert_eq!(crate::ssh::load_host_config(&db, &crypto, "h").unwrap().private_key, None);
        assert_eq!(crate::ssh::load_host_config(&db, &crypto, "h2").unwrap().private_key.as_deref(), Some(PEM));
        // The host's own missing key still errors.
        host_in(&db, &crypto, "own", &vault, "key", Some("nope"), Some("ok"), serde_json::json!({"address": "a"}));
        assert_eq!(crate::ssh::load_host_config(&db, &crypto, "own").err().as_deref(), Some("key not found"));
    }

    #[test]
    fn inherited_password_reaches_config() {
        let (db, crypto, vault) = fixture();
        snippet(&db, &crypto, "s1", &vault, "htop", false);
        group_with(&db, &crypto, "root", &vault, None, serde_json::json!({"authType": "password", "password": "grp-pass",
            "forwardAgent": true, "startup": {"snippetId": "s1"}, "env": [{"name": "A", "value": "1"}]}), false);
        group_with(&db, &crypto, "team", &vault, Some("root"), serde_json::json!({"username": "deploy", "keepaliveSecs": 45}), false);
        host_in(&db, &crypto, "h", &vault, "inherit", None, Some("team"), serde_json::json!({"address": "a", "password": "own"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.username.as_str(), c.password.as_deref(), c.keepalive_secs), ("deploy", Some("grp-pass"), Some(45)));
        assert!(c.forward_agent);
        assert_eq!(c.env, vec![("A".to_string(), "1".to_string())]);
        assert_eq!(c.startup, Some(StartupAction::Command("htop".into())));
        host_in(&db, &crypto, "off", &vault, "password", None, Some("team"), serde_json::json!({"address": "a", "forwardAgent": false, "startup": {"none": true}}));
        let c = crate::ssh::load_host_config(&db, &crypto, "off").unwrap();
        assert_eq!((c.password, c.forward_agent, c.startup), (None, false, None));
    }

    #[test]
    fn defaults_never_include_secrets() {
        let (db, crypto, vault) = fixture();
        key_row(&db, &crypto, "deploy-key", &vault);
        group_with(&db, &crypto, "root", &vault, None, serde_json::json!({"authType": "both", "password": "grp-pass", "keyId": "deploy-key",
            "startup": {"command": "uptime"}, "env": [{"name": "A", "value": "1"}]}), false);
        group_with(&db, &crypto, "team", &vault, Some("root"), serde_json::json!({"username": "deploy"}), false);
        let out = crate::host_inherit::defaults(&db, &crypto, Some("team"), &vault);
        let text = out.to_string();
        assert!(!text.contains("grp-pass") && !text.contains("secret-key-body"), "{text}");
        assert_eq!(out["hasPassword"], true);
        assert_eq!(out["keyName"], "deploy-key");
        assert_eq!((out["username"].as_str(), out["usernameFrom"].as_str()), (Some("deploy"), Some("team")));
        assert_eq!((out["authType"].as_str(), out["authFrom"].as_str()), (Some("both"), Some("root")));
        assert_eq!((out["startupKind"].as_str(), out["startupFrom"].as_str()), (Some("command"), Some("root")));
        assert_eq!(out["env"], serde_json::json!([{"name": "A", "value": "1", "from": "root"}]));
        assert!(out.get("forwardAgent").is_none() && out.get("keepaliveSecs").is_none());
        let empty = crate::host_inherit::defaults(&db, &crypto, None, &vault);
        assert_eq!(empty, serde_json::json!({"hasPassword": false, "startupKind": null, "env": []}));
    }

    #[test]
    fn defaults_include_port() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "root", &vault, None, serde_json::json!({"port": 2222}), false);
        group_with(&db, &crypto, "team", &vault, Some("root"), serde_json::json!({}), false);
        let out = crate::host_inherit::defaults(&db, &crypto, Some("team"), &vault);
        assert_eq!((out["port"].as_u64(), out["portFrom"].as_str()), (Some(2222), Some("root")));
        assert!(crate::host_inherit::defaults(&db, &crypto, None, &vault).get("port").is_none());
        host_in(&db, &crypto, "h", &vault, "none", None, Some("team"), serde_json::json!({"address": "a", "port": null}));
        assert_eq!(crate::ssh::load_host_config(&db, &crypto, "h").unwrap().port, 2222);
    }

    #[test]
    fn username_override_used_when_unresolved() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "g", &vault, None, serde_json::json!({"username": ""}), false);
        host_in(&db, &crypto, "h", &vault, "none", None, Some("g"), serde_json::json!({"address": "a", "username": ""}));
        let route = resolve_saved_route_as(&db, &crypto, "h", Some("typed")).unwrap();
        assert_eq!(route.target.username, "typed");
        assert_eq!(crate::ssh::load_host_config(&db, &crypto, "h").err().as_deref(), Some("No username set for this host"));
        assert_eq!(
            crate::ssh::load_host_config_as(&db, &crypto, "h", Some("  ")).err().as_deref(),
            Some("No username set for this host")
        );
    }

    #[test]
    fn missing_username_errors_unless_legacy_host() {
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "new", &vault, "none", None, None, serde_json::json!({"address": "a", "username": ""}));
        host_in(&db, &crypto, "old", &vault, "none", None, None, serde_json::json!({"address": "a"}));
        // sftp_connect_saved and connect_saved both go through resolve_saved_route_as.
        assert_eq!(resolve_saved_route(&db, &crypto, "new").err().as_deref(), Some("No username set for this host"));
        assert_eq!(resolve_saved_route_as(&db, &crypto, "new", Some("typed")).unwrap().target.username, "typed");
        assert_eq!(resolve_saved_route(&db, &crypto, "old").unwrap().target.username, "root");
    }

    #[test]
    fn bastion_without_username_is_named_in_the_error() {
        let (db, crypto, vault) = fixture();
        host_in(&db, &crypto, "jump", &vault, "none", None, None, serde_json::json!({"address": "j", "username": ""}));
        host_in(&db, &crypto, "t", &vault, "none", None, None, serde_json::json!({"address": "a", "username": "me", "jumpHostId": "jump"}));
        let err = resolve_saved_route(&db, &crypto, "t").err().unwrap();
        assert!(err.starts_with("Jump 1 of 1 (jump): No username set for this host"), "{err}");
    }

    #[test]
    fn username_override_ignored_when_resolved() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "g", &vault, None, serde_json::json!({"username": "grp"}), false);
        host_in(&db, &crypto, "own", &vault, "none", None, Some("g"), serde_json::json!({"address": "a", "username": "me"}));
        host_in(&db, &crypto, "inh", &vault, "none", None, Some("g"), serde_json::json!({"address": "a"}));
        assert_eq!(crate::ssh::load_host_config_as(&db, &crypto, "own", Some("typed")).unwrap().username, "me");
        assert_eq!(crate::ssh::load_host_config_as(&db, &crypto, "inh", Some("typed")).unwrap().username, "grp");
    }

    fn identity_with(db: &db::LocalDb, crypto: &CryptoState, id: &str, vault: &str, payload: serde_json::Value, deleted: bool) {
        let data = crypto::encrypt_secret(&payload.to_string(), "identities", &crypto.session.lock().unwrap()).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO identities (id, vault_id, name, data, created_at, updated_at, deleted_at) VALUES (?1, ?2, ?1, ?3, '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z', ?4)",
            rusqlite::params![id, vault, data, deleted.then_some("2026-10-03T00:00:00Z")],
        ).unwrap();
    }

    fn deploy() -> serde_json::Value {
        serde_json::json!({"username": "deploy", "password": "pw", "keyId": "k1", "totpSecret": "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"})
    }

    #[test]
    fn host_on_identity_uses_its_login() {
        let (db, crypto, vault) = fixture();
        key_row(&db, &crypto, "k1", &vault);
        identity_with(&db, &crypto, "i1", &vault, deploy(), false);
        host_in(&db, &crypto, "h", &vault, "identity", None, None, serde_json::json!({"address": "a", "username": "own", "password": "own", "identityId": "i1"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.username.as_str(), c.password.as_deref(), c.private_key.as_deref()), ("deploy", Some("pw"), Some(PEM)));
        assert_eq!(c.totp.map(|t| crate::totp::code(&t, 59)).as_deref(), Some("287082"));
    }

    #[test]
    fn identity_username_wins_over_host_and_group() {
        let (db, crypto, vault) = fixture();
        identity_with(&db, &crypto, "i1", &vault, deploy(), false);
        group_with(&db, &crypto, "g", &vault, None, serde_json::json!({"username": "grp", "authType": "identity", "identityId": "i1"}), false);
        host_in(&db, &crypto, "h", &vault, "inherit", None, Some("g"), serde_json::json!({"address": "a", "username": "own"}));
        assert_eq!(crate::ssh::load_host_config_as(&db, &crypto, "h", Some("typed")).unwrap().username, "deploy");
    }

    #[test]
    fn group_identity_inherited_as_unit() {
        let (db, crypto, vault) = fixture();
        key_row(&db, &crypto, "k1", &vault);
        identity_with(&db, &crypto, "i1", &vault, deploy(), false);
        group_with(&db, &crypto, "child", &vault, Some("parent"), serde_json::json!({"authType": "identity", "identityId": "i1"}), false);
        group_with(&db, &crypto, "parent", &vault, None, serde_json::json!({"authType": "password", "password": "parent-pw"}), false);
        host_in(&db, &crypto, "h", &vault, "inherit", None, Some("child"), serde_json::json!({"address": "a", "password": "own"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.username.as_str(), c.password.as_deref(), c.private_key.as_deref()), ("deploy", Some("pw"), Some(PEM)));
        assert!(c.totp.is_some());
    }

    #[test]
    fn identity_from_other_vault_is_ignored() {
        let (db, crypto, vault) = fixture();
        identity_with(&db, &crypto, "foreign", "other-vault", deploy(), false);
        host_in(&db, &crypto, "h", &vault, "identity", None, None, serde_json::json!({"address": "a", "username": "own", "identityId": "foreign"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.username.as_str(), c.password.as_deref(), c.totp.is_some()), ("own", None, false));
        group_with(&db, &crypto, "child", &vault, Some("parent"), serde_json::json!({"authType": "identity", "identityId": "foreign"}), false);
        group_with(&db, &crypto, "parent", &vault, None, serde_json::json!({"authType": "password", "password": "parent-pw"}), false);
        host_in(&db, &crypto, "h2", &vault, "inherit", None, Some("child"), serde_json::json!({"address": "a", "username": "own"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h2").unwrap();
        assert_eq!((c.username.as_str(), c.password.as_deref(), c.totp.is_some()), ("own", Some("parent-pw"), false));
    }

    #[test]
    fn deleted_identity_falls_back() {
        let (db, crypto, vault) = fixture();
        identity_with(&db, &crypto, "gone", &vault, deploy(), true);
        host_in(&db, &crypto, "h", &vault, "identity", None, None, serde_json::json!({"address": "a", "username": "own", "password": "own", "identityId": "gone"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.username.as_str(), c.password.as_deref(), c.private_key, c.totp.is_some()), ("own", None, None, false));
        group_with(&db, &crypto, "child", &vault, Some("parent"), serde_json::json!({"authType": "identity", "identityId": "gone"}), false);
        group_with(&db, &crypto, "parent", &vault, None, serde_json::json!({"authType": "password", "password": "parent-pw"}), false);
        host_in(&db, &crypto, "h2", &vault, "inherit", None, Some("child"), serde_json::json!({"address": "a", "username": "own"}));
        assert_eq!(crate::ssh::load_host_config(&db, &crypto, "h2").unwrap().password.as_deref(), Some("parent-pw"));
    }

    #[test]
    fn identity_key_unusable_drops_key_only() {
        let (db, crypto, vault) = fixture();
        key_row(&db, &crypto, "k-other", "other-vault");
        identity_with(&db, &crypto, "i1", &vault, serde_json::json!({"username": "deploy", "password": "pw", "keyId": "k-other", "totpSecret": "not base32!"}), false);
        host_in(&db, &crypto, "h", &vault, "identity", None, None, serde_json::json!({"address": "a", "identityId": "i1"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.username.as_str(), c.password.as_deref(), c.private_key, c.totp.is_some()), ("deploy", Some("pw"), None, false));
    }

    #[test]
    fn non_identity_hosts_unchanged() {
        let (db, crypto, vault) = fixture();
        identity_with(&db, &crypto, "i1", &vault, deploy(), false);
        host_in(&db, &crypto, "h", &vault, "password", None, None, serde_json::json!({"address": "a", "username": "own", "password": "own", "identityId": "i1"}));
        let c = crate::ssh::load_host_config(&db, &crypto, "h").unwrap();
        assert_eq!((c.username.as_str(), c.password.as_deref(), c.totp.is_some()), ("own", Some("own"), false));
    }

    #[test]
    fn identity_usage_counts_hosts_and_groups() {
        let (db, crypto, vault) = fixture();
        let on = |id: &str| serde_json::json!({"address": "a", "identityId": id});
        host_in(&db, &crypto, "h1", &vault, "identity", None, None, on("i1"));
        host_in(&db, &crypto, "h2", &vault, "identity", None, None, on("i2"));
        host_in(&db, &crypto, "h3", &vault, "inherit", None, None, on("i1"));
        host_in(&db, &crypto, "h4", &vault, "identity", None, None, on("i1"));
        host_in(&db, &crypto, "h5", "other-vault", "identity", None, None, on("i1"));
        db.conn.lock().unwrap().execute("UPDATE hosts SET deleted_at = '2026-10-03T00:00:00Z' WHERE id = 'h4'", []).unwrap();
        group_with(&db, &crypto, "g1", &vault, None, serde_json::json!({"authType": "identity", "identityId": "i1"}), false);
        group_with(&db, &crypto, "g2", &vault, None, serde_json::json!({"authType": "password", "identityId": "i1"}), false);
        group_with(&db, &crypto, "g3", &vault, None, serde_json::json!({"authType": "identity", "identityId": "i1"}), true);
        assert_eq!(crate::host_inherit::usage(&db, &crypto, "i1", &vault), (1, 1));
    }

    #[test]
    fn defaults_include_identity_name_not_secrets() {
        let (db, crypto, vault) = fixture();
        identity_with(&db, &crypto, "i1", &vault, deploy(), false);
        group_with(&db, &crypto, "g", &vault, None, serde_json::json!({"authType": "identity", "identityId": "i1"}), false);
        let out = crate::host_inherit::defaults(&db, &crypto, Some("g"), &vault);
        assert_eq!(out["identityName"], "i1");
        assert_eq!(out["identityFrom"], "g");
        assert_eq!(out["identityUsername"], "deploy");
        assert_eq!((out["authType"].as_str(), out["authFrom"].as_str()), (Some("identity"), Some("g")));
        let text = out.to_string();
        assert!(!text.contains("\"pw\"") && !text.contains("GEZDGNBV"), "{text}");
    }

    #[test]
    fn defaults_report_the_group_username_apart_from_the_identity() {
        let (db, crypto, vault) = fixture();
        identity_with(&db, &crypto, "i1", &vault, deploy(), false);
        group_with(&db, &crypto, "g", &vault, None, serde_json::json!({"authType": "identity", "identityId": "i1"}), false);
        let out = crate::host_inherit::defaults(&db, &crypto, Some("g"), &vault);
        assert_eq!(out["username"], "deploy");
        assert!(out.get("groupUsername").is_none(), "{out}");
        group_with(&db, &crypto, "g2", &vault, None, serde_json::json!({"username": "grp", "authType": "identity", "identityId": "i1"}), false);
        let out = crate::host_inherit::defaults(&db, &crypto, Some("g2"), &vault);
        assert_eq!(out["groupUsername"], "grp");
    }

    /// An in-test SSH server (auth none) that forwards `direct-tcpip` to 127.0.0.1.
    async fn jump_server() -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut config = russh::server::Config::default();
        config.keys.push(
            russh::keys::ssh_key::PrivateKey::random(&mut rand10::rng(), russh::keys::ssh_key::Algorithm::Ed25519).unwrap(),
        );
        let config = Arc::new(config);
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else { return };
                let config = config.clone();
                tokio::spawn(async move {
                    if let Ok(session) = russh::server::run_stream(config, socket, TestBastion).await {
                        let _ = session.await;
                    }
                });
            }
        });
        port
    }

    fn hop(port: u16, hop: RouteHop, name: &str) -> Hop {
        Hop { host: "127.0.0.1".into(), port, hop, prefix: Some(name.into()) }
    }

    async fn test_connect(port: u16) -> Result<russh::client::Handle<TestClient>, String> {
        let mut handle = russh::client::connect(Arc::new(russh::client::Config::default()), ("127.0.0.1", port), TestClient)
            .await
            .map_err(|e| e.to_string())?;
        handle.authenticate_none("u").await.map_err(|e| e.to_string())?;
        Ok(handle)
    }

    async fn test_over(stream: russh::ChannelStream<russh::client::Msg>) -> Result<russh::client::Handle<TestClient>, String> {
        let mut handle = russh::client::connect_stream(Arc::new(russh::client::Config::default()), stream, TestClient)
            .await
            .map_err(|e| e.to_string())?;
        handle.authenticate_none("u").await.map_err(|e| e.to_string())?;
        Ok(handle)
    }

    #[tokio::test]
    async fn connects_through_two_jump_hosts() {
        let echo = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_port = echo.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut socket, _) = echo.accept().await.unwrap();
            let mut buffer = [0u8; 4];
            socket.read_exact(&mut buffer).await.unwrap();
            socket.write_all(&buffer).await.unwrap();
        });
        let (j1, j2, target) = (jump_server().await, jump_server().await, jump_server().await);
        let hops = [
            hop(j1, RouteHop::Jump { index: 1, count: 2 }, "Jump 1 of 2 (j1)"),
            hop(j2, RouteHop::Jump { index: 2, count: 2 }, "Jump 2 of 2 (j2)"),
            hop(target, RouteHop::Target, "destination"),
        ];
        let handles = connect_hops(&hops, |_| test_connect(j1), |_, stream| test_over(stream), std::time::Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(handles.len(), 3);
        // The target itself reaches the echo server: bytes cross all three SSH sessions.
        let mut stream = open_target_channel(&handles[2], "127.0.0.1", echo_port).await.unwrap();
        stream.write_all(b"ping").await.unwrap();
        let mut back = [0u8; 4];
        stream.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"ping");
    }

    #[tokio::test]
    async fn a_failing_middle_hop_is_named() {
        let j1 = jump_server().await;
        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead = closed.local_addr().unwrap().port();
        drop(closed);
        let hops = [
            hop(j1, RouteHop::Jump { index: 1, count: 2 }, "Jump 1 of 2 (j1)"),
            hop(dead, RouteHop::Jump { index: 2, count: 2 }, "Jump 2 of 2 (j2)"),
            hop(j1, RouteHop::Target, "destination"),
        ];
        let err = connect_hops(&hops, |_| test_connect(j1), |_, stream| test_over(stream), std::time::Duration::from_secs(5))
            .await
            .err()
            .unwrap();
        assert_eq!(err.hop, RouteHop::Jump { index: 2, count: 2 });
        // The hop that couldn't forward is named too.
        assert!(err.message.starts_with("Jump 2 of 2 (j2): Jump 1 of 2 (j1) couldn't open a connection to it: "), "{}", err.message);
    }

    #[tokio::test]
    async fn the_route_keeps_every_hop_open() {
        let (j1, j2, target) = (jump_server().await, jump_server().await, jump_server().await);
        let hops = [
            hop(j1, RouteHop::Jump { index: 1, count: 2 }, "Jump 1 of 2"),
            hop(j2, RouteHop::Jump { index: 2, count: 2 }, "Jump 2 of 2"),
            hop(target, RouteHop::Target, "destination"),
        ];
        let handles = connect_hops(&hops, |_| test_connect(j1), |_, stream| test_over(stream), std::time::Duration::from_secs(5))
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(handles.iter().all(|h| !h.is_closed()));
    }

    #[test]
    fn hop_labels() {
        assert_eq!(RouteHop::Jump { index: 2, count: 3 }.label().as_deref(), Some("Jump 2 of 3"));
        assert_eq!(RouteHop::Target.label(), None);
        assert_eq!(serde_json::to_value(RouteHop::Jump { index: 1, count: 1 }).unwrap(), "jump");
        assert_eq!(serde_json::to_value(RouteHop::Target).unwrap(), "target");
    }

    #[test]
    fn defaults_report_the_group_chain() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "Prod", &vault, None, serde_json::json!({"jumpChain": ["a", "b"]}), false);
        group_with(&db, &crypto, "Web", &vault, Some("Prod"), serde_json::json!({}), false);
        group_with(&db, &crypto, "Direct", &vault, Some("Prod"), serde_json::json!({"jumpChain": []}), false);
        let web = crate::host_inherit::defaults(&db, &crypto, Some("Web"), &vault);
        assert_eq!(web["jumpChain"], serde_json::json!(["a", "b"]));
        assert_eq!(web["jumpChainFrom"], "Prod");
        let direct = crate::host_inherit::defaults(&db, &crypto, Some("Direct"), &vault);
        assert_eq!(direct["jumpChain"], serde_json::json!([]));
        assert_eq!(direct["jumpChainFrom"], "Direct");
        let none = crate::host_inherit::defaults(&db, &crypto, None, &vault);
        assert!(none.get("jumpChain").is_none());
    }

    pub(crate) fn proxy_row(db: &db::LocalDb, crypto: &CryptoState, id: &str, vault: &str, name: &str, payload: serde_json::Value, deleted: bool) {
        let data = crypto::encrypt_secret(&payload.to_string(), "proxies", &crypto.session.lock().unwrap()).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO proxies (id, vault_id, name, data, created_at, updated_at, deleted_at) VALUES (?1, ?2, ?3, ?4, '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z', ?5)",
            rusqlite::params![id, vault, name, data, deleted.then_some("2026-10-03T00:00:00Z")],
        ).unwrap();
    }

    fn socks(port: u16) -> serde_json::Value {
        serde_json::json!({"kind": "socks5", "host": "127.0.0.1", "port": port})
    }

    fn proxy_name(db: &db::LocalDb, crypto: &CryptoState, host: &str) -> Option<String> {
        effective_proxy(db, crypto, host).unwrap().map(|p| p.name)
    }

    #[test]
    fn own_proxy_and_group_proxy_resolve() {
        let (db, crypto, vault) = fixture();
        proxy_row(&db, &crypto, "p1", &vault, "corp", socks(1080), false);
        proxy_row(&db, &crypto, "p2", &vault, "group-proxy", socks(1081), false);
        group_with(&db, &crypto, "g1", &vault, None, serde_json::json!({"proxy": {"id": "p2"}}), false);
        host_in(&db, &crypto, "a", &vault, "none", None, Some("g1"), with("a", serde_json::json!({"proxy": {"id": "p1"}})));
        host_in(&db, &crypto, "b", &vault, "none", None, Some("g1"), plain("b"));
        host_in(&db, &crypto, "c", &vault, "none", None, None, plain("c"));
        assert_eq!(proxy_name(&db, &crypto, "a").as_deref(), Some("corp"));
        assert_eq!(proxy_name(&db, &crypto, "b").as_deref(), Some("group-proxy"));
        assert_eq!(proxy_name(&db, &crypto, "c"), None);
        let a = effective_proxy(&db, &crypto, "a").unwrap().unwrap();
        assert_eq!(a.dial, crate::proxy::ProxyDial::Socks5 { host: "127.0.0.1".into(), port: 1080, username: String::new(), password: String::new() });
    }

    #[test]
    fn none_overrides_an_inherited_proxy() {
        let (db, crypto, vault) = fixture();
        proxy_row(&db, &crypto, "p2", &vault, "group-proxy", socks(1081), false);
        group_with(&db, &crypto, "g1", &vault, None, serde_json::json!({"proxy": {"id": "p2"}}), false);
        host_in(&db, &crypto, "a", &vault, "none", None, Some("g1"), with("a", serde_json::json!({"proxy": {"none": true}})));
        assert_eq!(proxy_name(&db, &crypto, "a"), None);
    }

    #[test]
    fn a_deleted_proxy_fails_the_route() {
        let (db, crypto, vault) = fixture();
        let other = uuid::Uuid::new_v4().to_string();
        proxy_row(&db, &crypto, "pd", &vault, "corp", socks(1080), true);
        proxy_row(&db, &crypto, "px", &other, "far", socks(1080), false);
        host_in(&db, &crypto, "a", &vault, "none", None, None, with("a", serde_json::json!({"proxy": {"id": "pd"}})));
        host_in(&db, &crypto, "b", &vault, "none", None, None, with("b", serde_json::json!({"proxy": {"id": "nope"}})));
        host_in(&db, &crypto, "c", &vault, "none", None, None, with("c", serde_json::json!({"proxy": {"id": "px"}})));
        assert_eq!(effective_proxy(&db, &crypto, "a").unwrap_err(), "Proxy \"corp\" is unavailable");
        assert_eq!(effective_proxy(&db, &crypto, "b").unwrap_err(), "Proxy \"nope\" is unavailable");
        assert_eq!(effective_proxy(&db, &crypto, "c").unwrap_err(), "Proxy \"far\" is unavailable");
        // Never a direct connection instead.
        assert!(resolve_saved_route(&db, &crypto, "a").is_err());
    }

    #[test]
    fn a_broken_group_walk_fails_proxy_resolution() {
        let (db, crypto, vault) = fixture();
        group_with(&db, &crypto, "gone", &vault, None, serde_json::json!({}), true);
        group_with(&db, &crypto, "child", &vault, Some("gone"), serde_json::json!({}), false);
        host_in(&db, &crypto, "a", &vault, "none", None, Some("child"), plain("a"));
        assert!(effective_proxy(&db, &crypto, "a").unwrap_err().contains("gone"));
    }

    #[test]
    fn the_first_hops_proxy_carries_the_route() {
        let (db, crypto, vault) = fixture();
        proxy_row(&db, &crypto, "pa", &vault, "dest-proxy", socks(1080), false);
        proxy_row(&db, &crypto, "pb", &vault, "jump-proxy", socks(1081), false);
        host_in(&db, &crypto, "j", &vault, "none", None, None, with("j", serde_json::json!({"proxy": {"id": "pb"}})));
        host_in(&db, &crypto, "t", &vault, "none", None, None, with("t", serde_json::json!({"proxy": {"id": "pa"}, "jumpChain": ["j"]})));
        host_in(&db, &crypto, "u", &vault, "none", None, None, with("u", serde_json::json!({"proxy": {"id": "pa"}})));
        let routed = resolve_saved_route(&db, &crypto, "t").unwrap();
        assert_eq!(routed.jumps[0].config.proxy.as_ref().map(|p| p.id.as_str()), Some("pb"));
        assert!(routed.target.proxy.is_none());
        assert_eq!(first_hop_proxy(&routed).map(|p| p.id.as_str()), Some("pb"));
        let direct = resolve_saved_route(&db, &crypto, "u").unwrap();
        assert_eq!(direct.target.proxy.as_ref().map(|p| p.id.as_str()), Some("pa"));
        let info = first_hop_proxy_info(&db, &crypto, "t").unwrap().unwrap();
        assert_eq!((info.id.as_str(), info.name.as_str(), info.kind.as_str(), info.command), ("pb", "jump-proxy", "socks5", None));
    }

    #[tokio::test]
    async fn a_changed_command_is_not_approved() {
        let (db, crypto, vault) = fixture();
        crate::proxy::approve_for_test("p-changed", "old");
        proxy_row(&db, &crypto, "p-changed", &vault, "corp-cmd", serde_json::json!({"kind": "command", "command": "new"}), false);
        host_in(&db, &crypto, "h", &vault, "none", None, None, with("h", serde_json::json!({"proxy": {"id": "p-changed"}})));
        let p = effective_proxy(&db, &crypto, "h").unwrap().unwrap();
        let info = first_hop_proxy_info(&db, &crypto, "h").unwrap().unwrap();
        assert_eq!((info.kind.as_str(), info.command.as_deref()), ("command", Some("new")));
        let err = crate::proxy::open_stream(&p, "h.internal", 22, "user", std::time::Duration::from_secs(5)).await.err().unwrap();
        assert_eq!(err, "Proxy \"corp-cmd\": command not approved on this device");
    }

    #[tokio::test]
    async fn connects_over_a_socks_proxy() {
        let jump = jump_server().await;
        let seen = Arc::new(std::sync::Mutex::new(String::new()));
        let port = crate::proxy::tests::socks_server(None, 0, jump, seen.clone()).await;
        let p = crate::proxy::ResolvedProxy {
            id: "s".into(),
            name: "corp".into(),
            dial: crate::proxy::ProxyDial::Socks5 { host: "127.0.0.1".into(), port, username: String::new(), password: String::new() },
        };
        let stream = crate::proxy::open_stream(&p, "jump.internal", 22, "u", std::time::Duration::from_secs(5)).await.unwrap();
        let mut handle = russh::client::connect_stream(Arc::new(russh::client::Config::default()), stream, TestClient).await.unwrap();
        assert!(handle.authenticate_none("u").await.unwrap().success());
        assert_eq!(*seen.lock().unwrap(), "jump.internal:22");
    }

    #[test]
    fn defaults_report_the_group_proxy() {
        let (db, crypto, vault) = fixture();
        proxy_row(&db, &crypto, "p1", &vault, "corp", socks(1080), false);
        group_with(&db, &crypto, "Prod", &vault, None, serde_json::json!({"proxy": {"id": "p1"}}), false);
        group_with(&db, &crypto, "Web", &vault, Some("Prod"), serde_json::json!({}), false);
        group_with(&db, &crypto, "Direct", &vault, Some("Prod"), serde_json::json!({"proxy": {"none": true}}), false);
        let web = crate::host_inherit::defaults(&db, &crypto, Some("Web"), &vault);
        assert_eq!((web["proxyId"].as_str(), web["proxyName"].as_str(), web["proxyFrom"].as_str()), (Some("p1"), Some("corp"), Some("Prod")));
        let direct = crate::host_inherit::defaults(&db, &crypto, Some("Direct"), &vault);
        assert_eq!((direct["proxyId"].is_null(), direct["proxyFrom"].as_str()), (true, Some("Direct")));
        assert!(crate::host_inherit::defaults(&db, &crypto, None, &vault).get("proxyFrom").is_none());
    }
}
