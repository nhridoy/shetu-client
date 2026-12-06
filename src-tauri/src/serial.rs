//! Serial port sessions: the host's line settings, opening the port, and a blocking session
//! loop like the local shell's PTY reader.

use std::io::{ErrorKind, Read, Write};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use serialport::SerialPort;
use tokio::sync::mpsc::error::TryRecvError;
use tokio::sync::mpsc::UnboundedReceiver;

use crate::stream_session::{take_utf8, StreamCmd, StreamEvent};

/// A Serial host's port and line settings.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SerialSettings {
    pub path: String,
    pub baud: u32,
    pub data_bits: u8,
    pub parity: String,
    pub stop_bits: u8,
    pub flow: String,
}

/// The payload's `serial` settings, 9600 8N1 with no flow control by default. `path_override`
/// is this device's own port choice.
pub(crate) fn serial_settings(
    payload: &Value,
    path_override: Option<&str>,
) -> Result<SerialSettings, String> {
    let s = &payload["serial"];
    let text = |v: &Value| {
        v.as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(String::from)
    };
    let one_of = |v: &Value, allowed: &[&str], default: &str| {
        v.as_str()
            .filter(|v| allowed.contains(v))
            .unwrap_or(default)
            .to_string()
    };
    let path = path_override
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(String::from)
        .or_else(|| text(&s["path"]))
        .ok_or("This host has no serial port")?;
    Ok(SerialSettings {
        path,
        baud: s["baud"]
            .as_u64()
            .and_then(|b| u32::try_from(b).ok())
            .filter(|b| *b > 0)
            .unwrap_or(9600),
        data_bits: s["dataBits"]
            .as_u64()
            .filter(|b| (5..=8).contains(b))
            .map_or(8, |b| b as u8),
        parity: one_of(
            &s["parity"],
            &["none", "even", "odd", "mark", "space"],
            "none",
        ),
        stop_bits: if s["stopBits"].as_u64() == Some(2) {
            2
        } else {
            1
        },
        flow: one_of(&s["flow"], &["none", "software", "hardware"], "none"),
    })
}

/// How long a read waits before the session loop checks for typing again.
const POLL: Duration = Duration::from_millis(20);

