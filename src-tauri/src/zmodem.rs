//! ZMODEM file transfers inside a terminal: the other side runs `sz` (files come here) or `rz`
//! (files go there). The terminal's read loop passes its raw output through a [`Gate`], which
//! spots the start of a transfer and hands the bytes after it to a transfer task; the web side
//! asks where to save, or which files to send, and shows progress.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::sync::{oneshot, Notify};
use zmodem2::{Action, Event, FileInfo, Position};

/// Which way files go, seen from this app.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    /// The other side runs `sz`: its files are saved here.
    Receive,
    /// The other side runs `rz`: files from here go to it.
    Send,
}

/// A hex header's start (`**`, ZDLE, `B`) and its type's first digit: `00` is ZRQINIT (`sz`
/// starting), `01` is ZRINIT (`rz` starting).
const HEADER: &[u8] = b"**\x18B0";

/// What lrzsz sends to stop the other end: ten CANs, then backspaces over them.
const CANCEL: [u8; 20] = [
    0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8,
];

/// With no input this long, the protocol is told to retry.
const IDLE: Duration = Duration::from_secs(10);
/// Retries in a row before the transfer is given up.
const MAX_TIMEOUTS: u32 = 6;
/// How long the user has to choose a folder or files.
const ANSWER_WAIT: Duration = Duration::from_secs(120);
/// Progress goes to the web side at most this often.
const PROGRESS_EVERY: Duration = Duration::from_millis(200);
/// ZMODEM sizes and offsets are 32-bit.
const MAX_SIZE: u64 = u32::MAX as u64;

/// Where a transfer starts in a chunk of output.
#[derive(Debug, PartialEq)]
pub struct Found {
    /// Bytes of the header that came in an earlier chunk.
    pub carried: Vec<u8>,
    /// Where the transfer's bytes begin in this chunk; the bytes before it are output.
    pub start: usize,
    pub direction: Direction,
}

/// Finds a transfer's start in a terminal's output, also when it's split between reads.
#[derive(Default)]
pub struct Detector {
    tail: Vec<u8>,
}

impl Detector {
    pub fn find(&mut self, chunk: &[u8]) -> Option<Found> {
        let mut seen = std::mem::take(&mut self.tail);
        let carried = seen.len();
        seen.extend_from_slice(chunk);
        let at = seen
            .windows(HEADER.len() + 1)
            .position(|w| w.starts_with(HEADER) && matches!(w[HEADER.len()], b'0' | b'1'));
        let Some(at) = at else {
            self.tail = seen[seen.len().saturating_sub(HEADER.len())..].to_vec();
            return None;
        };
        let direction = if seen[at + HEADER.len()] == b'0' {
            Direction::Receive
        } else {
            Direction::Send
        };
        Some(Found {
            carried: seen[at.min(carried)..carried].to_vec(),
            start: at.saturating_sub(carried),
            direction,
        })
    }
}

/// Sits in a terminal's read loop: shows output, and sends a transfer's bytes to its task.
#[derive(Default)]
pub struct Gate {
    detector: Detector,
    feed: Option<UnboundedSender<Vec<u8>>>,
}

impl Gate {
    /// The part of `chunk` to show in the terminal. A transfer starting in it is begun with
    /// `start`, which returns where its bytes go; once that task ends, output shows again.
    pub fn route<'a>(
        &mut self,
        chunk: &'a [u8],
        start: impl FnOnce(Direction) -> UnboundedSender<Vec<u8>>,
    ) -> &'a [u8] {
        if let Some(feed) = &self.feed {
            if feed.send(chunk.to_vec()).is_ok() {
                return &[];
            }
            self.feed = None;
        }
        let Some(found) = self.detector.find(chunk) else {
            return chunk;
        };
        let feed = start(found.direction);
        let mut first = found.carried;
        first.extend_from_slice(&chunk[found.start..]);
        let _ = feed.send(first);
        self.feed = Some(feed);
        &chunk[..found.start]
    }
}

