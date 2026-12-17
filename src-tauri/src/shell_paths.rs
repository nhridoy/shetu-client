//! Lists the folder a terminal's path argument points into, for the suggestion list. Local panes
//! use the shell process's own folder; SSH panes pass the folder read off the prompt and are
//! listed over SFTP on the terminal's own connection.

use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

const MAX_ENTRIES: usize = 5000;
/// Entries read per program folder when listing installed programs.
const MAX_PROGRAM_ENTRIES: usize = 20_000;
/// Symlinks looked up (one round trip each) per remote listing; later ones count as files.
const MAX_LINKS: usize = 200;
const LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// How long a terminal's SFTP channel may take to open, past a listing's deadline.
const OPEN_CAP: std::time::Duration = std::time::Duration::from_secs(60);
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

/// System program folders listed on an SSH host, before `~/.local/bin` and `~/bin`.
const REMOTE_BINS: &[&str] = &[
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
    "/snap/bin",
];
/// Home-folder program folders: installers put programs here and shells add them to `PATH`
/// in startup files the app never reads.
const HOME_BINS: &[&str] = &[
    ".local/bin",
    "bin",
    ".cargo/bin",
    "go/bin",
    ".bun/bin",
    ".deno/bin",
];

/// A name the suggestion list can type as is: a name a shell would read as more than a program
/// name (`a;id`, `$(x)`) comes from a hostile folder, and is left out.
fn usable(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "._+-@:,".contains(c))
}

/// The programs in `dir`: executable files, links to them included.
pub fn commands_in(dir: &Path) -> Vec<String> {
    let Ok(read) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    read.filter_map(Result::ok)
        // Raw entries, so a big folder (System32: ~5k) isn't cut off before the programs in it.
        .take(MAX_PROGRAM_ENTRIES)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            // By name first: no file lookup for the many non-programs in a Windows folder.
            #[cfg(not(unix))]
            let name = program_name(&name)?;
            let meta = std::fs::metadata(e.path()).ok()?;
            if !meta.is_file() {
                return None;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                (meta.permissions().mode() & 0o111 != 0).then_some(name)
            }
            #[cfg(not(unix))]
            {
                Some(name)
            }
        })
        .filter(|n| usable(n))
        .collect()
}

/// A Windows program's name without its extension; None for other files.
#[cfg_attr(unix, allow(dead_code))]
fn program_name(file: &str) -> Option<String> {
    let (stem, ext) = file.rsplit_once('.')?;
    ["exe", "bat", "cmd", "com"]
        .contains(&ext.to_ascii_lowercase().as_str())
        .then(|| stem.to_string())
}

/// The folders that exist, each once, in order.
fn distinct_dirs(resolved: Vec<Option<String>>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    resolved
        .into_iter()
        .flatten()
        .filter(|d| seen.insert(d.clone()))
        .collect()
}

/// Every name once, sorted.
fn command_names(lists: Vec<Vec<String>>) -> Vec<String> {
    let mut names: Vec<String> = lists.into_iter().flatten().filter(|n| usable(n)).collect();
    names.sort();
    names.dedup();
    names
}