/// Opens the port with the host's settings.
pub(crate) fn open(settings: &SerialSettings) -> Result<Box<dyn SerialPort>, String> {
    use serialport::{DataBits, FlowControl, Parity, StopBits};
    let parity = match settings.parity.as_str() {
        "even" => Parity::Even,
        "odd" => Parity::Odd,
        "none" => Parity::None,
        other => return Err(format!("{other} parity isn't supported")),
    };
    let data_bits = match settings.data_bits {
        5 => DataBits::Five,
        6 => DataBits::Six,
        7 => DataBits::Seven,
        _ => DataBits::Eight,
    };
    let flow = match settings.flow.as_str() {
        "software" => FlowControl::Software,
        "hardware" => FlowControl::Hardware,
        _ => FlowControl::None,
    };
    let path = &settings.path;
    serialport::new(path, settings.baud)
        .data_bits(data_bits)
        .parity(parity)
        .stop_bits(if settings.stop_bits == 2 {
            StopBits::Two
        } else {
            StopBits::One
        })
        .flow_control(flow)
        .timeout(POLL)
        .open()
        .map_err(|e| match e.kind {
            serialport::ErrorKind::NoDevice | serialport::ErrorKind::Io(ErrorKind::NotFound) => {
                format!("Serial port {path} not found")
            }
            serialport::ErrorKind::Io(ErrorKind::PermissionDenied) if cfg!(target_os = "linux") => {
                format!(
                    "{} (on Linux, add your user to the dialout group)",
                    e.description
                )
            }
            _ => e.description,
        })
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SerialPortView {
    path: String,
    /// The USB product name, when the system knows it.
    description: Option<String>,
}

/// This computer's serial ports.
#[tauri::command]
pub fn serial_ports() -> Vec<SerialPortView> {
    serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .map(|p| SerialPortView {
            description: match p.port_type {
                serialport::SerialPortType::UsbPort(usb) => usb.product.or(usb.manufacturer),
                _ => None,
            },
            path: p.port_name,
        })
        .collect()
}

const DISCONNECTED: &str = "Serial port disconnected";

/// Runs one Serial session on this (blocking) thread until the port goes away or the web side
/// closes it. Reads time out every [`POLL`] so typing is handled in between.
pub(crate) fn run_serial(
    mut port: Box<dyn SerialPort>,
    mut cmds: UnboundedReceiver<StreamCmd>,
    mut out: impl FnMut(StreamEvent) + Send,
) {
    let gone = |out: &mut dyn FnMut(StreamEvent)| {
        out(StreamEvent::Disconnected(Some(DISCONNECTED.into())))
    };
    out(StreamEvent::Connected);
    let mut buf = [0u8; 4096];
    let mut pending = Vec::new();
    // Typed bytes not yet sent: flow control (CTS low, XOFF) can hold the line for any time,
    // so writes go out a little at a time and never stop reads, Break or Close.
    let mut outbox = Vec::new();
    loop {
        loop {
            match cmds.try_recv() {
                Ok(StreamCmd::Input(bytes)) => {
                    if outbox.len() + bytes.len() > OUTBOX_MAX {
                        out(StreamEvent::Output(DROPPED.into()));
                    } else {
                        outbox.extend_from_slice(&bytes);
                    }
                }
                Ok(StreamCmd::Break) => {
                    // A break the device can't send isn't worth ending the session over.
                    if port.set_break().is_ok() {
                        std::thread::sleep(Duration::from_millis(300));
                        let _ = port.clear_break();
                    }
                }
                Ok(StreamCmd::Resize(..)) => {}
                Ok(StreamCmd::Close) | Err(TryRecvError::Disconnected) => return,
                Err(TryRecvError::Empty) => break,
            }
        }
        if !outbox.is_empty() {
            let chunk = outbox.len().min(WRITE_CHUNK);
            match port.write(&outbox[..chunk]) {
                Ok(n) => drop(outbox.drain(..n)),
                Err(e) if transient(&e) => {}
                Err(_) => return gone(&mut out),
            }
        }
        match port.read(&mut buf) {
            Ok(0) => return gone(&mut out),
            Ok(n) => {
                pending.extend_from_slice(&buf[..n]);
                let text = take_utf8(&mut pending);
                if !text.is_empty() {
                    out(StreamEvent::Output(text));
                }
            }
            Err(e) if transient(&e) => {}
            Err(_) => return gone(&mut out),
        }
    }
}

/// Typed bytes held while flow control stops the line; more is dropped, and said.
const OUTBOX_MAX: usize = 1 << 20;
const DROPPED: &str = "\r\n[Serial line busy: input dropped]\r\n";

/// Small enough that the kernel takes it whole once the port reports room.
const WRITE_CHUNK: usize = 256;

fn transient(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        ErrorKind::TimedOut | ErrorKind::WouldBlock | ErrorKind::Interrupted
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stream_session::{StreamCmd, StreamEvent};
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tokio::sync::mpsc::unbounded_channel;

    #[test]
    fn serial_settings_default_to_9600_8n1() {
        let payload = serde_json::json!({"protocol": "serial", "serial": {"path": "/dev/ttyUSB0"}});
        let s = serial_settings(&payload, None).unwrap();
        assert_eq!(s.path, "/dev/ttyUSB0");
        assert_eq!((s.baud, s.data_bits, s.stop_bits), (9600, 8, 1));
        assert_eq!((s.parity.as_str(), s.flow.as_str()), ("none", "none"));
        assert_eq!(
            serial_settings(&payload, Some("/dev/ttyACM1"))
                .unwrap()
                .path,
            "/dev/ttyACM1"
        );
        let custom = serde_json::json!({"serial": {"path": "COM3", "baud": 115200, "dataBits": 7, "parity": "even", "stopBits": 2, "flow": "hardware"}});
        let s = serial_settings(&custom, None).unwrap();
        assert_eq!((s.baud, s.data_bits, s.stop_bits), (115200, 7, 2));
        assert_eq!((s.parity.as_str(), s.flow.as_str()), ("even", "hardware"));
        assert!(serial_settings(&serde_json::json!({"serial": {}}), None).is_err());
    }

    #[test]
    fn missing_port_is_named() {
        let mut s = serial_settings(
            &serde_json::json!({"serial": {"path": "/dev/shetu-no-such-port"}}),
            None,
        )
        .unwrap();
        assert_eq!(
            open(&s).err().as_deref(),
            Some("Serial port /dev/shetu-no-such-port not found")
        );
        s.parity = "mark".into();
        assert!(open(&s).is_err());
    }

    type Events = Arc<Mutex<Vec<StreamEvent>>>;

    fn wait_for(events: &Events, check: impl Fn(&[StreamEvent]) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if check(&events.lock().unwrap()) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("timed out; events: {:?}", events.lock().unwrap());
    }

    fn output(events: &[StreamEvent]) -> String {
        events
            .iter()
            .filter_map(|e| {
                if let StreamEvent::Output(s) = e {
                    Some(s.as_str())
                } else {
                    None
                }
            })
            .collect()
    }

    #[cfg(unix)]
    fn start() -> (
        serialport::TTYPort,
        tokio::sync::mpsc::UnboundedSender<StreamCmd>,
        Events,
        std::thread::JoinHandle<()>,
    ) {
        let (mut ours, theirs) = serialport::TTYPort::pair().unwrap();
        ours.set_timeout(Duration::from_millis(20)).unwrap();
        let (tx, rx) = unbounded_channel();
        let events: Events = Arc::default();
        let sink = Arc::clone(&events);
        let worker = std::thread::spawn(move || {
            run_serial(Box::new(ours), rx, move |e| sink.lock().unwrap().push(e))
        });
        (theirs, tx, events, worker)
    }

    #[cfg(unix)]
    #[test]
    fn serial_session_passes_bytes_both_ways() {
        let (mut theirs, tx, events, worker) = start();
        wait_for(&events, |e| e.first() == Some(&StreamEvent::Connected));
        theirs.write_all(b"hi").unwrap();
        wait_for(&events, |e| output(e) == "hi");
        tx.send(StreamCmd::Input(b"ls\r".to_vec())).unwrap();
        theirs.set_timeout(Duration::from_secs(5)).unwrap();
        let mut got = [0u8; 3];
        theirs.read_exact(&mut got).unwrap();
        assert_eq!(&got, b"ls\r");
        tx.send(StreamCmd::Close).unwrap();
        worker.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn closing_the_other_end_disconnects() {
        let (theirs, _tx, events, worker) = start();
        wait_for(&events, |e| e.first() == Some(&StreamEvent::Connected));
        drop(theirs);
        worker.join().unwrap();
        assert_eq!(
            events.lock().unwrap().last(),
            Some(&StreamEvent::Disconnected(Some(
                "Serial port disconnected".into()
            )))
        );
    }

    #[cfg(unix)]
    #[test]
    fn stalled_writes_dont_block_close() {
        let (theirs, tx, events, worker) = start();
        wait_for(&events, |e| e.first() == Some(&StreamEvent::Connected));
        // Nobody reads the other end, so the line fills and writes stall, as with CTS held low.
        tx.send(StreamCmd::Input(vec![b'x'; 1 << 20])).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        tx.send(StreamCmd::Close).unwrap();
        let (done_tx, done) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            worker.join().unwrap();
            let _ = done_tx.send(());
        });
        assert!(
            done.recv_timeout(Duration::from_secs(3)).is_ok(),
            "session stuck writing"
        );
        drop(theirs);
    }

    #[cfg(unix)]
    #[test]
    fn input_beyond_the_stalled_line_buffer_is_dropped_and_said() {
        let (theirs, tx, events, worker) = start();
        wait_for(&events, |e| e.first() == Some(&StreamEvent::Connected));
        tx.send(StreamCmd::Input(vec![b'x'; 1 << 20])).unwrap();
        tx.send(StreamCmd::Input(vec![b'y'; 1 << 20])).unwrap();
        wait_for(&events, |e| {
            e.iter()
                .any(|ev| matches!(ev, StreamEvent::Output(t) if t.contains("input dropped")))
        });
        tx.send(StreamCmd::Close).unwrap();
        worker.join().unwrap();
        drop(theirs);
    }
}