/// A received file's path in `dir`: only its last name part (a hostile sender could name
/// `../../.bashrc`), without characters a file system would read as more than a name, and
/// never over an existing file.
pub fn create_unique(dir: &Path, raw: &[u8]) -> std::io::Result<(PathBuf, std::fs::File)> {
    let name = String::from_utf8_lossy(raw);
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let base: String = base
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let base = match base.trim() {
        "" | "." | ".." => "file".to_string(),
        b => b.to_string(),
    };
    let (stem, ext) = match base.rfind('.') {
        Some(i) if i > 0 => base.split_at(i),
        _ => (base.as_str(), ""),
    };
    for n in 0u32.. {
        let file = if n == 0 {
            base.clone()
        } else {
            format!("{stem} ({n}){ext}")
        };
        let path = dir.join(file);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(f) => return Ok((path, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

/// What a transfer tells the web side, besides the offer.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Report {
    Progress {
        file: String,
        done: u64,
        total: Option<u64>,
    },
    Done {
        files: Vec<String>,
    },
    Failed {
        error: String,
    },
}

/// A transfer's connection: bytes from the other side, bytes to it, and the user's Cancel.
pub struct Link {
    pub wire_in: UnboundedReceiver<Vec<u8>>,
    pub wire_out: mpsc::Sender<Vec<u8>>,
    pub cancel: Arc<Notify>,
}

enum Wake {
    Input(Vec<u8>),
    Cancel,
    Timeout,
    Closed,
    /// The user's folder, or `None`: declined, or not chosen in time.
    Folder(Option<PathBuf>),
}

/// A folder being chosen, and until when.
type Asking = Option<(oneshot::Receiver<Answer>, tokio::time::Instant)>;

async fn wait(link: &mut Link, asking: &mut Asking) -> Wake {
    let waiting = asking.is_some();
    let folder = async {
        let Some((answer, until)) = asking.as_mut() else {
            return std::future::pending().await;
        };
        let answer = tokio::time::timeout_at(*until, answer).await;
        answer
            .ok()
            .and_then(Result::ok)
            .flatten()
            .and_then(|paths| paths.into_iter().next())
    };
    tokio::select! {
        bytes = link.wire_in.recv() => bytes.map_or(Wake::Closed, Wake::Input),
        _ = link.cancel.notified() => Wake::Cancel,
        folder = folder, if waiting => Wake::Folder(folder),
        _ = tokio::time::sleep(IDLE) => Wake::Timeout,
    }
}

/// Where received files go: chosen already, or still being chosen.
pub enum Folder {
    Chosen(PathBuf),
    Asked(oneshot::Receiver<Answer>),
}

const CLOSED: &str = "The connection closed";
const CANCELLED: &str = "The transfer was cancelled";
const DECLINED: &str = "No files were chosen";
const SILENT: &str = "The other side stopped answering";

fn protocol(e: zmodem2::Error) -> String {
    format!("Transfer failed: {e:?}")
}

/// Reports progress at most every [`PROGRESS_EVERY`], and always at a file's end.
struct Pace(Option<Instant>);

impl Pace {
    fn due(&mut self, last: bool) -> bool {
        let now = Instant::now();
        let due = last
            || self
                .0
                .is_none_or(|at| now.duration_since(at) >= PROGRESS_EVERY);
        if due {
            self.0 = Some(now);
        }
        due
    }
}

/// Receives the other side's files into `folder`; the names saved. A file cut short is
/// removed. The handshake goes ahead while the folder is chosen: the first file waits.
pub async fn receive(
    folder: Folder,
    link: &mut Link,
    report: &mut (impl FnMut(Report) + Send),
) -> Result<Vec<String>, String> {
    let mut current: Option<(PathBuf, std::fs::File, u64, Option<u64>)> = None;
    let got = receive_into(folder, link, report, &mut current).await;
    if got.is_err() {
        if let Some((path, file, ..)) = current.take() {
            drop(file);
            let _ = std::fs::remove_file(path);
        }
    }
    got
}

async fn receive_into(
    folder: Folder,
    link: &mut Link,
    report: &mut (impl FnMut(Report) + Send),
    current: &mut Option<(PathBuf, std::fs::File, u64, Option<u64>)>,
) -> Result<Vec<String>, String> {
    let name = |path: &Path| {
        path.file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    };
    let mut rx = zmodem2::Receiver::with_flow_control(0, true).map_err(protocol)?;
    rx.set_manual_file_accept(true);
    let (mut dir, mut asking): (Option<PathBuf>, Asking) = match folder {
        Folder::Chosen(dir) => (Some(dir), None),
        Folder::Asked(answer) => (
            None,
            Some((answer, tokio::time::Instant::now() + ANSWER_WAIT)),
        ),
    };
    // A file announced and waiting for its folder: its name and size.
    let mut offered: Option<(Vec<u8>, Option<u64>)> = None;
    let mut input = Vec::new();
    let mut saved = Vec::new();
    let mut timeouts = 0;
    let mut finished = false;
    let mut pace = Pace(None);
    loop {
        match rx.poll() {
            Action::WriteWire(bytes) => {
                let n = bytes.len();
                link.wire_out
                    .send(bytes.to_vec())
                    .await
                    .map_err(|_| CLOSED)?;
                rx.wire_written(n);
            }
            Action::WriteFile(bytes) => {
                let n = bytes.len();
                timeouts = 0;
                let (path, file, done, total) =
                    current.as_mut().ok_or("Data came before a file")?;
                file.write_all(bytes).map_err(|e| e.to_string())?;
                *done += n as u64;
                if pace.due(false) {
                    report(Report::Progress {
                        file: name(path),
                        done: *done,
                        total: *total,
                    });
                }
                rx.file_written(n).map_err(protocol)?;
            }
            Action::Event(Event::FileStarted(info)) => {
                timeouts = 0;
                offered = Some((info.name.to_vec(), info.size.map(|s| u64::from(s.get()))));
            }
            Action::Event(Event::FileCompleted) => {
                timeouts = 0;
                if let Some((path, file, done, total)) = current.take() {
                    file.sync_all().map_err(|e| e.to_string())?;
                    if pace.due(true) {
                        report(Report::Progress {
                            file: name(&path),
                            done,
                            total,
                        });
                    }
                    saved.push(name(&path));
                }
            }
            // Its last reply may still be queued: done once nothing is left to write.
            Action::Event(Event::SessionCompleted) => finished = true,
            Action::Event(Event::Aborted) => return Err(CANCELLED.into()),
            Action::Idle if finished => return Ok(saved),
            Action::Idle => {
                if let (Some(dir), Some((raw, total))) = (&dir, &offered) {
                    let (path, file) = create_unique(dir, raw).map_err(|e| e.to_string())?;
                    report(Report::Progress {
                        file: name(&path),
                        done: 0,
                        total: *total,
                    });
                    *current = Some((path, file, 0, *total));
                    offered = None;
                    rx.accept_file_at(0).map_err(protocol)?;
                    continue;
                }
                if !input.is_empty() {
                    let n = rx.submit_wire(&input).map_err(protocol)?;
                    input.drain(..n);
                    // Bytes alone aren't progress: a shell echoing junk would keep this going.
                    if n > 0 {
                        continue;
                    }
                }
                match wait(link, &mut asking).await {
                    Wake::Input(bytes) => input.extend(bytes),
                    Wake::Cancel => rx.abort().map_err(protocol)?,
                    Wake::Folder(Some(chosen)) => {
                        asking = None;
                        dir = Some(chosen);
                    }
                    Wake::Folder(None) => {
                        asking = None;
                        rx.abort().map_err(protocol)?;
                    }
                    // While the user chooses, `sz` repeats its offer; that's no reason to stop.
                    Wake::Timeout if asking.is_some() => {}
                    Wake::Timeout => {
                        timeouts += 1;
                        if timeouts > MAX_TIMEOUTS {
                            return Err(SILENT.into());
                        }
                        rx.timeout().map_err(protocol)?;
                    }
                    Wake::Closed => return Err(CLOSED.into()),
                }
            }
            _ => {}
        }
    }
}

/// Sends `files` to the other side; the names sent.
pub async fn send(
    files: &[PathBuf],
    link: &mut Link,
    report: &mut (impl FnMut(Report) + Send),
) -> Result<Vec<String>, String> {
    let mut queue = Vec::new();
    for path in files {
        let size = std::fs::metadata(path)
            .map_err(|e| format!("{}: {e}", path.display()))?
            .len();
        if size > MAX_SIZE {
            return Err(format!(
                "{} is over 4 GB, more than ZMODEM can send",
                path.display()
            ));
        }
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        queue.push((path.clone(), name, size));
    }
    queue.reverse();
    let Some((path, name, size)) = queue.pop() else {
        return Err("No files to send".into());
    };
    let mut tx = zmodem2::Sender::new().map_err(protocol)?;
    // SSH and a PTY are reliable and push back on their own: no pause for acks.
    tx.set_streaming_window(usize::MAX);
    let open =
        |path: &Path| std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()));
    tx.start_file(FileInfo::new(
        name.as_bytes(),
        Some(Position::new(size as u32)),
    ))
    .map_err(protocol)?;
    let mut current = (open(&path)?, name, size);
    let mut sent = Vec::new();
    let mut input = Vec::new();
    let mut finished = false;
    let mut buf = Vec::new();
    let mut timeouts = 0;
    let mut pace = Pace(None);
    loop {
        match tx.poll() {
            Action::WriteWire(bytes) => {
                let n = bytes.len();
                link.wire_out
                    .send(bytes.to_vec())
                    .await
                    .map_err(|_| CLOSED)?;
                tx.wire_written(n);
            }
            Action::ReadFile { offset, max_len } => {
                timeouts = 0;
                let (file, name, size) = &mut current;
                buf.resize(max_len, 0);
                file.seek(SeekFrom::Start(u64::from(offset.get())))
                    .map_err(|e| e.to_string())?;
                let n = file.read(&mut buf).map_err(|e| e.to_string())?;
                let done = u64::from(offset.get()) + n as u64;
                if pace.due(false) {
                    report(Report::Progress {
                        file: name.clone(),
                        done,
                        total: Some(*size),
                    });
                }
                tx.submit_file(&buf[..n]).map_err(protocol)?;
            }
            Action::Event(Event::FileCompleted) => {
                timeouts = 0;
                let (_, name, size) = &current;
                if pace.due(true) {
                    report(Report::Progress {
                        file: name.clone(),
                        done: *size,
                        total: Some(*size),
                    });
                }
                sent.push(name.clone());
                match queue.pop() {
                    Some((path, name, size)) => {
                        tx.start_file(FileInfo::new(
                            name.as_bytes(),
                            Some(Position::new(size as u32)),
                        ))
                        .map_err(protocol)?;
                        current = (open(&path)?, name, size);
                    }
                    None => tx.finish().map_err(protocol)?,
                }
            }
            Action::Event(Event::SessionCompleted) => finished = true,
            Action::Event(Event::Aborted) => return Err(CANCELLED.into()),
            Action::Idle if finished => return Ok(sent),
            Action::Idle => {
                if !input.is_empty() {
                    let n = tx.submit_wire(&input).map_err(protocol)?;
                    input.drain(..n);
                    if n > 0 {
                        continue;
                    }
                }
                match wait(link, &mut None).await {
                    Wake::Input(bytes) => input.extend(bytes),
                    Wake::Cancel => tx.abort(),
                    Wake::Timeout => {
                        timeouts += 1;
                        if timeouts > MAX_TIMEOUTS {
                            return Err(SILENT.into());
                        }
                        tx.timeout().map_err(protocol)?;
                    }
                    Wake::Closed => return Err(CLOSED.into()),
                    Wake::Folder(_) => {}
                }
            }
            _ => {}
        }
    }
}

/// What the user chose for an offered transfer: a folder for files coming here, or the files
/// to send. `None` turns the transfer down.
pub type Answer = Option<Vec<PathBuf>>;

struct Pending {
    direction: Direction,
    answer: Option<oneshot::Sender<Answer>>,
    cancel: Arc<Notify>,
}

/// Transfers waiting for the user or running, by terminal session id.
#[derive(Default)]
pub struct Transfers {
    active: Mutex<HashMap<String, Pending>>,
}

impl Transfers {
    /// Whether a transfer has the session's line: typing then goes nowhere.
    pub fn busy(&self, session_id: &str) -> bool {
        self.active.lock().is_ok_and(|a| a.contains_key(session_id))
    }

    /// Hands the user's choice to the session's offered transfer.
    pub fn answer(&self, session_id: &str, paths: Answer) -> Result<(), String> {
        let mut active = self.active.lock().map_err(|e| e.to_string())?;
        let pending = active.get_mut(session_id).ok_or("No transfer is waiting")?;
        if let (Direction::Receive, Some(paths)) = (pending.direction, &paths) {
            if paths.len() != 1 {
                return Err("Choose one folder".into());
            }
        }
        let tx = pending.answer.take().ok_or("Already answered")?;
        let _ = tx.send(paths);
        Ok(())
    }

    /// Stops the session's transfer, or turns down one still waiting for an answer.
    pub fn cancel(&self, session_id: &str) {
        if let Ok(mut active) = self.active.lock() {
            if let Some(pending) = active.get_mut(session_id) {
                match pending.answer.take() {
                    Some(tx) => drop(tx.send(None)),
                    None => pending.cancel.notify_one(),
                }
            }
        }
    }

    /// Starts a transfer the other side began. `say` tells the web side (`offer`, then a
    /// `Report` per step); bytes for the other side go to `wire_out`. Returns where the
    /// transfer's incoming bytes go.
    pub fn start(
        self: &Arc<Self>,
        session_id: &str,
        direction: Direction,
        wire_out: mpsc::Sender<Vec<u8>>,
        mut say: impl FnMut(serde_json::Value) + Send + 'static,
    ) -> UnboundedSender<Vec<u8>> {
        let (feed, wire_in) = mpsc::unbounded_channel();
        let (answer_tx, answer_rx) = oneshot::channel();
        let cancel = Arc::new(Notify::new());
        if let Ok(mut active) = self.active.lock() {
            active.insert(
                session_id.to_string(),
                Pending {
                    direction,
                    answer: Some(answer_tx),
                    cancel: Arc::clone(&cancel),
                },
            );
        }
        say(serde_json::json!({ "kind": "offer", "direction": direction }));
        let transfers = Arc::clone(self);
        let session_id = session_id.to_string();
        tauri::async_runtime::spawn(async move {
            let mut link = Link {
                wire_in,
                wire_out,
                cancel,
            };
            let mut tell = |r: Report| say(serde_json::to_value(r).unwrap_or_default());
            let outcome = match direction {
                Direction::Receive => receive(Folder::Asked(answer_rx), &mut link, &mut tell).await,
                Direction::Send => match tokio::time::timeout(ANSWER_WAIT, answer_rx).await {
                    Ok(Ok(Some(paths))) => send(&paths, &mut link, &mut tell).await,
                    _ => Err(DECLINED.into()),
                },
            };
            // Stopped on this side: tell the other side, or `rz` keeps asking and `sz` sending.
            // A Cancel (CANCELLED) already told it, and a closed line can't be told.
            if let Err(e) = &outcome {
                if e != CANCELLED && e != CLOSED {
                    let _ = link.wire_out.send(CANCEL.to_vec()).await;
                }
            }
            if let Ok(mut active) = transfers.active.lock() {
                active.remove(&session_id);
            }
            tell(match outcome {
                Ok(files) => Report::Done { files },
                Err(error) => Report::Failed { error },
            });
        });
        feed
    }
}

/// Starts a transfer on a local shell's terminal; its bytes go to the shell's PTY.
pub fn start_local(
    app: &tauri::AppHandle,
    session_id: &str,
    direction: Direction,
    pty: Arc<Mutex<Box<dyn Write + Send>>>,
) -> UnboundedSender<Vec<u8>> {
    let (wire_out, mut wire) = mpsc::channel::<Vec<u8>>(8);
    // A PTY write blocks while the shell's side is full: its own thread.
    std::thread::spawn(move || {
        while let Some(bytes) = wire.blocking_recv() {
            let Ok(mut pty) = pty.lock() else { break };
            if pty.write_all(&bytes).and_then(|()| pty.flush()).is_err() {
                break;
            }
        }
    });
    start_on(app, session_id, direction, wire_out)
}

/// Starts a transfer on an SSH terminal; its bytes go out through the session's input queue.
pub fn start_ssh(
    app: &tauri::AppHandle,
    session_id: &str,
    direction: Direction,
    input: mpsc::Sender<crate::ssh::SessionCmd>,
) -> UnboundedSender<Vec<u8>> {
    let (wire_out, mut wire) = mpsc::channel::<Vec<u8>>(8);
    tauri::async_runtime::spawn(async move {
        while let Some(bytes) = wire.recv().await {
            if input
                .send(crate::ssh::SessionCmd::Input(bytes))
                .await
                .is_err()
            {
                break;
            }
        }
    });
    start_on(app, session_id, direction, wire_out)
}

fn start_on(
    app: &tauri::AppHandle,
    session_id: &str,
    direction: Direction,
    wire_out: mpsc::Sender<Vec<u8>>,
) -> UnboundedSender<Vec<u8>> {
    use tauri::{Emitter, Manager};
    let transfers = Arc::clone(app.state::<Arc<Transfers>>().inner());
    let app = app.clone();
    let id = session_id.to_string();
    transfers.start(session_id, direction, wire_out, move |mut said| {
        said["sessionId"] = id.clone().into();
        let _ = app.emit("zmodem", said);
    })
}

#[tauri::command]
pub fn zmodem_answer(
    session_id: String,
    paths: Option<Vec<String>>,
    transfers: tauri::State<'_, Arc<Transfers>>,
) -> Result<(), String> {
    transfers.answer(
        &session_id,
        paths.map(|p| p.into_iter().map(PathBuf::from).collect()),
    )
}

#[tauri::command]
pub fn zmodem_cancel(session_id: String, transfers: tauri::State<'_, Arc<Transfers>>) {
    transfers.cancel(&session_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    const SZ_START: &[u8] = b"**\x18B00000000000000\r\x8a\x11";
    const RZ_START: &[u8] = b"**\x18B0100000023be50\r\x8a\x11";

    #[test]
    fn detector_finds_sz_and_rz_starting() {
        let found = Detector::default().find(&[b"rz\r".as_slice(), SZ_START].concat());
        assert_eq!(
            found,
            Some(Found {
                carried: vec![],
                start: 3,
                direction: Direction::Receive
            })
        );
        let found = Detector::default().find(RZ_START).unwrap();
        assert_eq!(found.direction, Direction::Send);
        assert_eq!(Detector::default().find(b"plain ** text B00"), None);
    }

    #[test]
    fn detector_finds_a_start_split_between_reads() {
        let mut detector = Detector::default();
        assert_eq!(detector.find(b"hello **\x18"), None);
        let found = detector.find(b"B00000").unwrap();
        assert_eq!(found.carried, b"**\x18");
        assert_eq!(found.start, 0);
        assert_eq!(found.direction, Direction::Receive);
    }

    #[test]
    fn gate_shows_output_until_a_transfer_and_again_after_it() {
        let mut gate = Gate::default();
        let (feed, mut wire_in) = mpsc::unbounded_channel();
        assert_eq!(gate.route(b"$ ls\r\n", |_| unreachable!()), b"$ ls\r\n");
        let chunk = [b"$ sz a\r\n".as_slice(), SZ_START].concat();
        let shown = gate.route(&chunk, |d| {
            assert_eq!(d, Direction::Receive);
            feed.clone()
        });
        assert_eq!(shown, b"$ sz a\r\n");
        assert_eq!(wire_in.try_recv().unwrap(), SZ_START);
        assert_eq!(gate.route(b"more", |_| unreachable!()), b"");
        assert_eq!(wire_in.try_recv().unwrap(), b"more");
        drop(wire_in);
        assert_eq!(gate.route(b"$ ", |_| unreachable!()), b"$ ");
    }

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("shetu-zmodem-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn received_files_keep_only_their_name_and_never_replace_one() {
        let dir = temp_dir();
        let (path, _) = create_unique(&dir, b"../../.bashrc").unwrap();
        assert_eq!(path, dir.join(".bashrc"));
        let (path, _) = create_unique(&dir, b"C:\\Windows\\a:b.txt").unwrap();
        assert_eq!(path, dir.join("a_b.txt"));
        let (path, _) = create_unique(&dir, b"a_b.txt").unwrap();
        assert_eq!(path, dir.join("a_b (1).txt"));
        let (path, _) = create_unique(&dir, b"..").unwrap();
        assert_eq!(path, dir.join("file"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Plays the other side's `sz`, sending `files` (name, bytes); whether its session ended
    /// cleanly, which needs our closing reply.
    async fn remote_sz(
        files: Vec<(&'static str, Vec<u8>)>,
        to_us: UnboundedSender<Vec<u8>>,
        mut from_us: mpsc::Receiver<Vec<u8>>,
    ) -> bool {
        let mut s = zmodem2::Sender::new().unwrap();
        let mut files = files.into_iter();
        let start = |s: &mut zmodem2::Sender, (name, data): &(&str, Vec<u8>)| {
            s.start_file(FileInfo::new(
                name.as_bytes(),
                Some(Position::new(data.len() as u32)),
            ))
            .unwrap()
        };
        let mut current = files.next().unwrap();
        start(&mut s, &current);
        let mut input = Vec::new();
        loop {
            match s.poll() {
                Action::WriteWire(b) => {
                    let n = b.len();
                    to_us.send(b.to_vec()).unwrap();
                    s.wire_written(n);
                }
                Action::ReadFile { offset, max_len } => {
                    let o = offset.get() as usize;
                    let chunk = current.1[o..(o + max_len).min(current.1.len())].to_vec();
                    s.submit_file(&chunk).unwrap();
                }
                Action::Event(Event::FileCompleted) => match files.next() {
                    Some(next) => {
                        current = next;
                        start(&mut s, &current);
                    }
                    None => s.finish().unwrap(),
                },
                // Reached only once our side's closing reply arrived.
                Action::Event(Event::SessionCompleted) => return true,
                Action::Event(Event::Aborted) => return false,
                Action::Idle => {
                    if !input.is_empty() {
                        let n = s.submit_wire(&input).unwrap();
                        input.drain(..n);
                        if n > 0 {
                            continue;
                        }
                    }
                    match from_us.recv().await {
                        Some(b) => input.extend(b),
                        None => return false,
                    }
                }
                _ => {}
            }
        }
    }

    /// Plays the other side's `rz`; the files it got.
    async fn remote_rz(
        to_us: UnboundedSender<Vec<u8>>,
        mut from_us: mpsc::Receiver<Vec<u8>>,
    ) -> Vec<(String, Vec<u8>)> {
        let mut r = zmodem2::Receiver::new().unwrap();
        let mut got: Vec<(String, Vec<u8>)> = Vec::new();
        let mut input = Vec::new();
        let mut finished = false;
        loop {
            match r.poll() {
                Action::WriteWire(b) => {
                    let n = b.len();
                    to_us.send(b.to_vec()).unwrap();
                    r.wire_written(n);
                }
                Action::WriteFile(b) => {
                    let n = b.len();
                    got.last_mut().unwrap().1.extend_from_slice(b);
                    r.file_written(n).unwrap();
                }
                Action::Event(Event::FileStarted(info)) => {
                    got.push((String::from_utf8_lossy(info.name).into_owned(), Vec::new()))
                }
                Action::Event(Event::SessionCompleted) | Action::Event(Event::Aborted) => {
                    finished = true
                }
                Action::Idle if finished => {
                    // The shell's line stays open after `rz` exits.
                    tokio::spawn(async move { while from_us.recv().await.is_some() {} });
                    return got;
                }
                Action::Idle => {
                    if !input.is_empty() {
                        let n = r.submit_wire(&input).unwrap();
                        input.drain(..n);
                        if n > 0 {
                            continue;
                        }
                    }
                    match from_us.recv().await {
                        Some(b) => input.extend(b),
                        None => return got,
                    }
                }
                _ => {}
            }
        }
    }

    /// Bytes with every value in them, ZMODEM's escaped ones included.
    fn data(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i * 7 % 256) as u8).collect()
    }

    fn link() -> (Link, UnboundedSender<Vec<u8>>, mpsc::Receiver<Vec<u8>>) {
        let (to_us, wire_in) = mpsc::unbounded_channel();
        let (wire_out, from_us) = mpsc::channel(8);
        (
            Link {
                wire_in,
                wire_out,
                cancel: Arc::new(Notify::new()),
            },
            to_us,
            from_us,
        )
    }

    #[tokio::test]
    async fn receives_the_other_sides_files() {
        let dir = temp_dir();
        let (mut link, to_us, from_us) = link();
        let remote = tokio::spawn(remote_sz(
            vec![("a.bin", data(70_000)), ("../b.txt", b"hello".to_vec())],
            to_us,
            from_us,
        ));
        let mut reports = Vec::new();
        let saved = receive(Folder::Chosen(dir.clone()), &mut link, &mut |r| {
            reports.push(r)
        })
        .await
        .unwrap();
        drop(link);
        assert!(remote.await.unwrap());
        assert_eq!(saved, vec!["a.bin", "b.txt"]);
        assert_eq!(std::fs::read(dir.join("a.bin")).unwrap(), data(70_000));
        assert_eq!(std::fs::read(dir.join("b.txt")).unwrap(), b"hello");
        assert!(reports.contains(&Report::Progress {
            file: "a.bin".into(),
            done: 70_000,
            total: Some(70_000)
        }));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn sends_files_to_the_other_side() {
        let dir = temp_dir();
        std::fs::write(dir.join("a.bin"), data(50_000)).unwrap();
        std::fs::write(dir.join("b.txt"), b"hi").unwrap();
        let (mut link, to_us, from_us) = link();
        let remote = tokio::spawn(remote_rz(to_us, from_us));
        let sent = send(
            &[dir.join("a.bin"), dir.join("b.txt")],
            &mut link,
            &mut |_| {},
        )
        .await
        .unwrap();
        drop(link);
        assert_eq!(sent, vec!["a.bin", "b.txt"]);
        let got = remote.await.unwrap();
        assert_eq!(
            got,
            vec![
                ("a.bin".into(), data(50_000)),
                ("b.txt".into(), b"hi".to_vec())
            ]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_cancelled_receive_removes_the_part_file() {
        let dir = temp_dir();
        let (mut link, to_us, from_us) = link();
        let cancel = Arc::clone(&link.cancel);
        // A remote that sends its start and the file header, then stalls.
        let remote = tokio::spawn(async move {
            let mut from_us = from_us;
            let mut s = zmodem2::Sender::new().unwrap();
            s.start_file(FileInfo::new(b"big.bin", Some(Position::new(1 << 20))))
                .unwrap();
            let mut input = Vec::new();
            let mut sent_data = false;
            loop {
                match s.poll() {
                    Action::WriteWire(b) => {
                        let n = b.len();
                        to_us.send(b.to_vec()).unwrap();
                        s.wire_written(n);
                    }
                    Action::ReadFile { max_len, .. } if !sent_data => {
                        sent_data = true;
                        s.submit_file(&vec![1; max_len]).unwrap();
                    }
                    Action::ReadFile { .. } => {
                        // Stalls mid-file until the user's Cancel ends it.
                        cancel.notify_one();
                        while from_us.recv().await.is_some() {}
                        return;
                    }
                    Action::Idle => {
                        if !input.is_empty() {
                            let n = s.submit_wire(&input).unwrap();
                            input.drain(..n);
                            if n > 0 {
                                continue;
                            }
                        }
                        match from_us.recv().await {
                            Some(b) => input.extend(b),
                            None => return,
                        }
                    }
                    _ => {}
                }
            }
        });
        let got = receive(Folder::Chosen(dir.clone()), &mut link, &mut |_| {}).await;
        assert_eq!(got, Err(CANCELLED.into()));
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none());
        drop(link);
        remote.abort();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_declined_offer_sends_the_cancel_sequence() {
        let transfers = Arc::new(Transfers::default());
        let (wire_out, mut from_us) = mpsc::channel(8);
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let feed = transfers.start("s1", Direction::Send, wire_out, move |v| {
            let _ = said_tx.send(v);
        });
        assert!(transfers.busy("s1"));
        feed.send(RZ_START.to_vec()).unwrap();
        assert_eq!(said.recv().await.unwrap()["kind"], "offer");
        transfers.answer("s1", None).unwrap();
        assert_eq!(from_us.recv().await.unwrap(), CANCEL);
        assert_eq!(said.recv().await.unwrap()["kind"], "failed");
        assert!(!transfers.busy("s1"));
    }

    #[tokio::test]
    async fn a_receive_answers_sz_before_the_folder_is_chosen() {
        let transfers = Arc::new(Transfers::default());
        let (wire_out, mut from_us) = mpsc::channel(8);
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let feed = transfers.start("s1", Direction::Receive, wire_out, move |v| {
            let _ = said_tx.send(v);
        });
        feed.send(SZ_START.to_vec()).unwrap();
        assert_eq!(said.recv().await.unwrap()["kind"], "offer");
        // ZRINIT goes out at once: `sz` gives up after about 20 s without it.
        let first = tokio::time::timeout(Duration::from_secs(1), from_us.recv())
            .await
            .expect("no handshake while the folder was being chosen")
            .unwrap();
        assert!(first.starts_with(b"**\x18B01"));
        transfers.answer("s1", None).unwrap();
        let mut out = Vec::new();
        while !out.windows(10).any(|w| w == &CANCEL[..10]) {
            out.extend(from_us.recv().await.unwrap());
        }
        assert_eq!(said.recv().await.unwrap()["kind"], "failed");
        assert!(!transfers.busy("s1"));
    }

    #[tokio::test]
    async fn receives_into_the_folder_chosen_after_the_file_was_offered() {
        let dir = temp_dir();
        let (mut link, to_us, from_us) = link();
        let remote = tokio::spawn(remote_sz(vec![("a.txt", b"late".to_vec())], to_us, from_us));
        let (answer, asked) = oneshot::channel();
        let folder = dir.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = answer.send(Some(vec![folder]));
        });
        let saved = receive(Folder::Asked(asked), &mut link, &mut |_| {})
            .await
            .unwrap();
        drop(link);
        assert!(remote.await.unwrap());
        assert_eq!(saved, vec!["a.txt"]);
        assert_eq!(std::fs::read(dir.join("a.txt")).unwrap(), b"late");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_failed_send_tells_the_other_side_to_stop() {
        let transfers = Arc::new(Transfers::default());
        let (wire_out, mut from_us) = mpsc::channel(8);
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let feed = transfers.start("s1", Direction::Send, wire_out, move |v| {
            let _ = said_tx.send(v);
        });
        feed.send(RZ_START.to_vec()).unwrap();
        assert_eq!(said.recv().await.unwrap()["kind"], "offer");
        transfers
            .answer("s1", Some(vec!["/no/such/file".into()]))
            .unwrap();
        assert_eq!(from_us.recv().await.unwrap(), CANCEL);
        let failed = said.recv().await.unwrap();
        assert_eq!(failed["kind"], "failed");
        assert!(failed["error"].as_str().unwrap().contains("/no/such/file"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_shell_answering_with_junk_doesnt_keep_a_receive_alive() {
        let dir = temp_dir();
        let (mut link, to_us, mut from_us) = link();
        // `sz` is gone: the shell echoes each retry back as junk.
        tokio::spawn(async move {
            while from_us.recv().await.is_some() {
                let _ = to_us.send(b"bash: command not found\r\n$ ".to_vec());
            }
        });
        let got = tokio::time::timeout(
            Duration::from_secs(600),
            receive(Folder::Chosen(dir.clone()), &mut link, &mut |_| {}),
        )
        .await
        .expect("the receive never gave up");
        assert_eq!(got, Err(SILENT.into()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_folder_answer_must_be_one_folder() {
        let transfers = Arc::new(Transfers::default());
        transfers.active.lock().unwrap().insert(
            "s1".into(),
            Pending {
                direction: Direction::Receive,
                answer: Some(oneshot::channel().0),
                cancel: Arc::new(Notify::new()),
            },
        );
        assert!(transfers
            .answer("s1", Some(vec!["/a".into(), "/b".into()]))
            .is_err());
        assert!(transfers.answer("nope", None).is_err());
    }
}
