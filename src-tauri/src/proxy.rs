//! Opens the first SSH connection through a saved proxy: SOCKS5, HTTP CONNECT or a local command.

use base64::Engine;
use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;

#[derive(Clone, Debug, PartialEq)]
pub enum ProxyDial {
    Socks5 {
        host: String,
        port: u16,
        username: String,
        password: String,
    },
    Http {
        host: String,
        port: u16,
        username: String,
        password: String,
    },
    Command {
        command: String,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedProxy {
    pub id: String,
    pub name: String,
    pub dial: ProxyDial,
}

pub trait ProxyIo: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> ProxyIo for T {}
pub type ProxyStream = Box<dyn ProxyIo>;

/// This device's approved commands, by proxy id. Pushed from the device settings.
static APPROVALS: LazyLock<RwLock<HashMap<String, String>>> = LazyLock::new(Default::default);

pub(crate) fn replace_approvals(map: &mut HashMap<String, String>, new: HashMap<String, String>) {
    *map = new;
}

#[tauri::command]
pub fn set_proxy_command_approvals(approvals: HashMap<String, String>) {
    if let Ok(mut map) = APPROVALS.write() {
        replace_approvals(&mut map, approvals);
    }
}

/// True only when this device approved exactly this command for this proxy.
pub(crate) fn command_approved(id: &str, command: &str) -> bool {
    APPROVALS
        .read()
        .map(|m| m.get(id).is_some_and(|c| c == command))
        .unwrap_or(false)
}

#[cfg(test)]
pub(crate) fn approve_for_test(id: &str, command: &str) {
    APPROVALS.write().unwrap().insert(id.into(), command.into());
}

/// A host name or username that is safe to put in a shell line unquoted (OpenSSH's rule for
/// `%h`/`%r`, CVE-2023-51385): no leading `-`, only letters, digits and `._:@-`. No brackets:
/// unquoted, `[fe80::1]` is a shell pattern that can expand to a file name.
pub(crate) fn safe_word(word: &str) -> bool {
    !word.is_empty()
        && !word.starts_with('-')
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._:@-".contains(c))
}

/// Whether `command` has a `%<token>` that `substitute` expands (`%%` is a literal `%`).
pub(crate) fn uses_token(command: &str, token: char) -> bool {
    let mut chars = command.chars();
    while let Some(c) = chars.next() {
        if c == '%' && chars.next() == Some(token) {
            return true;
        }
    }
    false
}

/// How long a command may take to produce its first byte (a browser sign-in) before giving up.
/// The caller's connect timeout doesn't apply to commands; this limit does.
const FIRST_BYTE_LIMIT: Duration = Duration::from_secs(300);

/// `%h` host, `%p` port, `%r` remote user, `%%` a literal `%`; other `%x` stay as written.
pub fn substitute(command: &str, host: &str, port: u16, user: &str) -> String {
    let mut out = String::with_capacity(command.len());
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        match chars.peek() {
            Some('h') => out.push_str(host),
            Some('p') => out.push_str(&port.to_string()),
            Some('r') => out.push_str(user),
            Some('%') => out.push('%'),
            _ => {
                out.push('%');
                continue;
            }
        }
        chars.next();
    }
    out
}

/// A stream to `target_host:target_port` through `proxy`. SOCKS5/HTTP finish within `timeout`;
/// a command ignores `timeout` and may take up to `FIRST_BYTE_LIMIT` (5 minutes) to produce its
/// first byte (e.g. a browser sign-in).
pub async fn open_stream(
    proxy: &ResolvedProxy,
    target_host: &str,
    target_port: u16,
    remote_user: &str,
    timeout: Duration,
) -> Result<ProxyStream, String> {
    let named = |e: String| format!("Proxy \"{}\": {e}", proxy.name);
    let timed = |r: Result<Result<ProxyStream, String>, tokio::time::error::Elapsed>| {
        r.map_err(|_| "timed out".to_string()).and_then(|r| r)
    };
    match &proxy.dial {
        ProxyDial::Socks5 {
            host,
            port,
            username,
            password,
        } => timed(
            tokio::time::timeout(
                timeout,
                socks5(host, *port, username, password, target_host, target_port),
            )
            .await,
        ),
        ProxyDial::Http {
            host,
            port,
            username,
            password,
        } => timed(
            tokio::time::timeout(
                timeout,
                http_connect(host, *port, username, password, target_host, target_port),
            )
            .await,
        ),
        ProxyDial::Command { command } => {
            if !command_approved(&proxy.id, command) {
                return Err(named("command not approved on this device".into()));
            }
            // Approval covers the command, not synced host data pasted into it: refuse anything
            // a shell could read as more than one plain word.
            if uses_token(command, 'h') && !safe_word(target_host) {
                return Err(named(format!(
                    "the host name \"{target_host}\" can't be used in a command"
                )));
            }
            if uses_token(command, 'r') && !safe_word(remote_user) {
                return Err(named(format!(
                    "the username \"{remote_user}\" can't be used in a command"
                )));
            }
            command_stream(&substitute(command, target_host, target_port, remote_user)).await
        }
    }
    .map_err(named)
}

async fn reach(host: &str, port: u16) -> Result<TcpStream, String> {
    TcpStream::connect((host, port))
        .await
        .map_err(|e| format!("couldn't reach the proxy at {host}:{port}: {e}"))
}

fn io(e: std::io::Error) -> String {
    format!("the proxy closed the connection: {e}")
}

const SOCKS_REPLIES: [&str; 9] = [
    "succeeded",
    "general failure",
    "not allowed by the proxy's rules",
    "network unreachable",
    "host unreachable",
    "connection refused",
    "TTL expired",
    "command not supported",
    "address type not supported",
];

async fn socks5(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    target_host: &str,
    target_port: u16,
) -> Result<ProxyStream, String> {
    if target_host.len() > 255 {
        return Err("the host name is too long for SOCKS5".into());
    }
    let mut s = reach(host, port).await?;
    let with_login = !username.is_empty();
    s.write_all(if with_login {
        &[5, 2, 0, 2]
    } else {
        &[5, 1, 0]
    })
    .await
    .map_err(io)?;
    let mut choice = [0u8; 2];
    s.read_exact(&mut choice).await.map_err(io)?;
    if choice[0] != 5 {
        return Err("not a SOCKS5 proxy".into());
    }
    match choice[1] {
        0 => {}
        2 if with_login => {
            if username.len() > 255 || password.len() > 255 {
                return Err("the username or password is too long for SOCKS5".into());
            }
            let mut auth = vec![1, username.len() as u8];
            auth.extend_from_slice(username.as_bytes());
            auth.push(password.len() as u8);
            auth.extend_from_slice(password.as_bytes());
            s.write_all(&auth).await.map_err(io)?;
            let mut status = [0u8; 2];
            s.read_exact(&mut status).await.map_err(io)?;
            if status[1] != 0 {
                return Err("the proxy refused the username or password".into());
            }
        }
        0xFF | 2 => return Err("the proxy needs a login method Shetu doesn't have set".into()),
        other => {
            return Err(format!(
                "the proxy chose an unsupported login method ({other})"
            ))
        }
    }
    let mut request = vec![5, 1, 0, 3, target_host.len() as u8];
    request.extend_from_slice(target_host.as_bytes());
    request.extend_from_slice(&target_port.to_be_bytes());
    s.write_all(&request).await.map_err(io)?;
    let mut reply = [0u8; 4];
    s.read_exact(&mut reply).await.map_err(io)?;
    if reply[0] != 5 || reply[2] != 0 {
        return Err("not a SOCKS5 proxy".into());
    }
    if reply[1] != 0 {
        let reason = SOCKS_REPLIES
            .get(reply[1] as usize)
            .copied()
            .unwrap_or("unknown error");
        return Err(format!(
            "couldn't connect to {target_host}:{target_port}: {reason}"
        ));
    }
    let bound = match reply[3] {
        1 => 4,
        4 => 16,
        3 => {
            let mut len = [0u8; 1];
            s.read_exact(&mut len).await.map_err(io)?;
            len[0] as usize
        }
        other => return Err(format!("unexpected SOCKS5 address type {other}")),
    };
    let mut rest = vec![0u8; bound + 2];
    s.read_exact(&mut rest).await.map_err(io)?;
    Ok(Box::new(s))
}

async fn http_connect(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    target_host: &str,
    target_port: u16,
) -> Result<ProxyStream, String> {
    let mut s = reach(host, port).await?;
    let authority = if target_host.contains(':') {
        format!("[{target_host}]:{target_port}")
    } else {
        format!("{target_host}:{target_port}")
    };
    let mut head = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if !username.is_empty() {
        let token =
            base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
        head.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    head.push_str("\r\n");
    s.write_all(head.as_bytes()).await.map_err(io)?;
    // Byte by byte, so nothing after the header is consumed. Informational (1xx) answers come
    // before the final one; all share one size budget.
    let mut budget = 16 * 1024;
    let mut byte = [0u8; 1];
    loop {
        let mut answer = Vec::new();
        while !answer.ends_with(b"\r\n\r\n") {
            if budget == 0 {
                return Err("the proxy's answer is too long".into());
            }
            budget -= 1;
            s.read_exact(&mut byte).await.map_err(io)?;
            answer.push(byte[0]);
        }
        let text = String::from_utf8_lossy(&answer);
        let status = text.lines().next().unwrap_or_default().trim();
        let code = status.split_whitespace().nth(1).unwrap_or_default();
        if status.starts_with("HTTP/") && code.len() == 3 && code.starts_with('1') {
            continue;
        }
        if !(status.starts_with("HTTP/") && code.starts_with('2') && code.len() == 3) {
            return Err(format!("the proxy answered {status}"));
        }
        return Ok(Box::new(s));
    }
}

/// Keeps the command running for as long as the stream lives.
struct WithChild<S> {
    inner: S,
    _child: tokio::process::Child,
}

impl<S: AsyncRead + Unpin> AsyncRead for WithChild<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for WithChild<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

const STDERR_LINES: usize = 5;
/// At most this much of the command's error output is kept for the message.
const STDERR_BYTES: usize = 1024;

async fn command_stream(line: &str) -> Result<ProxyStream, String> {
    command_stream_limited(line, FIRST_BYTE_LIMIT).await
}

async fn command_stream_limited(
    line: &str,
    first_byte_limit: Duration,
) -> Result<ProxyStream, String> {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("cmd");
        // `arg` would escape quotes the C-runtime way, which cmd doesn't understand. With /S, cmd
        // strips exactly the outer pair of quotes, so quoted paths and arguments survive.
        c.raw_arg(format!("/S /C \"{line}\""));
        // No console window flashing up.
        c.creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("sh");
        c.arg("-c").arg(line);
        c
    };
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("couldn't start the command: {e}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or("couldn't open the command's input")?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or("couldn't open the command's output")?;
    // Keep draining stderr (a full pipe would block the command); remember the last lines.
    // Raw bytes, so a long line or non-UTF-8 output can't stop the draining or grow memory.
    let last = Arc::new(Mutex::new(VecDeque::<u8>::new()));
    let stderr_done = child.stderr.take().map(|mut stderr| {
        let last = Arc::clone(&last);
        tokio::spawn(async move {
            let mut chunk = [0u8; 4096];
            while let Ok(n @ 1..) = stderr.read(&mut chunk).await {
                let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
                last.extend(&chunk[..n]);
                let extra = last.len().saturating_sub(STDERR_BYTES);
                last.drain(..extra);
            }
        })
    });
    let mut first = [0u8; 1];
    // Long enough for a browser sign-in; a command that never answers is killed (dropped).
    let Ok(read) = tokio::time::timeout(first_byte_limit, stdout.read(&mut first)).await else {
        return Err("the command produced no output in time".into());
    };
    match read {
        Ok(1) => {
            let reader = std::io::Cursor::new(first.to_vec()).chain(stdout);
            Ok(Box::new(WithChild {
                inner: tokio::io::join(reader, stdin),
                _child: child,
            }))
        }
        _ => {
            let status = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            if let Some(done) = stderr_done {
                let _ = tokio::time::timeout(Duration::from_secs(1), done).await;
            }
            let status = match status {
                Ok(Ok(s)) => format!(" ({s})"),
                _ => String::new(),
            };
            let tail: Vec<u8> = last
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .copied()
                .collect();
            let text = String::from_utf8_lossy(&tail);
            let lines: Vec<&str> = text
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect();
            let lines = &lines[lines.len().saturating_sub(STDERR_LINES)..];
            Err(if lines.is_empty() {
                format!("command exited{status} before connecting")
            } else {
                format!("command exited{status}: {}", lines.join(" · "))
            })
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    const T: Duration = Duration::from_secs(5);

    fn proxy(id: &str, name: &str, dial: ProxyDial) -> ResolvedProxy {
        ResolvedProxy {
            id: id.into(),
            name: name.into(),
            dial,
        }
    }

    async fn echo_server() -> u16 {
        banner_echo_server(b"").await
    }

    /// Sends `banner` first (as an SSH server does), then echoes.
    async fn banner_echo_server(banner: &'static [u8]) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let _ = s.write_all(banner).await;
                    let (mut r, mut w) = s.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        port
    }

    /// A one-shot SOCKS5 server: optional user/pass, records the requested domain, then relays to `target`.
    pub(crate) async fn socks_server(
        auth: Option<(&'static str, &'static str)>,
        reply: u8,
        target: u16,
        seen: Arc<Mutex<String>>,
    ) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut head = [0u8; 2];
            s.read_exact(&mut head).await.unwrap();
            let mut methods = vec![0u8; head[1] as usize];
            s.read_exact(&mut methods).await.unwrap();
            if let Some((user, pass)) = auth {
                assert!(methods.contains(&2));
                s.write_all(&[5, 2]).await.unwrap();
                let mut v = [0u8; 2];
                s.read_exact(&mut v).await.unwrap();
                let mut u = vec![0u8; v[1] as usize];
                s.read_exact(&mut u).await.unwrap();
                let mut pl = [0u8; 1];
                s.read_exact(&mut pl).await.unwrap();
                let mut p = vec![0u8; pl[0] as usize];
                s.read_exact(&mut p).await.unwrap();
                let ok = u == user.as_bytes() && p == pass.as_bytes();
                s.write_all(&[1, if ok { 0 } else { 1 }]).await.unwrap();
                if !ok {
                    return;
                }
            } else {
                s.write_all(&[5, 0]).await.unwrap();
            }
            let mut req = [0u8; 4];
            s.read_exact(&mut req).await.unwrap();
            assert_eq!(req[3], 3, "target must be sent as a domain name");
            let mut len = [0u8; 1];
            s.read_exact(&mut len).await.unwrap();
            let mut domain = vec![0u8; len[0] as usize + 2];
            s.read_exact(&mut domain).await.unwrap();
            let host = String::from_utf8_lossy(&domain[..len[0] as usize]).to_string();
            let p = u16::from_be_bytes([domain[len[0] as usize], domain[len[0] as usize + 1]]);
            *seen.lock().unwrap() = format!("{host}:{p}");
            s.write_all(&[5, reply, 0, 1, 127, 0, 0, 1, 0, 0])
                .await
                .unwrap();
            if reply == 0 {
                let mut up = TcpStream::connect(("127.0.0.1", target)).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut s, &mut up).await;
            }
        });
        port
    }

