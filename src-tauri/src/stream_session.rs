//! Telnet and Serial terminal sessions: plain byte streams keyed by pane id, with output on
//! the same `ssh-output` event the SSH and local terminals use.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{Emitter, Manager};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

use crate::db::{self, LocalDb, Table};
use crate::telnet::{AutoFill, Telnet};
use crate::CryptoState;

/// What the web side asks of a running session.
pub(crate) enum StreamCmd {
    Input(Vec<u8>),
    Resize(u16, u16),
    Break,
    Close,
}

/// What a session reports; sent to the web as `ssh-output` messages.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum StreamEvent {
    Output(String),
    Connected,
    Disconnected(Option<String>),
}

/// Running Telnet and Serial sessions by pane id.
#[derive(Default)]
pub struct StreamSessions {
    sessions: Mutex<HashMap<String, UnboundedSender<StreamCmd>>>,
}

impl StreamSessions {
    fn send(&self, session_id: &str, cmd: StreamCmd) -> Result<(), String> {
        let sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        let tx = sessions.get(session_id).ok_or("session not found")?;
        tx.send(cmd).map_err(|_| "session ended".to_string())
    }

    /// Registers a session, closing any older one in the same pane.
    fn insert(&self, session_id: &str, tx: UnboundedSender<StreamCmd>) -> Result<(), String> {
        let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        if let Some(old) = sessions.insert(session_id.to_string(), tx) {
            let _ = old.send(StreamCmd::Close);
        }
        Ok(())
    }

    /// Takes a pane before connecting, so closing the pane while the connect runs cancels it.
    fn claim(
        &self,
        session_id: &str,
    ) -> Result<(UnboundedSender<StreamCmd>, UnboundedReceiver<StreamCmd>), String> {
        let (tx, rx) = unbounded_channel();
        self.insert(session_id, tx.clone())?;
        Ok((tx, rx))
    }

    /// Whether the pane is still this connect's: not closed or taken by a newer one since.
    fn still_claimed(&self, session_id: &str, tx: &UnboundedSender<StreamCmd>) -> bool {
        self.sessions
            .lock()
            .is_ok_and(|s| s.get(session_id).is_some_and(|t| t.same_channel(tx)))
    }

    fn close(&self, session_id: &str) -> Result<(), String> {
        let tx = self
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .remove(session_id);
        if let Some(tx) = tx {
            let _ = tx.send(StreamCmd::Close);
        }
        Ok(())
    }

    /// Forgets a finished session, unless a newer one already took its pane.
    fn remove_if_same(&self, session_id: &str, tx: &UnboundedSender<StreamCmd>) {
        if let Ok(mut sessions) = self.sessions.lock() {
            if sessions.get(session_id).is_some_and(|s| s.same_channel(tx)) {
                sessions.remove(session_id);
            }
        }
    }
}

/// Sends a session's events to the web as `ssh-output` messages for its pane.
pub(crate) fn emitter(
    app: tauri::AppHandle,
    session_id: String,
) -> impl FnMut(StreamEvent) + Send + 'static {
    move |event| {
        let (kind, data) = match event {
            StreamEvent::Output(text) => ("output", text),
            StreamEvent::Connected => ("connected", String::new()),
            StreamEvent::Disconnected(reason) => ("disconnected", reason.unwrap_or_default()),
        };
        let _ = app.emit(
            "ssh-output",
            serde_json::json!({"sessionId": session_id, "type": kind, "data": data}),
        );
    }
}

/// Where a Telnet host connects and the login it types.
pub(crate) struct TelnetTarget {
    pub address: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
}

fn host_payload(
    db: &LocalDb,
    crypto: &CryptoState,
    host_id: &str,
) -> Result<(db::SyncRow, Value), String> {
    let row = db::get_sync_row(db, Table::Hosts, host_id)?
        .filter(|r| r.deleted_at.is_none())
        .ok_or("host not found")?;
    let payload = crate::host_inherit::decrypt_payload(db, crypto, &row, "hosts")
        .ok_or("Couldn't read this host")?;
    Ok((row, payload))
}

