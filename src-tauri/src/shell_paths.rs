//! Lists the folder a terminal's path argument points into, for the suggestion list. Local panes
//! use the shell process's own folder; SSH panes pass the folder read off the prompt and are
//! listed over SFTP on the terminal's own connection.

use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

const MAX_ENTRIES: usize = 5000;
/// Symlinks looked up (one round trip each) per remote listing; later ones count as files.
const MAX_LINKS: usize = 200;
const LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const SHELLS: &[&str] = &[
    "bash", "zsh", "fish", "sh", "dash", "ksh", "mksh", "oksh", "yash", "ash", "tcsh", "csh", "nu",
    "pwsh", "xonsh", "elvish",
];

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DirEntry {
    pub name: String,
    pub dir: bool,
}

/// `dir` as an absolute path: `/x` as is, `~` and `~/x` under `home`, anything else under
/// `base` (itself absolute or `~`-based). None when the part it needs is unknown.
pub fn resolve(base: Option<&str>, home: Option<&str>, dir: &str) -> Option<String> {
    if dir.starts_with('/') {
        return Some(dir.to_string());
    }
    if dir == "~" || dir.starts_with("~/") {
        return Some(format!("{}{}", home?.trim_end_matches('/'), &dir[1..]));
    }
    // `~user` isn't known; and a relative base can't anchor anything.
    if dir.starts_with('~') {
        return None;
    }
    let base = base?;
    if !base.starts_with('/') && !base.starts_with('~') {
        return None;
    }
    let base = resolve(None, home, base)?;
    if dir.is_empty() {
        return Some(base);
    }
    Some(format!("{}/{dir}", base.trim_end_matches('/')))
}

pub fn list_local(path: &Path) -> Result<Vec<DirEntry>, String> {
    let read = std::fs::read_dir(path).map_err(|e| e.to_string())?;
    Ok(read
        .filter_map(Result::ok)
        .take(MAX_ENTRIES)
        .map(|e| DirEntry {
            name: e.file_name().to_string_lossy().into_owned(),
            // Follows links, so a link to a folder counts as one.
            dir: std::fs::metadata(e.path())
                .map(|m| m.is_dir())
                .unwrap_or(false),
        })
        .collect())
}

/// SFTP sessions opened on terminals' own SSH connections, by terminal session id, with the
/// connection (its handle's address) each was opened on.
#[derive(Default)]
pub struct ShellSftp {
    sessions: Mutex<SftpCache<russh_sftp::client::SftpSession>>,
}

type SftpCache<T> = HashMap<String, (usize, Arc<T>)>;

/// The cached session for `session_id`, if it was opened on the connection `live`.
fn cached<T>(cache: &SftpCache<T>, session_id: &str, live: usize) -> Option<Arc<T>> {
    cache
        .get(session_id)
        .filter(|(on, _)| *on == live)
        .map(|(_, sftp)| Arc::clone(sftp))
}

/// Caches `sftp` only if the session's connection is still `opened_on`: a session that closed
/// or reconnected while it opened would otherwise be kept open by it.
fn keep<T>(
    cache: &mut SftpCache<T>,
    session_id: &str,
    live: Option<usize>,
    opened_on: usize,
    sftp: Arc<T>,
) -> bool {
    if live != Some(opened_on) {
        return false;
    }
    cache.insert(session_id.to_string(), (opened_on, sftp));
    true
}

/// A shell by its process name (`-zsh` for a login shell, or a path).
fn is_shell(name: &str) -> bool {
    let name = name.trim_start_matches('-');
    SHELLS.contains(&name.rsplit('/').next().unwrap_or(name))
}

impl ShellSftp {
    /// Drops a terminal's SFTP session; it would otherwise keep the connection open.
    pub fn forget(&self, session_id: &str) {
        if let Ok(mut map) = self.sessions.lock() {
            map.remove(session_id);
        }
    }
}

/// The process in the foreground of a local pane's terminal.
fn local_foreground(local: &crate::LocalSessions, session_id: &str) -> Option<u32> {
    let map = local.sessions.lock().ok()?;
    let _session = map.get(session_id)?;
    #[cfg(unix)]
    return _session
        .pair
        .master
        .process_group_leader()
        .map(|p| p as u32);
    #[cfg(not(unix))]
    None
}

/// The folder of the shell in a local pane's foreground. With another program there (`ssh`,
/// `vim`, even after `exec`) its prompt isn't this computer's, so there is none.
fn local_shell_dir(foreground: u32) -> Option<String> {
    if !is_shell(&process_name(foreground)?) {
        return None;
    }
    process_dir(foreground)
}

#[cfg(target_os = "linux")]
fn process_name(pid: u32) -> Option<String> {
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    Some(name.trim().to_string())
}

