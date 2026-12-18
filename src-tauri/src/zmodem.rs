//! ZMODEM file transfers inside a terminal: the other side runs `sz` (files come here) or `rz`
//! (files go there). The terminal's read loop passes its raw output through a [`Gate`], which
//! spots the start of a transfer and hands the bytes after it to a transfer task; the web side
//! asks where to save, or which files to send, and shows progress.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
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
/// A line that takes no bytes for this long is given up.
const STALL: Duration = Duration::from_secs(60);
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
    unique_name(dir, raw, |path| {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
    })
}

/// Tries `place` at each candidate path for `raw` in `dir` (see [`create_unique`]) until one
/// isn't taken.
fn unique_name<T>(
    dir: &Path,
    raw: &[u8],
    mut place: impl FnMut(&Path) -> std::io::Result<T>,
) -> std::io::Result<(PathBuf, T)> {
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
        match place(&path) {
            Ok(placed) => return Ok((path, placed)),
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
        /// Files the other side turned down.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        skipped: Vec<String>,
    },
    Failed {
        error: String,
    },
}

/// A transfer's connection: bytes from the other side, bytes to it, the user's Cancel, and
/// whether the transfer still holds the terminal's line.
pub struct Link {
    pub wire_in: UnboundedReceiver<Vec<u8>>,
    pub wire_out: mpsc::Sender<Vec<u8>>,
    pub cancel: Arc<Notify>,
    pub owns_line: Arc<AtomicBool>,
}