    /// A one-shot HTTP CONNECT proxy: records the request head, answers `status`, relays on 200.
    async fn http_server(status: &'static str, target: u16, seen: Arc<Mutex<String>>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                s.read_exact(&mut byte).await.unwrap();
                head.push(byte[0]);
            }
            *seen.lock().unwrap() = String::from_utf8_lossy(&head).to_string();
            s.write_all(format!("HTTP/1.1 {status}\r\n\r\n").as_bytes())
                .await
                .unwrap();
            if status.starts_with("200") {
                let mut up = TcpStream::connect(("127.0.0.1", target)).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut s, &mut up).await;
            }
        });
        port
    }

    async fn ping(mut stream: ProxyStream) {
        stream.write_all(b"ping").await.unwrap();
        let mut back = [0u8; 4];
        stream.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"ping");
    }

    #[test]
    fn substitute_fills_host_port_user_and_percent() {
        assert_eq!(
            substitute("nc %h %p -u %r 100%%", "db", 22, "me"),
            "nc db 22 -u me 100%"
        );
    }

    #[test]
    fn replace_approvals_swaps_the_map() {
        let mut map = HashMap::from([("old".to_string(), "x".to_string())]);
        replace_approvals(
            &mut map,
            HashMap::from([("p".to_string(), "cmd".to_string())]),
        );
        assert_eq!(map, HashMap::from([("p".to_string(), "cmd".to_string())]));
    }

    #[tokio::test]
    async fn socks5_connects_by_domain_name() {
        let seen = Arc::new(Mutex::new(String::new()));
        let port = socks_server(None, 0, echo_server().await, seen.clone()).await;
        let p = proxy(
            "s1",
            "corp",
            ProxyDial::Socks5 {
                host: "127.0.0.1".into(),
                port,
                username: String::new(),
                password: String::new(),
            },
        );
        ping(open_stream(&p, "db.internal", 22, "me", T).await.unwrap()).await;
        assert_eq!(*seen.lock().unwrap(), "db.internal:22");
    }

    #[tokio::test]
    async fn socks5_with_password_auth() {
        let seen = Arc::new(Mutex::new(String::new()));
        let port = socks_server(Some(("u", "pw")), 0, echo_server().await, seen).await;
        let p = proxy(
            "s2",
            "corp",
            ProxyDial::Socks5 {
                host: "127.0.0.1".into(),
                port,
                username: "u".into(),
                password: "pw".into(),
            },
        );
        ping(open_stream(&p, "db.internal", 22, "me", T).await.unwrap()).await;
    }

    #[tokio::test]
    async fn socks5_refusal_is_named() {
        let seen = Arc::new(Mutex::new(String::new()));
        let port = socks_server(None, 5, 1, seen).await;
        let p = proxy(
            "s3",
            "corp",
            ProxyDial::Socks5 {
                host: "127.0.0.1".into(),
                port,
                username: String::new(),
                password: String::new(),
            },
        );
        let err = open_stream(&p, "db.internal", 22, "me", T)
            .await
            .err()
            .unwrap();
        assert!(
            err.starts_with("Proxy \"corp\": ") && err.contains("connection refused"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn http_connect_with_basic_auth() {
        let seen = Arc::new(Mutex::new(String::new()));
        let port = http_server(
            "200 Connection established",
            echo_server().await,
            seen.clone(),
        )
        .await;
        let p = proxy(
            "h1",
            "squid",
            ProxyDial::Http {
                host: "127.0.0.1".into(),
                port,
                username: "u".into(),
                password: "pw".into(),
            },
        );
        ping(open_stream(&p, "db.internal", 22, "me", T).await.unwrap()).await;
        let head = seen.lock().unwrap().clone();
        assert!(
            head.starts_with("CONNECT db.internal:22 HTTP/1.1\r\n"),
            "{head}"
        );
        // base64("u:pw")
        assert!(
            head.contains("Proxy-Authorization: Basic dTpwdw==\r\n"),
            "{head}"
        );
    }

    #[tokio::test]
    async fn http_non_2xx_fails_with_status() {
        let seen = Arc::new(Mutex::new(String::new()));
        let port = http_server("407 Proxy Authentication Required", 1, seen).await;
        let p = proxy(
            "h2",
            "squid",
            ProxyDial::Http {
                host: "127.0.0.1".into(),
                port,
                username: String::new(),
                password: String::new(),
            },
        );
        let err = open_stream(&p, "db.internal", 22, "me", T)
            .await
            .err()
            .unwrap();
        assert!(
            err.starts_with("Proxy \"squid\": ")
                && err.contains("407 Proxy Authentication Required"),
            "{err}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn command_proxy_relays_bytes() {
        if std::process::Command::new("python3")
            .arg("--version")
            .output()
            .is_err()
        {
            eprintln!("python3 missing; skipping");
            return;
        }
        let echo = banner_echo_server(b"SSH-2.0-test\r\n").await;
        let relay = "python3 -u -c \"import socket,sys,threading;s=socket.create_connection(('127.0.0.1',%p));threading.Thread(target=lambda:[sys.stdout.buffer.write(d) or sys.stdout.buffer.flush() for d in iter(lambda:s.recv(4096),b'')],daemon=True).start();[s.sendall(d) for d in iter(lambda:sys.stdin.buffer.read1(4096),b'')]\"";
        approve_for_test("c1", relay);
        let p = proxy(
            "c1",
            "relay",
            ProxyDial::Command {
                command: relay.into(),
            },
        );
        let mut stream = open_stream(&p, "127.0.0.1", echo, "me", T).await.unwrap();
        // The byte the dialer waited for comes through first.
        let mut banner = [0u8; 14];
        stream.read_exact(&mut banner).await.unwrap();
        assert_eq!(&banner, b"SSH-2.0-test\r\n");
        stream.write_all(b"ping").await.unwrap();
        let mut back = [0u8; 4];
        stream.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"ping");
    }

    #[tokio::test]
    async fn unapproved_command_is_refused() {
        approve_for_test("c2", "old command");
        let p = proxy(
            "c2",
            "corp-cmd",
            ProxyDial::Command {
                command: "new command".into(),
            },
        );
        let err = open_stream(&p, "db", 22, "me", T).await.err().unwrap();
        assert_eq!(
            err,
            "Proxy \"corp-cmd\": command not approved on this device"
        );
    }

    #[tokio::test]
    async fn host_data_with_shell_characters_is_refused() {
        let cmd = "nc %h %p -u %r";
        approve_for_test("c4", cmd);
        let p = proxy(
            "c4",
            "corp-cmd",
            ProxyDial::Command {
                command: cmd.into(),
            },
        );
        let err = open_stream(&p, "x$(touch /tmp/pwned)", 22, "me", T)
            .await
            .err()
            .unwrap();
        assert_eq!(
            err,
            "Proxy \"corp-cmd\": the host name \"x$(touch /tmp/pwned)\" can't be used in a command"
        );
        let err = open_stream(&p, "db", 22, "-oProxyCommand=x", T)
            .await
            .err()
            .unwrap();
        assert_eq!(
            err,
            "Proxy \"corp-cmd\": the username \"-oProxyCommand=x\" can't be used in a command"
        );
        assert!(safe_word("db-1.internal") && safe_word("fe80::1") && safe_word("u@corp"));
        // Brackets are a shell pattern: `[fe80::1]` could expand to a file name.
        assert!(
            !safe_word("[fe80::1]")
                && !safe_word("a b")
                && !safe_word("a&b")
                && !safe_word("-x")
                && !safe_word("")
        );
    }

    #[test]
    fn escaped_percent_tokens_are_not_checked() {
        assert!(
            !uses_token("echo 100%%r", 'r')
                && uses_token("a %%%r", 'r')
                && uses_token("nc %h %p", 'h')
        );
        assert!(!uses_token("nc %p", 'h'));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stderr_tail_survives_bad_bytes_and_long_lines() {
        let err = command_stream_limited(
            "head -c 100000 /dev/zero | tr '\\0' x >&2; printf '\\n\\377 nope' >&2; exit 3",
            Duration::from_secs(5),
        )
        .await
        .err()
        .unwrap();
        assert!(
            err.contains("nope") && err.contains("exit status: 3"),
            "{}",
            &err[err.len().saturating_sub(200)..]
        );
        assert!(err.len() < 4096, "{} bytes", err.len());
    }

    #[tokio::test]
    async fn http_skips_informational_responses() {
        let target = echo_server().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                s.read_exact(&mut byte).await.unwrap();
                head.push(byte[0]);
            }
            s.write_all(b"HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\nHTTP/1.1 200 OK\r\n\r\n")
                .await
                .unwrap();
            let mut up = TcpStream::connect(("127.0.0.1", target)).await.unwrap();
            let _ = tokio::io::copy_bidirectional(&mut s, &mut up).await;
        });
        let p = proxy(
            "h3",
            "squid",
            ProxyDial::Http {
                host: "127.0.0.1".into(),
                port,
                username: String::new(),
                password: String::new(),
            },
        );
        ping(open_stream(&p, "db.internal", 22, "me", T).await.unwrap()).await;
    }

    #[tokio::test]
    async fn socks5_malformed_reply_is_refused() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 64];
            let _ = s.read(&mut buf).await;
            s.write_all(&[5, 0]).await.unwrap();
            let _ = s.read(&mut buf).await;
            // Wrong version in a "success" reply.
            s.write_all(&[4, 0, 0, 1, 127, 0, 0, 1, 0, 0])
                .await
                .unwrap();
        });
        let p = proxy(
            "s4",
            "corp",
            ProxyDial::Socks5 {
                host: "127.0.0.1".into(),
                port,
                username: String::new(),
                password: String::new(),
            },
        );
        let err = open_stream(&p, "db.internal", 22, "me", T)
            .await
            .err()
            .unwrap();
        assert!(
            err.starts_with("Proxy \"corp\": ") && err.contains("not a SOCKS5 proxy"),
            "{err}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_silent_command_gives_up() {
        let err = command_stream_limited("sleep 5", Duration::from_millis(200))
            .await
            .err()
            .unwrap();
        assert!(err.contains("produced no output"), "{err}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_that_exits_reports_stderr() {
        let cmd = "echo nope >&2; exit 3";
        approve_for_test("c3", cmd);
        let p = proxy(
            "c3",
            "broken",
            ProxyDial::Command {
                command: cmd.into(),
            },
        );
        let err = open_stream(&p, "db", 22, "me", T).await.err().unwrap();
        assert!(
            err.starts_with("Proxy \"broken\": command exited") && err.contains("nope"),
            "{err}"
        );
        assert!(err.contains("exit status: 3"), "{err}");
    }
}