#[cfg(target_os = "macos")]
fn process_name(pid: u32) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(["-o", "comm=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn process_name(_pid: u32) -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
fn process_dir(pid: u32) -> Option<String> {
    let path = std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?;
    Some(path.to_string_lossy().into_owned())
}

#[cfg(target_os = "macos")]
fn process_dir(pid: u32) -> Option<String> {
    // shortcut: runs lsof (~20 ms) per listing; use proc_pidinfo if that shows up as slow.
    let out = std::process::Command::new("lsof")
        .args(["-a", "-d", "cwd", "-p", &pid.to_string(), "-Fn"])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix('n').map(str::to_string))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn process_dir(_pid: u32) -> Option<String> {
    None
}

async fn terminal_sftp(
    app: &tauri::AppHandle,
    session_id: &str,
) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
    use tauri::Manager;
    let cache = app.state::<ShellSftp>();
    let ssh = app.state::<crate::ssh::SshSessions>();
    let live = |slots: &HashMap<String, crate::ssh::SessionSlot>| {
        slots.get(session_id).map(|slot| Arc::clone(&slot.handle))
    };
    let Some(handle) = live(&*ssh.sessions.lock().map_err(|e| e.to_string())?) else {
        cache.forget(session_id);
        return Err("Not connected".into());
    };
    let on = Arc::as_ptr(&handle) as usize;
    if let Some(sftp) = cached(
        &*cache.sessions.lock().map_err(|e| e.to_string())?,
        session_id,
        on,
    ) {
        return Ok(sftp);
    }
    let sftp = Arc::new(crate::sftp::open_sftp_from_handle(&handle).await?);
    drop(handle);
    // Checked and stored under the sessions lock: the session's cleanup removes its slot
    // before forgetting its SFTP session, so one can't slip in after that.
    let slots = ssh.sessions.lock().map_err(|e| e.to_string())?;
    let now = live(&slots).map(|h| Arc::as_ptr(&h) as usize);
    let mut map = cache.sessions.lock().map_err(|e| e.to_string())?;
    if !keep(&mut map, session_id, now, on, Arc::clone(&sftp)) {
        return Err("Not connected".into());
    }
    Ok(sftp)
}

/// Runs `work` for at most `LIST_TIMEOUT`; on running out, calls `on_timeout` and fails.
async fn within_deadline<T>(
    work: impl std::future::Future<Output = Result<T, String>>,
    on_timeout: impl FnOnce(),
) -> Result<T, String> {
    match tokio::time::timeout(LIST_TIMEOUT, work).await {
        Ok(done) => done,
        Err(_) => {
            on_timeout();
            Err("Listing timed out".into())
        }
    }
}

/// Whether each of `names` (symlinks) points at a folder, looked up at once for the first
/// `MAX_LINKS`; the rest count as files.
async fn link_dirs<F, Fut>(names: &[String], is_dir: F) -> Vec<bool>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let checked = names.iter().take(MAX_LINKS).cloned().map(is_dir);
    let mut dirs = futures::future::join_all(checked).await;
    dirs.resize(names.len(), false);
    dirs
}

async fn list_remote(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
) -> Result<Vec<DirEntry>, String> {
    let read = sftp.read_dir(path).await.map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    let mut links = Vec::new();
    for entry in read.take(MAX_ENTRIES) {
        let kind = entry.file_type();
        if kind.is_symlink() {
            links.push(entry.file_name());
        } else {
            entries.push(DirEntry {
                name: entry.file_name(),
                dir: kind.is_dir(),
            });
        }
    }
    let base = path.trim_end_matches('/');
    let dirs = link_dirs(&links, |name| async move {
        let target = format!("{base}/{name}");
        sftp.metadata(target)
            .await
            .map(|m| m.is_dir())
            .unwrap_or(false)
    })
    .await;
    entries.extend(
        links
            .into_iter()
            .zip(dirs)
            .map(|(name, dir)| DirEntry { name, dir }),
    );
    Ok(entries)
}