impl Link {
    /// Gives the terminal its line back: output shows and typing goes through again.
    fn release(&mut self) {
        self.owns_line.store(false, Ordering::Relaxed);
        self.wire_in.close();
    }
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

/// The folder the user chose, or `None`: declined, or not chosen by `until`.
async fn chosen_folder(
    answer: &mut oneshot::Receiver<Answer>,
    until: tokio::time::Instant,
) -> Option<PathBuf> {
    let answer = tokio::time::timeout_at(until, answer).await;
    answer
        .ok()
        .and_then(Result::ok)
        .flatten()
        .and_then(|paths| paths.into_iter().next())
}

/// Waits for input, Cancel, the folder, or `retry_at` (when the protocol is told to retry).
async fn wait(link: &mut Link, asking: &mut Asking, retry_at: tokio::time::Instant) -> Wake {
    let waiting = asking.is_some();
    let folder = async {
        let Some((answer, until)) = asking.as_mut() else {
            return std::future::pending().await;
        };
        chosen_folder(answer, *until).await
    };
    tokio::select! {
        bytes = link.wire_in.recv() => bytes.map_or(Wake::Closed, Wake::Input),
        _ = link.cancel.notified() => Wake::Cancel,
        folder = folder, if waiting => Wake::Folder(folder),
        _ = tokio::time::sleep_until(retry_at) => Wake::Timeout,
    }
}

/// Queues bytes for the other side. A line that stops taking them can still be cancelled,
/// ends when the connection closes, and is given up after [`STALL`].
async fn put(link: &Link, bytes: Vec<u8>) -> Result<(), String> {
    // The feed can't be awaited without taking its bytes: checked now and then instead.
    let closed = async {
        while !link.wire_in.is_closed() {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    };
    tokio::select! {
        biased;
        sent = link.wire_out.send(bytes) => sent.map_err(|_| CLOSED.into()),
        _ = link.cancel.notified() => Err(STUCK.into()),
        _ = closed => Err(CLOSED.into()),
        _ = tokio::time::sleep(STALL) => Err(SILENT.into()),
    }
}

/// After a failure on this side, tells the other side to stop, or `rz` keeps asking and `sz`
/// sending. A Cancel the protocol finished already told it, and a closed or stalled line
/// can't be told.
async fn stop_other_side(link: &Link, error: &str) {
    if ![CANCELLED, CLOSED, STUCK].contains(&error) {
        let _ =
            tokio::time::timeout(Duration::from_secs(5), link.wire_out.send(CANCEL.to_vec())).await;
    }
}

/// Where received files go: chosen already, or still being chosen (with files staged in a
/// new folder inside the given one meanwhile).
pub enum Folder {
    Chosen(PathBuf),
    Asked(oneshot::Receiver<Answer>, PathBuf),
}

const CLOSED: &str = "The connection closed";
const CANCELLED: &str = "The transfer was cancelled";
const STUCK: &str = "The transfer was cancelled while the connection was stalled";
const DECLINED: &str = "No files were chosen";
const SILENT: &str = "The other side stopped answering";
const ENDED: &str = "This transfer has ended";

fn protocol(e: zmodem2::Error) -> String {
    format!("Transfer failed: {e:?}")
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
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

type Receiving = Option<(PathBuf, std::fs::File, u64, Option<u64>)>;

/// Receives the other side's files into `folder`; the names saved. A file cut short is
/// removed. While the folder is being chosen the files go to a staging folder, since stock
/// `sz` gives up about a minute after offering a file nobody takes; they move once chosen.
pub async fn receive(
    folder: Folder,
    link: &mut Link,
    report: &mut (impl FnMut(Report) + Send),
) -> Result<Vec<String>, String> {
    let (dir, mut asking, staged) = match folder {
        Folder::Chosen(dir) => (dir, None, false),
        Folder::Asked(answer, root) => {
            let dir = root.join(format!("shetu-zmodem-{}", uuid::Uuid::new_v4()));
            let until = tokio::time::Instant::now() + ANSWER_WAIT;
            (dir, Some((answer, until)), true)
        }
    };
    let mut current = None;
    let mut chosen = None;
    let ready = if staged {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())
    } else {
        Ok(())
    };
    let got = match ready {
        Ok(()) => receive_into(&dir, link, report, &mut current, &mut asking, &mut chosen).await,
        Err(e) => Err(e),
    };
    if let Err(e) = &got {
        if let Some((path, file, ..)) = current.take() {
            drop(file);
            let _ = std::fs::remove_file(path);
        }
        stop_other_side(link, e).await;
    }
    let got = match got {
        Ok(files) if staged => {
            // The protocol is over: the terminal needn't wait for the folder.
            link.release();
            match settle(files, asking, chosen, &link.cancel).await {
                // Received, but not saved where chosen: kept where they are, and said where.
                Err(e) if e != DECLINED && e != CANCELLED => {
                    return Err(format!("{e}. The received files are in {}", dir.display()));
                }
                settled => settled,
            }
        }
        Ok(files) => Ok(files.iter().map(|p| file_name(p)).collect()),
        Err(e) => Err(e),
    };
    if staged {
        let _ = std::fs::remove_dir_all(&dir);
    }
    got
}

/// Moves files received while the folder was being chosen into it, once it's chosen.
async fn settle(
    files: Vec<PathBuf>,
    asking: Asking,
    chosen: Option<PathBuf>,
    cancel: &Notify,
) -> Result<Vec<String>, String> {
    let dir = match (chosen, asking) {
        (Some(dir), _) => Some(dir),
        (None, Some((mut answer, until))) => chosen_folder(&mut answer, until).await,
        (None, None) => None,
    }
    .ok_or(DECLINED)?;
    let mut saved = Vec::new();
    for staged in files {
        let name = file_name(&staged);
        // A hard link never replaces what's there. Across file systems, or where links don't
        // work, the file is copied into the one created for it, so a link swapped in for that
        // path can't redirect the copy.
        if let Ok((path, ())) =
            unique_name(&dir, name.as_bytes(), |p| std::fs::hard_link(&staged, p))
        {
            saved.push(file_name(&path));
            continue;
        }
        let (path, dest) = create_unique(&dir, name.as_bytes()).map_err(|e| e.to_string())?;
        if let Err(e) = copy_into(staged, dest, cancel).await {
            let _ = std::fs::remove_file(&path);
            return Err(e);
        }
        saved.push(file_name(&path));
    }
    Ok(saved)
}

/// Copies a staged file into `dest` and syncs it, off the async workers; Cancel stops it.
async fn copy_into(
    staged: PathBuf,
    mut dest: std::fs::File,
    cancel: &Notify,
) -> Result<(), String> {
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = Arc::clone(&stop);
    let copy = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        let mut from = std::fs::File::open(staged)?;
        let mut buf = vec![0; 1 << 20];
        loop {
            if stopped.load(Ordering::Relaxed) {
                return Err(std::io::Error::other(CANCELLED));
            }
            let n = from.read(&mut buf)?;
            if n == 0 {
                return dest.sync_all();
            }
            dest.write_all(&buf[..n])?;
        }
    });
    tokio::pin!(copy);
    tokio::select! {
        biased;
        _ = cancel.notified() => {
            stop.store(true, Ordering::Relaxed);
            let _ = copy.await;
            Err(CANCELLED.into())
        }
        done = &mut copy => done.map_err(|e| e.to_string())?.map_err(|e| e.to_string()),
    }
}

/// Whether a received file is as long as announced: the protocol only checks its end against
/// what came.
fn whole(path: &Path, done: u64, total: Option<u64>) -> Result<(), String> {
    match total {
        Some(total) if total != done => Err(format!(
            "{} arrived incomplete: {done} of {total} bytes",
            file_name(path)
        )),
        _ => Ok(()),
    }
}