fn text(payload: &Value, field: &str) -> Option<String> {
    payload
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// A Telnet host's own address and login. Group SSH settings (port, username) don't apply.
pub(crate) fn load_telnet_target(
    db: &LocalDb,
    crypto: &CryptoState,
    host_id: &str,
) -> Result<TelnetTarget, String> {
    let (_, payload) = host_payload(db, crypto, host_id)?;
    if crate::host_inherit::protocol(&payload) != "telnet" {
        return Err("Not a Telnet host".into());
    }
    let address = text(&payload, "address").ok_or("This host has no address")?;
    let port = payload
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p > 0)
        .unwrap_or(23);
    // The password is used as typed, spaces included.
    let password = payload
        .get("password")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);
    Ok(TelnetTarget {
        address,
        port,
        username: text(&payload, "username"),
        password,
    })
}

/// Why this Telnet host can't connect: a jump host or proxy it would have to go through.
/// Never a silent direct connection.
pub(crate) fn route_block(
    db: &LocalDb,
    crypto: &CryptoState,
    host_id: &str,
) -> Result<Option<String>, String> {
    // Telnet sends passwords in the clear and can't use a jump host.
    if let Some(row) = crate::db::get_sync_row(db, crate::db::Table::Hosts, host_id)? {
        let rules = crate::team_rules::TeamRules::for_vault(db, &row.vault_id)?;
        if rules.keys_only || rules.require_jump_host {
            return Ok(Some("Team policy: Telnet isn't allowed for this team's hosts.".into()));
        }
    }
    let jumps =
        crate::ssh_route::effective_jump_chain(db, crypto, host_id).map_or(true, |c| !c.is_empty());
    let proxied =
        crate::ssh_route::effective_proxy(db, crypto, host_id).map_or(true, |p| p.is_some());
    if !jumps && !proxied {
        return Ok(None);
    }
    let (row, payload) = host_payload(db, crypto, host_id)?;
    let own = payload
        .get("jumpChain")
        .is_some_and(|c| c.as_array().is_some_and(|c| !c.is_empty()))
        || payload.get("proxy").is_some_and(|p| p.get("id").is_some());
    let from = if own {
        "this host".to_string()
    } else {
        let defaults =
            crate::host_inherit::defaults(db, crypto, row.group_id.as_deref(), &row.vault_id);
        let group = [
            if jumps { "jumpChainFrom" } else { "proxyFrom" },
            "jumpChainFrom",
            "proxyFrom",
        ]
        .iter()
        .find_map(|k| defaults.get(*k).and_then(Value::as_str).map(String::from))
        .unwrap_or_default();
        format!("group \"{group}\"")
    };
    Ok(Some(format!(
        "Telnet can't go through a jump host or proxy (set by {from})"
    )))
}

/// Takes the complete UTF-8 text from `pending`, keeping an unfinished trailing character.
pub(crate) fn take_utf8(pending: &mut Vec<u8>) -> String {
    let keep = match std::str::from_utf8(pending) {
        Err(e) if e.error_len().is_none() => pending.len() - e.valid_up_to(),
        _ => 0,
    };
    let tail = pending.split_off(pending.len() - keep);
    let text = String::from_utf8_lossy(pending).into_owned();
    *pending = tail;
    text
}