/// Lists `dir` as typed in a terminal (`/x`, `~/x` or relative). Local panes resolve it against
/// the shell's own folder; SSH panes against `cwd`, the folder read off the prompt.
#[tauri::command]
pub async fn shell_list_dir(
    app: tauri::AppHandle,
    session_id: String,
    cwd: Option<String>,
    dir: String,
) -> Result<Vec<DirEntry>, String> {
    use tauri::Manager;
    let local = app.state::<crate::LocalSessions>();
    let is_local = local
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(&session_id);
    if is_local {
        let foreground = local_foreground(&local, &session_id).ok_or("Shell folder unknown")?;
        // Off the async threads: on macOS finding the folder runs `ps` and `lsof`.
        return tauri::async_runtime::spawn_blocking(move || {
            let base = local_shell_dir(foreground).ok_or("Shell folder unknown")?;
            let home = std::env::var("HOME").ok();
            let path = resolve(Some(&base), home.as_deref(), &dir).ok_or("Folder unknown")?;
            list_local(Path::new(&path))
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    let forget = || app.state::<ShellSftp>().forget(&session_id);
    // One deadline over opening the channel, finding home, listing and checking the channel.
    // Running out drops the channel, and with it any folder handle a cut-off listing left open.
    within_deadline(
        async {
            let sftp = terminal_sftp(&app, &session_id).await?;
            let needs_home =
                dir.starts_with('~') || cwd.as_deref().is_some_and(|c| c.starts_with('~'));
            let home = if needs_home {
                sftp.canonicalize(".").await.ok()
            } else {
                None
            };
            let path = resolve(cwd.as_deref(), home.as_deref(), &dir).ok_or("Folder unknown")?;
            let listed = list_remote(&sftp, &path).await;
            if listed.is_err() && sftp.canonicalize(".").await.is_err() {
                // The channel itself is gone, not just this folder: open a new one next time.
                forget();
            }
            listed
        },
        forget,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_keeps_absolute_paths() {
        assert_eq!(resolve(None, None, "/etc/"), Some("/etc/".into()));
    }

    #[test]
    fn resolve_expands_home() {
        assert_eq!(resolve(None, Some("/home/u"), "~"), Some("/home/u".into()));
        assert_eq!(
            resolve(None, Some("/home/u/"), "~/src/"),
            Some("/home/u/src/".into())
        );
        assert_eq!(resolve(None, None, "~/src/"), None);
        assert_eq!(resolve(None, Some("/home/u"), "~bob/"), None);
    }

    #[test]
    fn resolve_joins_relative_paths_to_the_base() {
        assert_eq!(resolve(Some("/srv"), None, ""), Some("/srv".into()));
        assert_eq!(
            resolve(Some("/srv/"), None, "app/"),
            Some("/srv/app/".into())
        );
        assert_eq!(resolve(Some("/"), None, "etc/"), Some("/etc/".into()));
        assert_eq!(
            resolve(Some("~/src"), Some("/home/u"), "a/"),
            Some("/home/u/src/a/".into())
        );
        assert_eq!(resolve(None, Some("/home/u"), "a/"), None);
        assert_eq!(resolve(Some("src"), Some("/home/u"), "a/"), None);
    }

    #[test]
    fn is_shell_knows_shells_by_name() {
        for name in ["bash", "-zsh", "/usr/bin/fish", "sh", "dash", "nu", "pwsh"] {
            assert!(is_shell(name), "{name}");
        }
        for name in ["ssh", "vim", "sudo", "mosh-client", ""] {
            assert!(!is_shell(name), "{name}");
        }
    }

    #[test]
    fn keep_stores_only_for_the_live_connection() {
        let mut cache = HashMap::new();
        assert!(!keep(&mut cache, "s1", None, 7, Arc::new(1)));
        assert!(!keep(&mut cache, "s1", Some(8), 7, Arc::new(1)));
        assert!(cache.is_empty());
        assert!(keep(&mut cache, "s1", Some(7), 7, Arc::new(1)));
        assert_eq!(cached(&cache, "s1", 7).as_deref(), Some(&1));
        assert_eq!(cached(&cache, "s1", 8), None);
    }

    #[tokio::test]
    async fn link_dirs_checks_a_bounded_number_of_links_at_once() {
        let names: Vec<String> = (0..MAX_LINKS + 50).map(|i| i.to_string()).collect();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let got = link_dirs(&names, |_| {
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { true }
        })
        .await;
        assert_eq!(calls.into_inner(), MAX_LINKS);
        assert_eq!(got.len(), names.len());
        assert!(got[..MAX_LINKS].iter().all(|d| *d));
        assert!(got[MAX_LINKS..].iter().all(|d| !*d));
    }

    #[tokio::test(start_paused = true)]
    async fn within_deadline_gives_up_and_says_so() {
        let mut timed_out = false;
        let got: Result<(), String> =
            within_deadline(std::future::pending(), || timed_out = true).await;
        assert_eq!(got, Err("Listing timed out".into()));
        assert!(timed_out);
        let mut called = false;
        let got = within_deadline(async { Ok(5) }, || called = true).await;
        assert_eq!(got, Ok(5));
        assert!(!called);
    }

    #[test]
    fn list_local_marks_folders_and_links_to_folders() {
        let root = std::env::temp_dir().join(format!("shetu-paths-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("file.txt"), "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("sub"), root.join("link")).unwrap();
        let mut got = list_local(&root).unwrap();
        got.sort_by(|a, b| a.name.cmp(&b.name));
        std::fs::remove_dir_all(&root).unwrap();
        let mut want = vec![
            DirEntry {
                name: "file.txt".into(),
                dir: false,
            },
            DirEntry {
                name: "sub".into(),
                dir: true,
            },
        ];
        #[cfg(unix)]
        want.insert(
            1,
            DirEntry {
                name: "link".into(),
                dir: true,
            },
        );
        assert_eq!(got, want);
    }
}