async fn receive_into(
    dir: &Path,
    link: &mut Link,
    report: &mut (impl FnMut(Report) + Send),
    current: &mut Receiving,
    asking: &mut Asking,
    chosen: &mut Option<PathBuf>,
) -> Result<Vec<PathBuf>, String> {
    let mut rx = zmodem2::Receiver::with_flow_control(0, true).map_err(protocol)?;
    let mut input = Vec::new();
    let mut saved = Vec::new();
    let mut timeouts = 0;
    // Pushed back by progress only: a shell's chatter isn't progress.
    let mut retry_at = tokio::time::Instant::now() + IDLE;
    let mut finished = false;
    let mut pace = Pace(None);
    loop {
        match rx.poll() {
            Action::WriteWire(bytes) => {
                let n = bytes.len();
                put(link, bytes.to_vec()).await?;
                rx.wire_written(n);
            }
            Action::WriteFile(bytes) => {
                let n = bytes.len();
                timeouts = 0;
                retry_at = tokio::time::Instant::now() + IDLE;
                let (path, file, done, total) =
                    current.as_mut().ok_or("Data came before a file")?;
                file.write_all(bytes).map_err(|e| e.to_string())?;
                *done += n as u64;
                if pace.due(false) {
                    report(Report::Progress {
                        file: file_name(path),
                        done: *done,
                        total: *total,
                    });
                }
                rx.file_written(n).map_err(protocol)?;
            }
            Action::Event(Event::FileStarted(info)) => {
                timeouts = 0;
                retry_at = tokio::time::Instant::now() + IDLE;
                let total = info.size.map(|s| u64::from(s.get()));
                let (path, file) = create_unique(dir, info.name).map_err(|e| e.to_string())?;
                report(Report::Progress {
                    file: file_name(&path),
                    done: 0,
                    total,
                });
                *current = Some((path, file, 0, total));
            }
            Action::Event(Event::FileCompleted) => {
                timeouts = 0;
                retry_at = tokio::time::Instant::now() + IDLE;
                if let Some((path, file, done, total)) = current.as_ref() {
                    whole(path, *done, *total)?;
                    file.sync_all().map_err(|e| e.to_string())?;
                }
                if let Some((path, _, done, total)) = current.take() {
                    if pace.due(true) {
                        report(Report::Progress {
                            file: file_name(&path),
                            done,
                            total,
                        });
                    }
                    saved.push(path);
                }
            }
            // Its last reply may still be queued: done once nothing is left to write.
            Action::Event(Event::SessionCompleted) => finished = true,
            Action::Event(Event::Aborted) => return Err(CANCELLED.into()),
            Action::Idle if finished => return Ok(saved),
            Action::Idle => {
                if !input.is_empty() {
                    let n = rx.submit_wire(&input).map_err(protocol)?;
                    input.drain(..n);
                    if n > 0 {
                        continue;
                    }
                }
                match wait(link, asking, retry_at).await {
                    Wake::Input(bytes) => input.extend(bytes),
                    Wake::Cancel => rx.abort().map_err(protocol)?,
                    Wake::Folder(Some(dir)) => {
                        *asking = None;
                        *chosen = Some(dir);
                    }
                    Wake::Folder(None) => {
                        *asking = None;
                        rx.abort().map_err(protocol)?;
                    }
                    Wake::Timeout => {
                        timeouts += 1;
                        if timeouts > MAX_TIMEOUTS {
                            return Err(SILENT.into());
                        }
                        retry_at = tokio::time::Instant::now() + IDLE;
                        rx.timeout().map_err(protocol)?;
                    }
                    Wake::Closed => return Err(CLOSED.into()),
                }
            }
            _ => {}
        }
    }
}

/// Sends `files` to the other side; the names sent, and those the other side skipped.
pub async fn send(
    files: &[PathBuf],
    link: &mut Link,
    report: &mut (impl FnMut(Report) + Send),
) -> Result<(Vec<String>, Vec<String>), String> {
    let got = send_files(files, link, report).await;
    if let Err(e) = &got {
        stop_other_side(link, e).await;
    }
    got
}