/// The app's `PATH`, then the usual places programs are installed that it may lack.
fn local_command_dirs(
    path: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Vec<std::path::PathBuf> {
    let mut dirs: Vec<std::path::PathBuf> = path
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Some(home) = home {
        let home = Path::new(&home);
        dirs.extend(HOME_BINS.iter().map(|d| home.join(d)));
    }
    dirs.extend(["/usr/local/bin", "/opt/homebrew/bin", "/snap/bin"].map(Into::into));
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    dirs
}

/// The programs in an SSH host's usual folders; a folder it lacks is skipped. An error means
/// the channel itself is gone.
async fn remote_commands(sftp: &russh_sftp::client::SftpSession) -> Result<Vec<String>, String> {
    let mut dirs: Vec<String> = REMOTE_BINS.iter().map(|d| d.to_string()).collect();
    // Every working server resolves its own home; failing that, nothing else will answer either.
    let home = sftp.canonicalize(".").await.map_err(|e| e.to_string())?;
    let home = home.trim_end_matches('/');
    dirs.extend(["/.local/bin", "/bin"].map(|d| format!("{home}{d}")));
    // `/bin` is often a link to `/usr/bin`: read each real folder once.
    let resolved = futures::future::join_all(
        dirs.iter()
            .map(|dir| async move { sftp.canonicalize(dir.as_str()).await.ok() }),
    )
    .await;
    let dirs = distinct_dirs(resolved);
    let lists = futures::future::join_all(dirs.iter().map(|dir| async move {
        let Ok(read) = sftp.read_dir(dir.as_str()).await else {
            return Vec::new();
        };
        read.take(MAX_ENTRIES)
            .filter(|e| {
                let kind = e.file_type();
                // Links aren't followed (a round trip each); in a bin folder they're programs.
                kind.is_symlink()
                    || (kind.is_file() && e.metadata().permissions.is_some_and(|p| p & 0o111 != 0))
            })
            .map(|e| e.file_name())
            .collect()
    }))
    .await;
    Ok(command_names(lists))
}

fn is_local(app: &tauri::AppHandle, session_id: &str) -> Result<bool, String> {
    use tauri::Manager;
    Ok(app
        .state::<crate::LocalSessions>()
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(session_id))
}

/// The programs installed where the pane's shell runs, for the command-word suggestions.
#[tauri::command]
pub async fn shell_list_commands(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<Vec<String>, String> {
    use tauri::Manager;
    if is_local(&app, &session_id)? {
        return tauri::async_runtime::spawn_blocking(|| {
            // Windows rarely sets `HOME`.
            let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
            command_names(
                local_command_dirs(std::env::var_os("PATH"), home)
                    .iter()
                    .map(|d| commands_in(d))
                    .collect(),
            )
        })
        .await
        .map_err(|e| e.to_string());
    }
    let forget = || app.state::<ShellSftp>().forget(&session_id);
    within_deadline(
        async {
            let sftp = terminal_sftp(&app, &session_id).await?;
            let listed = remote_commands(&sftp).await;
            if listed.is_err() {
                // Open a new channel next time instead of reusing the dead one.
                forget();
            }
            listed
        },
        forget,
    )
    .await
}

/// SFTP sessions opened on terminals' own SSH connections, by terminal session id, with the
/// connection (its handle's address) each was opened on.
#[derive(Default)]
pub struct ShellSftp {
    sessions: Mutex<SftpCache<russh_sftp::client::SftpSession>>,
    /// Channel opens still running, by terminal session id; each holds the connection.
    opening: Mutex<HashMap<String, Vec<tokio::task::AbortHandle>>>,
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

    /// For a closed pane: also stops its channel opens, which would otherwise hold the
    /// connection until the server answers.
    pub fn close(&self, session_id: &str) {
        self.forget(session_id);
        if let Ok(mut opening) = self.opening.lock() {
            for task in opening.remove(session_id).into_iter().flatten() {
                task.abort();
            }
        }
    }

    /// Notes a channel open for `session_id`, so closing the pane can stop it.
    fn track(&self, session_id: &str, task: tokio::task::AbortHandle) {
        if let Ok(mut opening) = self.opening.lock() {
            let tasks = opening.entry(session_id.to_string()).or_default();
            tasks.retain(|t| !t.is_finished());
            tasks.push(task);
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
    let owner = app.clone();
    let id = session_id.to_string();
    let app = app.clone();
    let session_id = session_id.to_string();
    // Its own task: a caller's deadline mustn't drop a channel the server is about to confirm,
    // which would then stay open, unused, on the terminal's connection. A late one is kept.
    detached(
        async move {
            let sftp = Arc::new(crate::sftp::open_sftp_from_handle(&handle).await?);
            drop(handle);
            let cache = app.state::<ShellSftp>();
            let ssh = app.state::<crate::ssh::SshSessions>();
            // Checked and stored under the sessions lock: the session's cleanup removes its slot
            // before forgetting its SFTP session, so one can't slip in after that.
            let slots = ssh.sessions.lock().map_err(|e| e.to_string())?;
            let now = slots
                .get(&session_id)
                .map(|slot| Arc::as_ptr(&slot.handle) as usize);
            let mut map = cache.sessions.lock().map_err(|e| e.to_string())?;
            if !keep(&mut map, &session_id, now, on, Arc::clone(&sftp)) {
                return Err("Not connected".into());
            }
            Ok(sftp)
        },
        |task| {
            owner.state::<ShellSftp>().track(&id, task.clone());
            // The pane closed before that: its cleanup has already run, so stop here.
            let gone = owner
                .state::<crate::ssh::SshSessions>()
                .sessions
                .lock()
                .map_or(true, |slots| !slots.contains_key(&id));
            if gone {
                task.abort();
            }
        },
    )
    .await
}

/// Runs `work` in its own task, so it finishes even when the caller stops waiting.
async fn detached<T: Send + 'static>(
    work: impl std::future::Future<Output = Result<T, String>> + Send + 'static,
    started: impl FnOnce(tokio::task::AbortHandle),
) -> Result<T, String> {
    // Capped: a server that never confirms the channel mustn't keep the connection alive.
    let task = tokio::spawn(tokio::time::timeout(OPEN_CAP, work));
    started(task.abort_handle());
    task.await
        .map_err(|e| e.to_string())?
        .map_err(|_| "Opening SFTP timed out".to_string())?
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
    if is_local(&app, &session_id)? {
        let local = app.state::<crate::LocalSessions>();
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

    #[cfg(unix)]
    #[test]
    fn commands_in_keeps_executables_and_links_to_them() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("shetu-cmds-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("folder")).unwrap();
        for name in ["tool", "plain", "two words"] {
            std::fs::write(root.join(name), "x").unwrap();
        }
        let exec = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(root.join("tool"), exec.clone()).unwrap();
        std::fs::set_permissions(root.join("two words"), exec).unwrap();
        std::os::unix::fs::symlink(root.join("tool"), root.join("alias")).unwrap();
        let mut got = commands_in(&root);
        got.sort();
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(got, vec!["alias".to_string(), "tool".to_string()]);
    }

    #[tokio::test(start_paused = true)]
    async fn detached_work_finishes_after_its_caller_gives_up() {
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = Arc::clone(&done);
        let got = within_deadline(
            detached(
                async move {
                    tokio::time::sleep(LIST_TIMEOUT * 2).await;
                    flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                },
                |_| {},
            ),
            || {},
        )
        .await;
        assert!(got.is_err());
        tokio::time::sleep(LIST_TIMEOUT * 2).await;
        assert!(done.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn program_name_needs_a_windows_program_extension() {
        assert_eq!(program_name("git.exe"), Some("git".into()));
        assert_eq!(program_name("Setup.CMD"), Some("Setup".into()));
        assert_eq!(program_name("readme.txt"), None);
        assert_eq!(program_name("noext"), None);
    }

    #[test]
    fn local_command_dirs_adds_home_bins_once() {
        let home = Path::new("/home/u");
        let path = std::env::join_paths(["/a", "/home/u/.local/bin"]).unwrap();
        let got = local_command_dirs(Some(path), Some(home.into()));
        assert_eq!(got[0], Path::new("/a"));
        assert_eq!(got[1], home.join(".local/bin"));
        assert_eq!(got[2], home.join("bin"));
        assert_eq!(
            got.iter()
                .filter(|d| **d == home.join(".local/bin"))
                .count(),
            1
        );
    }

    #[test]
    fn distinct_dirs_lists_each_real_folder_once() {
        let got = distinct_dirs(vec![
            Some("/usr/bin".into()),
            None,
            Some("/usr/sbin".into()),
            Some("/usr/bin".into()),
        ]);
        assert_eq!(got, vec!["/usr/bin", "/usr/sbin"]);
    }

    #[test]
    fn command_names_sorts_and_dedupes() {
        let got = command_names(vec![
            vec!["zip".into(), "cat".into()],
            vec!["cat".into(), "bad\u{7}".into(), "awk".into()],
        ]);
        assert_eq!(got, vec!["awk", "cat", "zip"]);
    }

    #[test]
    fn command_names_drops_names_that_need_shell_quoting() {
        let got = command_names(vec![vec![
            "zztool;id".into(),
            "a$(b)".into(),
            "x|y".into(),
            "q'".into(),
            "[".into(),
            "g++".into(),
            "python3.12".into(),
            "x86_64-linux-gnu-gcc".into(),
        ]]);
        assert_eq!(got, vec!["g++", "python3.12", "x86_64-linux-gnu-gcc"]);
    }

    /// Confirms a session channel only once `gate` opens; says when the client closes one.
    struct SlowServer {
        gate: Arc<tokio::sync::Notify>,
        closed: Arc<tokio::sync::Notify>,
    }
    impl russh::server::Handler for SlowServer {
        type Error = russh::Error;
        async fn auth_none(&mut self, _: &str) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }
        async fn channel_open_session(
            &mut self,
            channel: russh::Channel<russh::server::Msg>,
            reply: russh::server::ChannelOpenHandle,
            _: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            let gate = Arc::clone(&self.gate);
            tokio::spawn(async move {
                gate.notified().await;
                reply.accept().await;
                // Kept open from this side: only the client closes it.
                std::future::pending::<()>().await;
                drop(channel);
            });
            Ok(())
        }
        async fn channel_close(
            &mut self,
            _: russh::ChannelId,
            _: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            self.closed.notify_one();
            Ok(())
        }
    }

    struct AnyHost;
    impl russh::client::Handler for AnyHost {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _: &russh::keys::PublicKey,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    #[tokio::test]
    async fn a_channel_confirmed_after_its_opener_gave_up_is_closed() {
        let gate = Arc::new(tokio::sync::Notify::new());
        let closed = Arc::new(tokio::sync::Notify::new());
        let server = SlowServer {
            gate: Arc::clone(&gate),
            closed: Arc::clone(&closed),
        };
        let (server_io, client_io) = tokio::io::duplex(1 << 16);
        let mut config = russh::server::Config::default();
        config.keys.push(
            russh::keys::PrivateKey::random(&mut rand10::rng(), russh::keys::Algorithm::Ed25519)
                .unwrap(),
        );
        tokio::spawn(async move {
            if let Ok(running) =
                russh::server::run_stream(Arc::new(config), server_io, server).await
            {
                let _ = running.await;
            }
        });
        let mut client = russh::client::connect_stream(
            Arc::new(russh::client::Config::default()),
            client_io,
            AnyHost,
        )
        .await
        .unwrap();
        assert!(client.authenticate_none("u").await.unwrap().success());
        let gave_up = tokio::time::timeout(
            std::time::Duration::from_millis(50),
            client.channel_open_session(),
        )
        .await;
        assert!(gave_up.is_err());
        gate.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(5), closed.notified())
            .await
            .expect("the late channel was left open");
    }

    #[tokio::test(start_paused = true)]
    async fn closing_a_pane_stops_its_pending_open() {
        let shell = Arc::new(ShellSftp::default());
        let s = Arc::clone(&shell);
        let start = tokio::time::Instant::now();
        let open = tokio::spawn(async move {
            detached::<()>(std::future::pending(), |task| s.track("s1", task)).await
        });
        tokio::task::yield_now().await;
        // Another pane's open, and a listing's deadline (`forget`), leave it running.
        shell.close("s2");
        shell.forget("s1");
        tokio::task::yield_now().await;
        assert!(!open.is_finished());
        shell.close("s1");
        assert!(open.await.unwrap().is_err());
        assert_eq!(start.elapsed(), std::time::Duration::ZERO);
    }

    #[tokio::test(start_paused = true)]
    async fn detached_work_gives_up_after_a_minute() {
        let start = tokio::time::Instant::now();
        let got: Result<(), String> = detached(std::future::pending(), |_| {}).await;
        assert!(got.is_err());
        assert_eq!(start.elapsed(), OPEN_CAP);
    }

    #[tokio::test]
    async fn remote_commands_fails_once_the_channel_is_gone() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut server, client) = tokio::io::duplex(1 << 16);
        // Answers the client's init with version 3, then ends the subsystem.
        tokio::spawn(async move {
            let len = server.read_u32().await.unwrap();
            let mut init = vec![0; len as usize];
            server.read_exact(&mut init).await.unwrap();
            server
                .write_all(&[0, 0, 0, 5, 2, 0, 0, 0, 3])
                .await
                .unwrap();
        });
        let sftp = russh_sftp::client::SftpSession::new(client).await.unwrap();
        assert!(remote_commands(&sftp).await.is_err());
    }
}
