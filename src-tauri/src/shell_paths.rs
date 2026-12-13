//! Lists the folder a terminal's path argument points into, for the suggestion list. Local panes
//! use the shell process's own folder; SSH panes pass the folder read off the prompt and are
//! listed over SFTP on the terminal's own connection.

use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

const MAX_ENTRIES: usize = 5000;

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

/// SFTP sessions opened on terminals' own SSH connections, by terminal session id.
#[derive(Default)]
pub struct ShellSftp {
    sessions: Mutex<HashMap<String, Arc<russh_sftp::client::SftpSession>>>,
}

impl ShellSftp {
    /// Drops a terminal's SFTP session; it would otherwise keep the connection open.
    pub fn forget(&self, session_id: &str) {
        if let Ok(mut map) = self.sessions.lock() {
            map.remove(session_id);
        }
    }
}

/// The folder of a local pane's shell, only while the shell itself is in the foreground: with
/// another program running (`ssh`, `vim`) its prompt isn't this computer's.
fn local_shell_dir(local: &crate::LocalSessions, session_id: &str) -> Option<String> {
    let map = local.sessions.lock().ok()?;
    let session = map.get(session_id)?;
    let pid = session.child.lock().ok()?.process_id()?;
    #[cfg(unix)]
    {
        let foreground = session.pair.master.process_group_leader()?;
        if foreground as u32 != pid {
            return None;
        }
        process_dir(pid)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        None
    }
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

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn process_dir(_pid: u32) -> Option<String> {
    None
}

async fn terminal_sftp(
    app: &tauri::AppHandle,
    session_id: &str,
) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
    use tauri::Manager;
    let cache = app.state::<ShellSftp>();
    let handle = {
        let ssh = app.state::<crate::ssh::SshSessions>();
        let map = ssh.sessions.lock().map_err(|e| e.to_string())?;
        map.get(session_id).map(|slot| Arc::clone(&slot.handle))
    };
    let Some(handle) = handle else {
        cache.forget(session_id);
        return Err("Not connected".into());
    };
    if let Some(sftp) = cache
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .get(session_id)
    {
        return Ok(Arc::clone(sftp));
    }
    let sftp = Arc::new(crate::sftp::open_sftp_from_handle(&handle).await?);
    cache
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .insert(session_id.to_string(), Arc::clone(&sftp));
    Ok(sftp)
}

async fn list_remote(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
) -> Result<Vec<DirEntry>, String> {
    let read = sftp.read_dir(path).await.map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    for entry in read.take(MAX_ENTRIES) {
        let name = entry.file_name();
        let kind = entry.file_type();
        let dir = if kind.is_symlink() {
            let target = format!("{}/{name}", path.trim_end_matches('/'));
            sftp.metadata(target)
                .await
                .map(|m| m.is_dir())
                .unwrap_or(false)
        } else {
            kind.is_dir()
        };
        entries.push(DirEntry { name, dir });
    }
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
        let base = local_shell_dir(&local, &session_id).ok_or("Shell folder unknown")?;
        let home = std::env::var("HOME").ok();
        let path = resolve(Some(&base), home.as_deref(), &dir).ok_or("Folder unknown")?;
        return tauri::async_runtime::spawn_blocking(move || list_local(Path::new(&path)))
            .await
            .map_err(|e| e.to_string())?;
    }
    let sftp = terminal_sftp(&app, &session_id).await?;
    let needs_home = dir.starts_with('~') || cwd.as_deref().is_some_and(|c| c.starts_with('~'));
    let home = if needs_home {
        sftp.canonicalize(".").await.ok()
    } else {
        None
    };
    let path = resolve(cwd.as_deref(), home.as_deref(), &dir).ok_or("Folder unknown")?;
    let listed = list_remote(&sftp, &path).await;
    if listed.is_err() && sftp.canonicalize(".").await.is_err() {
        // The channel itself is gone, not just this folder: open a new one next time.
        app.state::<ShellSftp>().forget(&session_id);
    }
    listed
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