/// Runs one Telnet session until the server or the web side ends it.
pub(crate) async fn run_telnet<S>(
    stream: S,
    target: TelnetTarget,
    cols: u16,
    rows: u16,
    mut cmds: UnboundedReceiver<StreamCmd>,
    mut out: impl FnMut(StreamEvent) + Send,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    let (mut reader, mut writer) = tokio::io::split(stream);
    let mut telnet = Telnet::new(cols, rows);
    let mut fill = AutoFill::new(target.username, target.password, Instant::now());
    let mut connected = false;
    let mut pending = Vec::new();
    let mut buf = [0u8; 4096];
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    // Bytes not yet sent; written inside the select so a peer that stops reading can't
    // keep Close (or the server's output) from being handled.
    let mut outbox = telnet.start();
    loop {
        // Only once login auto-fill is over, so "Run on hosts" never types into a prompt.
        if !connected && fill.finished(Instant::now()) {
            connected = true;
            out(StreamEvent::Connected);
        }
        let write = tokio::select! {
            // Commands first: a queued Close must win over a ready read, which could
            // otherwise still auto-fill the login on a closed pane's connection.
            biased;
            cmd = cmds.recv() => match cmd {
                None | Some(StreamCmd::Close) => return,
                Some(StreamCmd::Input(data)) => {
                    fill.user_typed();
                    telnet.encode_input(&data)
                }
                Some(StreamCmd::Resize(cols, rows)) => telnet.resize(cols, rows),
                // Telnet "Break" (IAC BRK).
                Some(StreamCmd::Break) => vec![255, 243],
            },
            wrote = writer.write(&outbox), if !outbox.is_empty() => match wrote {
                Ok(0) | Err(_) => {
                    out(StreamEvent::Disconnected(None));
                    return;
                }
                Ok(n) => {
                    outbox.drain(..n);
                    Vec::new()
                }
            },
            read = reader.read(&mut buf) => match read {
                Ok(0) => {
                    out(StreamEvent::Disconnected(None));
                    return;
                }
                Err(e) => {
                    out(StreamEvent::Disconnected(Some(format!("Connection lost: {e}"))));
                    return;
                }
                Ok(n) => {
                    let (data, mut reply) = telnet.receive(&buf[..n]);
                    pending.extend(data);
                    let text = take_utf8(&mut pending);
                    if !text.is_empty() {
                        if let Some(answer) = fill.on_output(&text, Instant::now()) {
                            reply.extend(telnet.encode_input(answer.as_bytes()));
                        }
                        out(StreamEvent::Output(text));
                    }
                    reply
                }
            },
            _ = tick.tick() => Vec::new(),
        };
        outbox.extend(write);
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn connect_telnet(
    app: tauri::AppHandle,
    session_id: String,
    host_id: String,
    cols: u16,
    rows: u16,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
    state: tauri::State<'_, StreamSessions>,
) -> Result<(), String> {
    let (tx, rx) = state.claim(&session_id)?;
    let connected = async {
        if let Some(reason) = route_block(&db, &crypto, &host_id)? {
            return Err(reason);
        }
        let target = load_telnet_target(&db, &crypto, &host_id)?;
        let place = format!("{}:{}", target.address, target.port);
        let timeout = crate::ssh_options::connect_timeout(&crate::ssh_options::defaults());
        let stream = tokio::time::timeout(
            timeout,
            tokio::net::TcpStream::connect((target.address.as_str(), target.port)),
        )
        .await
        .map_err(|_| format!("Connecting to {place} timed out"))?
        .map_err(|e| format!("Couldn't connect to {place}: {e}"))?;
        Ok((target, stream))
    }
    .await;
    let (target, stream) = claimed(&state, &session_id, &tx, connected)?;
    let out = claimed_emitter(&app, &session_id, &tx);
    tauri::async_runtime::spawn(async move {
        run_telnet(stream, target, cols, rows, rx, out).await;
        app.state::<StreamSessions>()
            .remove_if_same(&session_id, &tx);
    });
    Ok(())
}

/// A Serial host's settings, with this device's own port choice when given.
pub(crate) fn load_serial(
    db: &LocalDb,
    crypto: &CryptoState,
    host_id: &str,
    path_override: Option<&str>,
) -> Result<crate::serial::SerialSettings, String> {
    let (_, payload) = host_payload(db, crypto, host_id)?;
    if crate::host_inherit::protocol(&payload) != "serial" {
        return Err("Not a Serial host".into());
    }
    crate::serial::serial_settings(&payload, path_override)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn connect_serial(
    app: tauri::AppHandle,
    session_id: String,
    host_id: String,
    path: Option<String>,
    db: tauri::State<'_, LocalDb>,
    crypto: tauri::State<'_, CryptoState>,
    state: tauri::State<'_, StreamSessions>,
) -> Result<(), String> {
    let (tx, rx) = state.claim(&session_id)?;
    let opened = match load_serial(&db, &crypto, &host_id, path.as_deref()) {
        Ok(settings) => {
            tauri::async_runtime::spawn_blocking(move || crate::serial::open(&settings))
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r)
        }
        Err(e) => Err(e),
    };
    let port = claimed(&state, &session_id, &tx, opened)?;
    let out = claimed_emitter(&app, &session_id, &tx);
    std::thread::spawn(move || {
        crate::serial::run_serial(port, rx, out);
        app.state::<StreamSessions>()
            .remove_if_same(&session_id, &tx);
    });
    Ok(())
}

/// Drops a session's events once its pane is closed or taken by a newer session, so a
/// replacement pane never sees the old one's output.
fn while_claimed(
    claim: impl Fn() -> bool + Send,
    mut out: impl FnMut(StreamEvent) + Send,
) -> impl FnMut(StreamEvent) + Send {
    move |event| {
        if claim() {
            out(event)
        }
    }
}

fn claimed_emitter(
    app: &tauri::AppHandle,
    session_id: &str,
    tx: &UnboundedSender<StreamCmd>,
) -> impl FnMut(StreamEvent) + Send + 'static {
    let (owner, id, tx) = (app.clone(), session_id.to_string(), tx.clone());
    while_claimed(
        move || owner.state::<StreamSessions>().still_claimed(&id, &tx),
        emitter(app.clone(), session_id.to_string()),
    )
}

/// A connect's result, unless its pane was closed meanwhile (the stream or port is then dropped).
fn claimed<T>(
    state: &StreamSessions,
    session_id: &str,
    tx: &UnboundedSender<StreamCmd>,
    result: Result<T, String>,
) -> Result<T, String> {
    if result.is_err() {
        state.remove_if_same(session_id, tx);
    } else if !state.still_claimed(session_id, tx) {
        return Err("Closed while connecting".into());
    }
    result
}

#[tauri::command]
pub fn stream_break(
    session_id: String,
    state: tauri::State<'_, StreamSessions>,
) -> Result<(), String> {
    state.send(&session_id, StreamCmd::Break)
}

#[tauri::command]
pub fn stream_input(
    session_id: String,
    data: String,
    state: tauri::State<'_, StreamSessions>,
) -> Result<(), String> {
    state.send(&session_id, StreamCmd::Input(data.into_bytes()))
}

#[tauri::command]
pub fn stream_resize(
    session_id: String,
    cols: u16,
    rows: u16,
    state: tauri::State<'_, StreamSessions>,
) -> Result<(), String> {
    state.send(&session_id, StreamCmd::Resize(cols, rows))
}

#[tauri::command]
pub fn stream_disconnect(
    session_id: String,
    state: tauri::State<'_, StreamSessions>,
) -> Result<(), String> {
    state.close(&session_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh_route::tests::{fixture, group_with, host_in, proxy_row};
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
    use tokio::sync::mpsc::unbounded_channel;

    type Events = Arc<Mutex<Vec<StreamEvent>>>;

    fn target(username: Option<&str>, password: Option<&str>) -> TelnetTarget {
        TelnetTarget {
            address: "test".into(),
            port: 23,
            username: username.map(String::from),
            password: password.map(String::from),
        }
    }

    /// Starts a Telnet session on one end of an in-memory pipe; returns the server end.
    fn start(
        target: TelnetTarget,
    ) -> (
        DuplexStream,
        tokio::sync::mpsc::UnboundedSender<StreamCmd>,
        Events,
    ) {
        let (client, server) = tokio::io::duplex(4096);
        let (tx, rx) = unbounded_channel();
        let events: Events = Arc::default();
        let sink = events.clone();
        tokio::spawn(run_telnet(client, target, 80, 24, rx, move |e| {
            sink.lock().unwrap().push(e)
        }));
        (server, tx, events)
    }

    /// Reads from the server end until `needle` shows up; returns everything read.
    async fn read_until(server: &mut DuplexStream, needle: &[u8]) -> Vec<u8> {
        let mut got = Vec::new();
        let mut buf = [0u8; 1024];
        tokio::time::timeout(Duration::from_secs(5), async {
            while !got.windows(needle.len()).any(|w| w == needle) {
                let n = server.read(&mut buf).await.unwrap();
                assert!(n > 0, "client closed; got {got:?}");
                got.extend_from_slice(&buf[..n]);
            }
        })
        .await
        .unwrap_or_else(|_| panic!("never got {needle:?}; got {got:?}"));
        got
    }

    async fn wait_for(events: &Events, pred: impl Fn(&[StreamEvent]) -> bool) {
        for _ in 0..500 {
            if pred(&events.lock().unwrap()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("events never matched: {:?}", events.lock().unwrap());
    }

    fn output(events: &[StreamEvent]) -> String {
        events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::Output(s) => Some(s.as_str()),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn logs_in_with_saved_username_and_password() {
        let (mut server, _tx, events) = start(target(Some("deploy"), Some("pw")));
        server.write_all(&[255, 251, 1]).await.unwrap();
        server.write_all(b"login: ").await.unwrap();
        read_until(&mut server, b"deploy\r\0").await;
        server.write_all(b"Password: ").await.unwrap();
        read_until(&mut server, b"pw\r\0").await;
        server.write_all(b"$ ").await.unwrap();
        wait_for(&events, |e| e.contains(&StreamEvent::Connected)).await;
        let events = events.lock().unwrap().clone();
        let login = events
            .iter()
            .position(|e| matches!(e, StreamEvent::Output(s) if s.contains("login: ")))
            .unwrap();
        let connected = events
            .iter()
            .position(|e| *e == StreamEvent::Connected)
            .unwrap();
        assert!(login < connected, "{events:?}");
        assert_eq!(
            events
                .iter()
                .filter(|e| **e == StreamEvent::Connected)
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn connected_at_once_without_saved_login() {
        let (_server, _tx, events) = start(target(None, None));
        wait_for(&events, |e| !e.is_empty()).await;
        assert_eq!(events.lock().unwrap()[0], StreamEvent::Connected);
    }

    #[tokio::test]
    async fn typing_stops_auto_fill() {
        let (mut server, tx, events) = start(target(Some("deploy"), None));
        tx.send(StreamCmd::Input(b"x".to_vec())).unwrap();
        read_until(&mut server, b"x").await;
        server.write_all(b"login: ").await.unwrap();
        wait_for(&events, |e| output(e).contains("login: ")).await;
        let mut buf = [0u8; 64];
        let more = tokio::time::timeout(Duration::from_millis(300), server.read(&mut buf)).await;
        if let Ok(Ok(n)) = more {
            assert!(!buf[..n].windows(6).any(|w| w == b"deploy"));
        }
    }

    #[tokio::test]
    async fn resize_sends_window_size() {
        let (mut server, tx, _events) = start(target(None, None));
        server.write_all(&[255, 253, 31]).await.unwrap();
        read_until(&mut server, &[255, 250, 31, 0, 80, 0, 24, 255, 240]).await;
        tx.send(StreamCmd::Resize(100, 40)).unwrap();
        read_until(&mut server, &[255, 250, 31, 0, 100, 0, 40, 255, 240]).await;
    }

    #[tokio::test]
    async fn utf8_split_across_reads_is_kept() {
        let (mut server, _tx, events) = start(target(None, None));
        server.write_all(&[0xC3]).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        server.write_all(&[0xA9]).await.unwrap();
        wait_for(&events, |e| !output(e).is_empty()).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(output(&events.lock().unwrap()), "é");
    }

    #[tokio::test]
    async fn server_close_is_disconnected() {
        let (server, _tx, events) = start(target(None, None));
        drop(server);
        wait_for(&events, |e| {
            e.last() == Some(&StreamEvent::Disconnected(None))
        })
        .await;
    }

    #[test]
    fn load_serial_refuses_non_serial_hosts() {
        let (db, crypto, vault) = fixture();
        host_in(
            &db,
            &crypto,
            "s1",
            &vault,
            "none",
            None,
            None,
            json!({"address": "/dev/ttyUSB0", "protocol": "serial", "serial": {"path": "/dev/ttyUSB0", "baud": 115200}}),
        );
        host_in(
            &db,
            &crypto,
            "t1",
            &vault,
            "none",
            None,
            None,
            json!({"address": "r", "protocol": "telnet"}),
        );
        let s = load_serial(&db, &crypto, "s1", None).unwrap();
        assert_eq!((s.path.as_str(), s.baud), ("/dev/ttyUSB0", 115200));
        assert_eq!(
            load_serial(&db, &crypto, "s1", Some("/dev/ttyACM0"))
                .unwrap()
                .path,
            "/dev/ttyACM0"
        );
        assert_eq!(
            load_serial(&db, &crypto, "t1", None).err().as_deref(),
            Some("Not a Serial host")
        );
    }

    #[test]
    fn load_telnet_target_does_not_inherit_ssh_settings() {
        let (db, crypto, vault) = fixture();
        group_with(
            &db,
            &crypto,
            "Lab",
            &vault,
            None,
            json!({"port": 2222, "username": "g"}),
            false,
        );
        host_in(
            &db,
            &crypto,
            "t1",
            &vault,
            "none",
            None,
            Some("Lab"),
            json!({"protocol": "telnet", "address": "r1.lab"}),
        );
        let t = load_telnet_target(&db, &crypto, "t1").unwrap();
        assert_eq!(
            (t.address.as_str(), t.port, t.username, t.password),
            ("r1.lab", 23, None, None)
        );
    }

    #[test]
    fn group_jump_chain_blocks_telnet() {
        let (db, crypto, vault) = fixture();
        host_in(
            &db,
            &crypto,
            "j1",
            &vault,
            "none",
            None,
            None,
            json!({"address": "bastion", "port": 22}),
        );
        group_with(
            &db,
            &crypto,
            "Lab",
            &vault,
            None,
            json!({"jumpChain": ["j1"]}),
            false,
        );
        host_in(
            &db,
            &crypto,
            "t1",
            &vault,
            "none",
            None,
            Some("Lab"),
            json!({"protocol": "telnet", "address": "r1.lab"}),
        );
        assert_eq!(
            route_block(&db, &crypto, "t1").unwrap().as_deref(),
            Some("Telnet can't go through a jump host or proxy (set by group \"Lab\")")
        );
    }

    #[test]
    fn team_guard_rails_block_telnet() {
        for rule in ["keys_only = 1", "require_jump_host = 1"] {
            let (db, crypto, vault) = fixture();
            crate::ssh_route::tests::team_rules(&db, &crypto, &vault, rule);
            host_in(
                &db,
                &crypto,
                "t1",
                &vault,
                "none",
                None,
                None,
                json!({"protocol": "telnet", "address": "r1.lab"}),
            );
            assert_eq!(
                route_block(&db, &crypto, "t1").unwrap().as_deref(),
                Some("Team policy: Telnet isn't allowed for this team's hosts."),
                "{rule}"
            );
        }
        let (db, crypto, vault) = fixture();
        crate::ssh_route::tests::team_rules(&db, &crypto, &vault, "block_export = 1");
        host_in(
            &db,
            &crypto,
            "t1",
            &vault,
            "none",
            None,
            None,
            json!({"protocol": "telnet", "address": "r1.lab"}),
        );
        assert_eq!(route_block(&db, &crypto, "t1").unwrap(), None);
    }

    #[test]
    fn group_proxy_blocks_telnet() {
        let (db, crypto, vault) = fixture();
        proxy_row(
            &db,
            &crypto,
            "p1",
            &vault,
            "corp",
            json!({"kind": "socks5", "host": "127.0.0.1", "port": 1080}),
            false,
        );
        group_with(
            &db,
            &crypto,
            "Lab",
            &vault,
            None,
            json!({"proxy": {"id": "p1"}}),
            false,
        );
        host_in(
            &db,
            &crypto,
            "t1",
            &vault,
            "none",
            None,
            Some("Lab"),
            json!({"protocol": "telnet", "address": "r1.lab"}),
        );
        assert_eq!(
            route_block(&db, &crypto, "t1").unwrap().as_deref(),
            Some("Telnet can't go through a jump host or proxy (set by group \"Lab\")")
        );
        host_in(
            &db,
            &crypto,
            "t2",
            &vault,
            "none",
            None,
            None,
            json!({"protocol": "telnet", "address": "r2.lab"}),
        );
        assert_eq!(route_block(&db, &crypto, "t2").unwrap(), None);
    }

    #[test]
    fn closing_a_pane_while_it_connects_cancels_the_connect() {
        let s = StreamSessions::default();
        let (tx, mut rx) = s.claim("p").unwrap();
        s.close("p").unwrap();
        assert!(!s.still_claimed("p", &tx));
        assert!(matches!(rx.try_recv(), Ok(StreamCmd::Close)));
        let (tx2, _rx2) = s.claim("p").unwrap();
        assert!(s.still_claimed("p", &tx2));
    }

    #[tokio::test]
    async fn a_stalled_write_doesnt_block_close() {
        // The server end never reads, so a big paste can't all go out.
        let (client, _server) = tokio::io::duplex(64);
        let (tx, rx) = unbounded_channel();
        let task = tokio::spawn(run_telnet(client, target(None, None), 80, 24, rx, |_| {}));
        tx.send(StreamCmd::Input(vec![b'x'; 1 << 20])).unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        tx.send(StreamCmd::Close).unwrap();
        tokio::time::timeout(Duration::from_secs(3), task)
            .await
            .expect("session stuck writing")
            .unwrap();
    }

    #[test]
    fn a_closed_or_taken_pane_gets_no_more_events() {
        let s = Arc::new(StreamSessions::default());
        let (tx, _rx) = s.claim("p").unwrap();
        let got: Events = Arc::default();
        let sink = got.clone();
        let claim = {
            let s = s.clone();
            move || s.still_claimed("p", &tx)
        };
        let mut out = while_claimed(claim, move |e| sink.lock().unwrap().push(e));
        out(StreamEvent::Connected);
        s.close("p").unwrap();
        out(StreamEvent::Output("stale".into()));
        assert_eq!(*got.lock().unwrap(), vec![StreamEvent::Connected]);
    }

    #[tokio::test]
    async fn close_behind_a_backlog_of_input_still_ends_the_session() {
        let (client, _server) = tokio::io::duplex(64);
        let (tx, rx) = unbounded_channel();
        // Queued input is only buffered, so Close behind it is reached at once.
        for _ in 0..1000 {
            tx.send(StreamCmd::Input(vec![b'x'; 1024])).unwrap();
        }
        tx.send(StreamCmd::Close).unwrap();
        let task = tokio::spawn(run_telnet(client, target(None, None), 80, 24, rx, |_| {}));
        tokio::time::timeout(Duration::from_secs(3), task)
            .await
            .expect("Close stuck behind input")
            .unwrap();
    }

    #[tokio::test]
    async fn a_queued_close_wins_over_a_ready_login_prompt() {
        // select! picks randomly among ready branches unless told otherwise; repeat to catch it.
        for _ in 0..50 {
            let (client, mut server) = tokio::io::duplex(4096);
            server.write_all(b"login: ").await.unwrap();
            let (tx, rx) = unbounded_channel();
            tx.send(StreamCmd::Close).unwrap();
            run_telnet(
                client,
                target(Some("admin"), Some("pw")),
                80,
                24,
                rx,
                |_| {},
            )
            .await;
            let mut sent = Vec::new();
            server.read_to_end(&mut sent).await.unwrap();
            assert!(
                !sent.windows(5).any(|w| w == b"admin"),
                "login sent after Close"
            );
        }
    }
}