async fn send_files(
    files: &[PathBuf],
    link: &mut Link,
    report: &mut (impl FnMut(Report) + Send),
) -> Result<(Vec<String>, Vec<String>), String> {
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
        queue.push((path.clone(), file_name(path), size));
    }
    queue.reverse();
    let Some((path, name, size)) = queue.pop() else {
        return Err("No files to send".into());
    };
    let mut tx = zmodem2::Sender::new().map_err(protocol)?;
    // SSH and a PTY are reliable and push back on their own: no pause for acks.
    tx.set_streaming_window(usize::MAX);
    // What `rz` said while the files were chosen was dropped: ask it again.
    tx.timeout().map_err(protocol)?;
    let open =
        |path: &Path| std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()));
    tx.start_file(FileInfo::new(
        name.as_bytes(),
        Some(Position::new(size as u32)),
    ))
    .map_err(protocol)?;
    // The open file, its name and size, and how far it was read.
    let mut current = (open(&path)?, name, size, 0u64);
    let mut sent = Vec::new();
    let mut skipped = Vec::new();
    let mut input = Vec::new();
    let mut finished = false;
    let mut buf = Vec::new();
    let mut timeouts = 0;
    let mut retry_at = tokio::time::Instant::now() + IDLE;
    let mut pace = Pace(None);
    loop {
        match tx.poll() {
            Action::WriteWire(bytes) => {
                let n = bytes.len();
                put(link, bytes.to_vec()).await?;
                tx.wire_written(n);
            }
            Action::ReadFile { offset, max_len } => {
                timeouts = 0;
                retry_at = tokio::time::Instant::now() + IDLE;
                let (file, name, size, read_to) = &mut current;
                buf.resize(max_len, 0);
                file.seek(SeekFrom::Start(u64::from(offset.get())))
                    .map_err(|e| e.to_string())?;
                let n = file.read(&mut buf).map_err(|e| e.to_string())?;
                let done = u64::from(offset.get()) + n as u64;
                *read_to = (*read_to).max(done);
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
                retry_at = tokio::time::Instant::now() + IDLE;
                let (_, name, size, read_to) = &current;
                // A file the other side skips (ZSKIP) ends too, without being read.
                if read_to < size {
                    skipped.push(name.clone());
                } else {
                    if pace.due(true) {
                        report(Report::Progress {
                            file: name.clone(),
                            done: *size,
                            total: Some(*size),
                        });
                    }
                    sent.push(name.clone());
                }
                match queue.pop() {
                    Some((path, name, size)) => {
                        tx.start_file(FileInfo::new(
                            name.as_bytes(),
                            Some(Position::new(size as u32)),
                        ))
                        .map_err(protocol)?;
                        current = (open(&path)?, name, size, 0);
                    }
                    None => tx.finish().map_err(protocol)?,
                }
            }
            Action::Event(Event::SessionCompleted) => finished = true,
            Action::Event(Event::Aborted) => return Err(CANCELLED.into()),
            Action::Idle if finished => return Ok((sent, skipped)),
            Action::Idle => {
                if !input.is_empty() {
                    let n = tx.submit_wire(&input).map_err(protocol)?;
                    input.drain(..n);
                    if n > 0 {
                        continue;
                    }
                }
                match wait(link, &mut None, retry_at).await {
                    Wake::Input(bytes) => input.extend(bytes),
                    Wake::Cancel => tx.abort(),
                    Wake::Timeout => {
                        timeouts += 1;
                        if timeouts > MAX_TIMEOUTS {
                            return Err(SILENT.into());
                        }
                        retry_at = tokio::time::Instant::now() + IDLE;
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

/// Waits for the files to send. Meanwhile `rz` repeats its start; those bytes are dropped
/// (the sender asks again), so they can't pile up.
async fn choose(
    link: &mut Link,
    mut answer: oneshot::Receiver<Answer>,
) -> Result<Vec<PathBuf>, String> {
    let until = tokio::time::sleep(ANSWER_WAIT);
    tokio::pin!(until);
    loop {
        tokio::select! {
            got = &mut answer => return got.ok().flatten().ok_or_else(|| DECLINED.into()),
            bytes = link.wire_in.recv() => if bytes.is_none() {
                return Err(CLOSED.into());
            },
            _ = &mut until => return Err(DECLINED.into()),
        }
    }
}

/// What the user chose for an offered transfer: a folder for files coming here, or the files
/// to send. `None` turns the transfer down.
pub type Answer = Option<Vec<PathBuf>>;

struct Pending {
    /// The terminal it runs in.
    session_id: String,
    direction: Direction,
    answer: Option<oneshot::Sender<Answer>>,
    cancel: Arc<Notify>,
    owns_line: Arc<AtomicBool>,
}

/// Transfers waiting for the user or running, by id. A terminal can have several: one
/// holding its line, and earlier ones whose files wait for a folder.
#[derive(Default)]
pub struct Transfers {
    active: Mutex<HashMap<u64, Pending>>,
    last_id: std::sync::atomic::AtomicU64,
}

impl Transfers {
    /// Whether a transfer has the session's line: typing then goes nowhere.
    pub fn busy(&self, session_id: &str) -> bool {
        self.active.lock().is_ok_and(|a| {
            a.values()
                .any(|p| p.session_id == session_id && p.owns_line.load(Ordering::Relaxed))
        })
    }

    /// Hands the user's choice to the session's offered transfer `id`.
    pub fn answer(&self, session_id: &str, id: u64, paths: Answer) -> Result<(), String> {
        let mut active = self.active.lock().map_err(|e| e.to_string())?;
        let pending = active
            .get_mut(&id)
            .filter(|p| p.session_id == session_id)
            .ok_or(ENDED)?;
        if let (Direction::Receive, Some(paths)) = (pending.direction, &paths) {
            if paths.len() != 1 {
                return Err("Choose one folder".into());
            }
        }
        let tx = pending.answer.take().ok_or("Already answered")?;
        tx.send(paths).map_err(|_| ENDED.into())
    }

    /// Stops the session's transfer `id`, or turns it down while it waits for an answer.
    pub fn cancel(&self, session_id: &str, id: u64) {
        if let Ok(mut active) = self.active.lock() {
            if let Some(pending) = active.get_mut(&id).filter(|p| p.session_id == session_id) {
                if let Some(tx) = pending.answer.take() {
                    let _ = tx.send(None);
                }
                // Also while still unanswered: a receive may be stuck writing meanwhile.
                pending.cancel.notify_one();
            }
        }
    }

    /// Starts a transfer the other side began. `say` tells the web side (`offer`, then a
    /// `Report` per step, each with the transfer's id); bytes for the other side go to
    /// `wire_out`. Returns where the transfer's incoming bytes go.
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
        let owns_line = Arc::new(AtomicBool::new(true));
        let id = 1 + self
            .last_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Ok(mut active) = self.active.lock() {
            active.insert(
                id,
                Pending {
                    session_id: session_id.to_string(),
                    direction,
                    answer: Some(answer_tx),
                    cancel: Arc::clone(&cancel),
                    owns_line: Arc::clone(&owns_line),
                },
            );
        }
        let mut say = move |mut said: serde_json::Value| {
            said["transfer"] = id.into();
            say(said)
        };
        say(serde_json::json!({ "kind": "offer", "direction": direction }));
        let transfers = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut link = Link {
                wire_in,
                wire_out,
                cancel,
                owns_line,
            };
            let mut tell = |r: Report| say(serde_json::to_value(r).unwrap_or_default());
            let outcome = match direction {
                // The cache folder rather than the temp one: that can be in memory.
                Direction::Receive => receive(
                    Folder::Asked(
                        answer_rx,
                        dirs::cache_dir().unwrap_or_else(std::env::temp_dir),
                    ),
                    &mut link,
                    &mut tell,
                )
                .await
                .map(|files| (files, Vec::new())),
                Direction::Send => match choose(&mut link, answer_rx).await {
                    Ok(paths) => send(&paths, &mut link, &mut tell).await,
                    Err(e) => {
                        stop_other_side(&link, &e).await;
                        Err(e)
                    }
                },
            };
            if let Ok(mut active) = transfers.active.lock() {
                active.remove(&id);
            }
            tell(match outcome {
                Ok((files, skipped)) => Report::Done { files, skipped },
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
    transfer: u64,
    paths: Option<Vec<String>>,
    transfers: tauri::State<'_, Arc<Transfers>>,
) -> Result<(), String> {
    transfers.answer(
        &session_id,
        transfer,
        paths.map(|p| p.into_iter().map(PathBuf::from).collect()),
    )
}

#[tauri::command]
pub fn zmodem_cancel(
    session_id: String,
    transfer: u64,
    transfers: tauri::State<'_, Arc<Transfers>>,
) {
    transfers.cancel(&session_id, transfer);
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

    /// Plays the other side's `rz`, turning down the files named in `skip`; the files it got.
    async fn remote_rz(
        to_us: UnboundedSender<Vec<u8>>,
        mut from_us: mpsc::Receiver<Vec<u8>>,
        skip: &'static [&'static str],
    ) -> Vec<(String, Vec<u8>)> {
        let mut r = zmodem2::Receiver::new().unwrap();
        r.set_manual_file_accept(true);
        let mut decide = None;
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
                    let name = String::from_utf8_lossy(info.name).into_owned();
                    decide = Some(skip.contains(&name.as_str()));
                    if !skip.contains(&name.as_str()) {
                        got.push((name, Vec::new()));
                    }
                }
                Action::Event(Event::SessionCompleted) | Action::Event(Event::Aborted) => {
                    finished = true
                }
                Action::Idle if finished => {
                    // The shell's line stays open after `rz` exits.
                    tokio::spawn(async move { while from_us.recv().await.is_some() {} });
                    return got;
                }
                Action::Idle if decide.is_some() => match decide.take() {
                    Some(true) => r.skip_file().unwrap(),
                    _ => r.accept_file_at(0).unwrap(),
                },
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
                owns_line: Arc::new(AtomicBool::new(true)),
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
        let remote = tokio::spawn(remote_rz(to_us, from_us, &[]));
        let sent = send(
            &[dir.join("a.bin"), dir.join("b.txt")],
            &mut link,
            &mut |_| {},
        )
        .await
        .unwrap();
        drop(link);
        assert_eq!(sent, (vec!["a.bin".into(), "b.txt".into()], vec![]));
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
        let offer = said.recv().await.unwrap();
        assert_eq!(offer["kind"], "offer");
        let id = offer["transfer"].as_u64().unwrap();
        transfers.answer("s1", id, None).unwrap();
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
        let id = said.recv().await.unwrap()["transfer"].as_u64().unwrap();
        // ZRINIT goes out at once: `sz` gives up after about 20 s without it.
        let first = tokio::time::timeout(Duration::from_secs(1), from_us.recv())
            .await
            .expect("no handshake while the folder was being chosen")
            .unwrap();
        assert!(first.starts_with(b"**\x18B01"));
        transfers.answer("s1", id, None).unwrap();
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
        let saved = receive(
            Folder::Asked(asked, std::env::temp_dir()),
            &mut link,
            &mut |_| {},
        )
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
        let id = said.recv().await.unwrap()["transfer"].as_u64().unwrap();
        transfers
            .answer("s1", id, Some(vec!["/no/such/file".into()]))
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

    /// Real lrzsz, when `ZMODEM_LRZSZ` names the folder holding `sz` and `rz`: runs `prog`
    /// in `dir` with its line joined to a link, like a shell would.
    fn lrzsz(prog: &str, args: &[&str], dir: &Path) -> Option<(Link, tokio::process::Child)> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let bin = PathBuf::from(std::env::var_os("ZMODEM_LRZSZ")?).join(prog);
        let mut child = tokio::process::Command::new(bin)
            .args(args)
            .current_dir(dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let (mut link, to_us, mut from_us) = link();
        let mut out = child.stdout.take().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        tokio::spawn(async move {
            let mut buf = vec![0; 32 * 1024];
            while let Ok(n @ 1..) = out.read(&mut buf).await {
                if to_us.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
        tokio::spawn(async move {
            while let Some(b) = from_us.recv().await {
                if stdin.write_all(&b).await.is_err() {
                    break;
                }
            }
        });
        link.cancel = Arc::new(Notify::new());
        Some((link, child))
    }

    #[tokio::test]
    async fn real_sz_waits_while_the_folder_is_chosen() {
        let (src, dir) = (temp_dir(), temp_dir());
        std::fs::write(src.join("a.bin"), data(300_000)).unwrap();
        let Some((mut link, mut sz)) = lrzsz("sz", &["a.bin"], &src) else {
            return eprintln!("skipped: ZMODEM_LRZSZ not set");
        };
        let (answer, asked) = oneshot::channel();
        let folder = dir.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(70)).await;
            let _ = answer.send(Some(vec![folder]));
        });
        let saved = receive(
            Folder::Asked(asked, std::env::temp_dir()),
            &mut link,
            &mut |_| {},
        )
        .await;
        assert_eq!(saved, Ok(vec!["a.bin".to_string()]));
        assert_eq!(std::fs::read(dir.join("a.bin")).unwrap(), data(300_000));
        assert!(sz.wait().await.unwrap().success());
    }

    #[tokio::test]
    async fn files_sent_before_the_folder_is_chosen_wait_and_then_go_there() {
        let dir = temp_dir();
        std::fs::write(dir.join("a.txt"), b"old").unwrap();
        let (mut link, to_us, from_us) = link();
        let remote = tokio::spawn(remote_sz(
            vec![("a.txt", b"early".to_vec())],
            to_us,
            from_us,
        ));
        let (answer, asked) = oneshot::channel();
        let receiving = tokio::spawn(async move {
            receive(
                Folder::Asked(asked, std::env::temp_dir()),
                &mut link,
                &mut |_| {},
            )
            .await
        });
        // Stock `sz` gives up about a minute after offering a file nobody takes.
        let clean = tokio::time::timeout(Duration::from_secs(5), remote)
            .await
            .expect("sz had to wait for the folder");
        assert!(clean.unwrap());
        answer.send(Some(vec![dir.clone()])).unwrap();
        assert_eq!(receiving.await.unwrap(), Ok(vec!["a (1).txt".to_string()]));
        assert_eq!(std::fs::read(dir.join("a (1).txt")).unwrap(), b"early");
        assert_eq!(std::fs::read(dir.join("a.txt")).unwrap(), b"old");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn output_that_isnt_progress_doesnt_put_off_retries() {
        let dir = temp_dir();
        let (mut link, to_us, mut from_us) = link();
        tokio::spawn(async move { while from_us.recv().await.is_some() {} });
        // A shell printing every second, whatever this side sends.
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if to_us.send(b"tick\r\n".to_vec()).is_err() {
                    break;
                }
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
    fn a_file_shorter_or_longer_than_announced_is_refused() {
        let path = Path::new("/d/a.bin");
        assert!(whole(path, 512, Some(1024)).unwrap_err().contains("a.bin"));
        assert!(whole(path, 2048, Some(1024)).is_err());
        assert_eq!(whole(path, 1024, Some(1024)), Ok(()));
        assert_eq!(whole(path, 7, None), Ok(()));
    }

    #[tokio::test]
    async fn a_receive_that_cant_stage_tells_the_other_side_to_stop() {
        let dir = temp_dir();
        let blocked = dir.join("a-file");
        std::fs::write(&blocked, b"").unwrap();
        let (mut link, _to_us, mut from_us) = link();
        let (_answer, asked) = oneshot::channel();
        let got = receive(Folder::Asked(asked, blocked), &mut link, &mut |_| {}).await;
        assert!(got.is_err());
        let told = tokio::time::timeout(Duration::from_secs(1), from_us.recv()).await;
        assert_eq!(told, Ok(Some(CANCEL.to_vec())));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_finished_receive_gives_the_line_back_while_the_folder_is_chosen() {
        let dir = temp_dir();
        let transfers = Arc::new(Transfers::default());
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let (feed, from_us) = start_with_events(&transfers, Direction::Receive, &said_tx);
        let (to_us, mut wire) = mpsc::unbounded_channel::<Vec<u8>>();
        let gate_side = feed.clone();
        tokio::spawn(async move {
            while let Some(b) = wire.recv().await {
                if feed.send(b).is_err() {
                    break;
                }
            }
        });
        let remote = tokio::spawn(remote_sz(vec![("a.txt", b"hi".to_vec())], to_us, from_us));
        let id = said.recv().await.unwrap()["transfer"].as_u64().unwrap();
        assert!(remote.await.unwrap());
        // `sz` is done: the shell's prompt and typing go through while the folder is chosen.
        tokio::time::timeout(Duration::from_secs(2), async {
            while transfers.busy("s1") || !gate_side.is_closed() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the transfer kept the line");
        transfers.answer("s1", id, Some(vec![dir.clone()])).unwrap();
        loop {
            let v = said.recv().await.unwrap();
            if v["kind"] != "progress" {
                assert_eq!(v["kind"], "done", "{v}");
                break;
            }
        }
        assert_eq!(std::fs::read(dir.join("a.txt")).unwrap(), b"hi");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_staged_file_copies_into_its_own_file_and_can_be_cancelled() {
        let dir = temp_dir();
        std::fs::write(dir.join("staged"), data(3 << 20)).unwrap();
        let (path, dest) = create_unique(&dir, b"a.bin").unwrap();
        let cancel = Notify::new();
        copy_into(dir.join("staged"), dest, &cancel).await.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), data(3 << 20));
        let (_, dest) = create_unique(&dir, b"b.bin").unwrap();
        cancel.notify_one();
        assert_eq!(
            copy_into(dir.join("staged"), dest, &cancel).await,
            Err(CANCELLED.into())
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn cancel_while_the_folder_is_chosen_stops_a_stalled_receive() {
        let transfers = Arc::new(Transfers::default());
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let (wire_out, _from_us) = mpsc::channel(8);
        for _ in 0..8 {
            wire_out.send(vec![0]).await.unwrap();
        }
        let feed = transfers.start("s1", Direction::Receive, wire_out, move |v| {
            let _ = said_tx.send(v);
        });
        feed.send(SZ_START.to_vec()).unwrap();
        let id = said.recv().await.unwrap()["transfer"].as_u64().unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        transfers.cancel("s1", id);
        let failed = tokio::time::timeout(Duration::from_secs(3), said.recv())
            .await
            .expect("Cancel waited for the stalled line")
            .unwrap();
        assert_eq!(failed["error"], STUCK);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_write_ends_when_the_connection_closes() {
        let (link, to_us, _from_us) = link();
        for _ in 0..8 {
            link.wire_out.send(vec![0]).await.unwrap();
        }
        let closing = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            drop(to_us);
        });
        let got = tokio::time::timeout(Duration::from_secs(5), put(&link, vec![1])).await;
        assert_eq!(got, Ok(Err(CLOSED.into())));
        closing.await.unwrap();
    }

    #[tokio::test]
    async fn files_that_cant_go_to_the_chosen_folder_are_kept_and_found() {
        let (root, dir) = (temp_dir(), temp_dir());
        let not_a_folder = dir.join("a-file");
        std::fs::write(&not_a_folder, b"").unwrap();
        let (mut link, to_us, from_us) = link();
        tokio::spawn(remote_sz(vec![("a.txt", b"keep".to_vec())], to_us, from_us));
        let (answer, asked) = oneshot::channel();
        answer.send(Some(vec![not_a_folder])).unwrap();
        let got = receive(Folder::Asked(asked, root.clone()), &mut link, &mut |_| {}).await;
        let error = got.unwrap_err();
        let staging = std::fs::read_dir(&root)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert!(error.contains(&staging.display().to_string()), "{error}");
        assert_eq!(std::fs::read(staging.join("a.txt")).unwrap(), b"keep");
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_new_transfer_leaves_an_earlier_ones_files_waiting_for_their_folder() {
        let dir = temp_dir();
        let transfers = Arc::new(Transfers::default());
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let (feed, from_us) = start_with_events(&transfers, Direction::Receive, &said_tx);
        let (to_us, mut wire) = mpsc::unbounded_channel::<Vec<u8>>();
        tokio::spawn(async move {
            while let Some(b) = wire.recv().await {
                if feed.send(b).is_err() {
                    break;
                }
            }
        });
        let remote = tokio::spawn(remote_sz(
            vec![("a.txt", b"first".to_vec())],
            to_us,
            from_us,
        ));
        let first = said.recv().await.unwrap()["transfer"].as_u64().unwrap();
        assert!(remote.await.unwrap());
        tokio::time::timeout(Duration::from_secs(2), async {
            while transfers.busy("s1") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        // The shell runs `sz` again before the first folder is chosen.
        let (_second_feed, _second_out) =
            start_with_events(&transfers, Direction::Receive, &said_tx);
        transfers
            .answer("s1", first, Some(vec![dir.clone()]))
            .unwrap();
        loop {
            let v = said.recv().await.unwrap();
            if v["transfer"].as_u64() == Some(first) && v["kind"] != "progress" {
                assert_eq!(v["kind"], "done", "{v}");
                break;
            }
        }
        assert_eq!(std::fs::read(dir.join("a.txt")).unwrap(), b"first");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_folder_answer_must_be_one_folder() {
        let transfers = Arc::new(Transfers::default());
        transfers.active.lock().unwrap().insert(
            1,
            Pending {
                session_id: "s1".into(),
                direction: Direction::Receive,
                answer: Some(oneshot::channel().0),
                cancel: Arc::new(Notify::new()),
                owns_line: Arc::new(AtomicBool::new(true)),
            },
        );
        assert!(transfers
            .answer("s1", 1, Some(vec!["/a".into(), "/b".into()]))
            .is_err());
        assert!(transfers.answer("nope", 1, None).is_err());
    }

    #[test]
    fn an_answer_for_another_or_an_ended_transfer_is_refused() {
        let transfers = Transfers::default();
        // Its task is gone: the answer has nowhere to go.
        transfers.active.lock().unwrap().insert(
            1,
            Pending {
                session_id: "s1".into(),
                direction: Direction::Send,
                answer: Some(oneshot::channel().0),
                cancel: Arc::new(Notify::new()),
                owns_line: Arc::new(AtomicBool::new(true)),
            },
        );
        assert_eq!(transfers.answer("s1", 2, None), Err(ENDED.into()));
        assert_eq!(
            transfers.answer("s1", 1, Some(vec!["/a".into()])),
            Err(ENDED.into())
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_line_doesnt_hold_up_cancel_or_giving_up() {
        let (link, _to_us, _from_us) = link();
        for _ in 0..8 {
            link.wire_out.send(vec![0]).await.unwrap();
        }
        link.cancel.notify_one();
        assert_eq!(put(&link, vec![1]).await, Err(STUCK.into()));
        let stalled = tokio::time::timeout(Duration::from_secs(120), put(&link, vec![1])).await;
        assert_eq!(stalled, Ok(Err(SILENT.into())));
    }

    #[tokio::test]
    async fn files_the_other_side_skips_arent_counted_as_sent() {
        let dir = temp_dir();
        std::fs::write(dir.join("a.bin"), data(50_000)).unwrap();
        std::fs::write(dir.join("b.txt"), b"hi").unwrap();
        let (mut link, to_us, from_us) = link();
        let remote = tokio::spawn(remote_rz(to_us, from_us, &["a.bin"]));
        let got = send(
            &[dir.join("a.bin"), dir.join("b.txt")],
            &mut link,
            &mut |_| {},
        )
        .await;
        drop(link);
        assert_eq!(got, Ok((vec!["b.txt".into()], vec!["a.bin".into()])));
        assert_eq!(
            remote.await.unwrap(),
            vec![("b.txt".into(), b"hi".to_vec())]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn start_with_events(
        transfers: &Arc<Transfers>,
        direction: Direction,
        said: &UnboundedSender<serde_json::Value>,
    ) -> (UnboundedSender<Vec<u8>>, mpsc::Receiver<Vec<u8>>) {
        let (wire_out, from_us) = mpsc::channel(8);
        let said = said.clone();
        let feed = transfers.start("s1", direction, wire_out, move |v| {
            let _ = said.send(v);
        });
        (feed, from_us)
    }

    #[tokio::test]
    async fn an_upload_waiting_for_files_ends_when_the_line_closes() {
        let transfers = Arc::new(Transfers::default());
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let (feed, _from_us) = start_with_events(&transfers, Direction::Send, &said_tx);
        assert_eq!(said.recv().await.unwrap()["kind"], "offer");
        drop(feed);
        let failed = tokio::time::timeout(Duration::from_secs(5), said.recv())
            .await
            .expect("still waiting for the picker")
            .unwrap();
        assert_eq!(failed["error"], CLOSED);
        assert!(!transfers.busy("s1"));
    }

    #[tokio::test]
    async fn an_old_transfer_ending_leaves_a_newer_one_alone() {
        let transfers = Arc::new(Transfers::default());
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let _old = start_with_events(&transfers, Direction::Send, &said_tx);
        let _new = start_with_events(&transfers, Direction::Send, &said_tx);
        let old = said.recv().await.unwrap()["transfer"].as_u64().unwrap();
        let new = said.recv().await.unwrap()["transfer"].as_u64().unwrap();
        transfers.answer("s1", old, None).unwrap();
        let failed = said.recv().await.unwrap();
        assert_eq!(
            (failed["kind"].as_str(), failed["transfer"].as_u64()),
            (Some("failed"), Some(old))
        );
        assert!(transfers.busy("s1"));
        transfers.answer("s1", new, None).unwrap();
    }

    #[tokio::test]
    async fn real_rz_takes_files_chosen_later() {
        let (src, dir) = (temp_dir(), temp_dir());
        std::fs::write(src.join("a.bin"), data(300_000)).unwrap();
        let Some((mut link, mut rz)) = lrzsz("rz", &[], &dir) else {
            return eprintln!("skipped: ZMODEM_LRZSZ not set");
        };
        let transfers = Arc::new(Transfers::default());
        let (said_tx, mut said) = mpsc::unbounded_channel();
        let wire_out = link.wire_out.clone();
        let feed = transfers.start("s1", Direction::Send, wire_out, move |v| {
            let _ = said_tx.send(v);
        });
        tokio::spawn(async move {
            while let Some(b) = link.wire_in.recv().await {
                if feed.send(b).is_err() {
                    break;
                }
            }
        });
        let id = said.recv().await.unwrap()["transfer"].as_u64().unwrap();
        tokio::time::sleep(Duration::from_secs(15)).await;
        transfers
            .answer("s1", id, Some(vec![src.join("a.bin")]))
            .unwrap();
        loop {
            let v = said.recv().await.unwrap();
            if v["kind"] != "progress" {
                assert_eq!(v["kind"], "done", "{v}");
                break;
            }
        }
        assert!(rz.wait().await.unwrap().success());
        assert_eq!(std::fs::read(dir.join("a.bin")).unwrap(), data(300_000));
    }
}
