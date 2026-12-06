//! Telnet (RFC 854) option negotiation and login prompt auto-fill.

use std::collections::HashSet;
use std::time::{Duration, Instant};

const IAC: u8 = 255;
const DONT: u8 = 254;
const DO: u8 = 253;
const WONT: u8 = 252;
const WILL: u8 = 251;
const SB: u8 = 250;
const SE: u8 = 240;

const ECHO: u8 = 1;
const SGA: u8 = 3;
const TTYPE: u8 = 24;
const NAWS: u8 = 31;
const TTYPE_IS: u8 = 0;
const TTYPE_SEND: u8 = 1;

/// Sent when the server asks for our terminal type.
pub(crate) const TERMINAL_TYPE: &[u8] = b"xterm-256color";

/// How long login auto-fill waits for prompts.
const SUB_MAX: usize = 1024;
const AUTO_FILL_WINDOW: Duration = Duration::from_secs(60);

enum State {
    Data,
    Iac,
    Verb(u8),
    Sub,
    SubIac,
}

/// Telnet byte-stream state: strips commands from server data and answers option requests.
/// Accepts the server's ECHO and SGA, offers NAWS and TTYPE, refuses everything else.
pub(crate) struct Telnet {
    state: State,
    sub: Vec<u8>,
    cols: u16,
    rows: u16,
    naws: bool,
    /// Options the server turned on (we said DO).
    remote: HashSet<u8>,
    /// Options we turned on (we said WILL).
    local: HashSet<u8>,
    /// Options already refused, so a repeated request gets no second reply.
    refused: HashSet<(u8, u8)>,
    /// Our WILL offers the server hasn't answered yet; a DO for one needs no WILL back.
    offered: HashSet<u8>,
}

impl Telnet {
    pub fn new(cols: u16, rows: u16) -> Self {
        Telnet {
            state: State::Data,
            sub: Vec::new(),
            cols,
            rows,
            naws: false,
            remote: HashSet::new(),
            local: HashSet::new(),
            refused: HashSet::new(),
            offered: HashSet::from([NAWS, TTYPE]),
        }
    }

    /// The offers sent right after connecting.
    pub fn start(&mut self) -> Vec<u8> {
        vec![IAC, WILL, NAWS, IAC, WILL, TTYPE]
    }

    /// Feeds bytes from the server; returns (data for the terminal, bytes to send back).
    pub fn receive(&mut self, input: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let mut data = Vec::new();
        let mut reply = Vec::new();
        for &b in input {
            self.state = match self.state {
                State::Data if b == IAC => State::Iac,
                State::Data => {
                    data.push(b);
                    State::Data
                }
                State::Iac => match b {
                    IAC => {
                        data.push(IAC);
                        State::Data
                    }
                    WILL | WONT | DO | DONT => State::Verb(b),
                    SB => {
                        self.sub.clear();
                        State::Sub
                    }
                    // NOP, GA, DM and the rest carry nothing for a terminal.
                    _ => State::Data,
                },
                State::Verb(verb) => {
                    self.negotiate(verb, b, &mut reply);
                    State::Data
                }
                State::Sub if b == IAC => State::SubIac,
                State::Sub => {
                    self.push_sub(b);
                    State::Sub
                }
                State::SubIac => match b {
                    SE => {
                        self.subnegotiation(&mut reply);
                        State::Data
                    }
                    IAC => {
                        self.push_sub(IAC);
                        State::Sub
                    }
                    _ => State::Sub,
                },
            };
        }
        (data, reply)
    }

    fn negotiate(&mut self, verb: u8, option: u8, reply: &mut Vec<u8>) {
        match verb {
            WILL if option == ECHO || option == SGA => {
                if self.remote.insert(option) {
                    reply.extend([IAC, DO, option]);
                }
            }
            WILL => {
                if self.refused.insert((verb, option)) {
                    reply.extend([IAC, DONT, option]);
                }
            }
            WONT => {
                if self.remote.remove(&option) {
                    reply.extend([IAC, DONT, option]);
                }
            }
            // NAWS and TTYPE were offered by `start`; a DO after a DONT needs a fresh WILL.
            DO if option == NAWS => {
                if !self.naws {
                    self.naws = true;
                    if !self.offered.remove(&option) {
                        reply.extend([IAC, WILL, option]);
                    }
                    reply.extend(self.window_size());
                }
            }
            DO if option == TTYPE => {
                if self.local.insert(option) && !self.offered.remove(&option) {
                    reply.extend([IAC, WILL, option]);
                }
            }
            DO if option == SGA => {
                if self.local.insert(option) {
                    reply.extend([IAC, WILL, option]);
                }
            }
            DO => {
                if self.refused.insert((verb, option)) {
                    reply.extend([IAC, WONT, option]);
                }
            }
            _ => {
                // DONT (also the answer to an offer)
                self.offered.remove(&option);
                let was_on = self.local.remove(&option) || (option == NAWS && self.naws);
                if option == NAWS {
                    self.naws = false;
                }
                if was_on {
                    reply.extend([IAC, WONT, option]);
                }
            }
        }
    }

    /// Keeps a subnegotiation to what the options we answer need; a server that never ends one
    /// can't grow it without limit.
    fn push_sub(&mut self, b: u8) {
        if self.sub.len() < SUB_MAX {
            self.sub.push(b);
        }
    }

    fn subnegotiation(&mut self, reply: &mut Vec<u8>) {
        if self.sub.first() == Some(&TTYPE) && self.sub.get(1) == Some(&TTYPE_SEND) {
            reply.extend([IAC, SB, TTYPE, TTYPE_IS]);
            reply.extend(TERMINAL_TYPE);
            reply.extend([IAC, SE]);
        }
    }

    fn window_size(&self) -> Vec<u8> {
        let mut out = vec![IAC, SB, NAWS];
        for b in self
            .cols
            .to_be_bytes()
            .into_iter()
            .chain(self.rows.to_be_bytes())
        {
            out.push(b);
            if b == IAC {
                out.push(IAC);
            }
        }
        out.extend([IAC, SE]);
        out
    }

    /// Encodes typed input: `0xFF` is doubled and a bare CR becomes CR NUL (BINARY is never on).
    pub fn encode_input(&self, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(data.len() + 2);
        for (i, &b) in data.iter().enumerate() {
            out.push(b);
            match b {
                IAC => out.push(IAC),
                b'\r' if data.get(i + 1) != Some(&b'\n') => out.push(0),
                _ => {}
            }
        }
        out
    }

    /// The new window size for the server, once it asked for NAWS.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Vec<u8> {
        self.cols = cols;
        self.rows = rows;
        if self.naws {
            self.window_size()
        } else {
            Vec::new()
        }
    }
}

pub(crate) enum LoginPrompt {
    Username,
    Password,
}

/// Escape sequences removed, so a coloured prompt still matches.
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(c);
            continue;
        }
        if chars.peek() == Some(&'[') {
            chars.next();
            // CSI: parameters, then one final byte in @..~.
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
        } else {
            chars.next();
        }
    }
    out
}

/// The login prompt the text ends with, if any: the last line, trailing spaces ignored.
pub(crate) fn login_prompt(tail: &str) -> Option<LoginPrompt> {
    let clean = strip_ansi(tail);
    let line = clean
        .rsplit('\n')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_lowercase();
    if ["login:", "username:", "user name:"]
        .iter()
        .any(|p| line.ends_with(p))
    {
        Some(LoginPrompt::Username)
    } else if line.ends_with("password:") {
        Some(LoginPrompt::Password)
    } else {
        None
    }
}

/// Types a saved username and password at the server's prompts, each at most once.
/// Stops for good once the user types or the window passes.
pub(crate) struct AutoFill {
    username: Option<String>,
    password: Option<String>,
    line: String,
    stopped: bool,
    deadline: Instant,
}

impl AutoFill {
    pub fn new(username: Option<String>, password: Option<String>, now: Instant) -> Self {
        AutoFill {
            username,
            password,
            line: String::new(),
            stopped: false,
            deadline: now + AUTO_FILL_WINDOW,
        }
    }

    pub fn finished(&self, now: Instant) -> bool {
        self.stopped || now >= self.deadline || (self.username.is_none() && self.password.is_none())
    }

    pub fn user_typed(&mut self) {
        self.stopped = true;
    }

    /// Feeds server text; returns what to type (value + Enter) when it ends at a prompt.
    pub fn on_output(&mut self, text: &str, now: Instant) -> Option<String> {
        if self.finished(now) {
            return None;
        }
        self.line.push_str(text);
        if let Some(i) = self.line.rfind('\n') {
            self.line.drain(..=i);
        }
        if self.line.chars().count() > 256 {
            let cut = self
                .line
                .char_indices()
                .rev()
                .nth(255)
                .map_or(0, |(i, _)| i);
            self.line.drain(..cut);
        }
        let value = match login_prompt(&self.line)? {
            LoginPrompt::Username => self.username.take()?,
            LoginPrompt::Password => self.password.take()?,
        };
        self.line.clear();
        Some(value + "\r")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    const IAC: u8 = 255;
    const WILL: u8 = 251;
    const WONT: u8 = 252;
    const DO: u8 = 253;
    const DONT: u8 = 254;
    const SB: u8 = 250;
    const SE: u8 = 240;

    #[test]
    fn answers_will_echo_and_sga_with_do() {
        let mut t = Telnet::new(80, 24);
        let (data, reply) = t.receive(&[IAC, WILL, 1, IAC, WILL, 3]);
        assert!(data.is_empty());
        assert_eq!(reply, vec![IAC, DO, 1, IAC, DO, 3]);
    }

    #[test]
    fn refuses_unknown_options() {
        let mut t = Telnet::new(80, 24);
        assert_eq!(
            t.receive(&[IAC, DO, 5, IAC, WILL, 5]).1,
            vec![IAC, WONT, 5, IAC, DONT, 5]
        );
    }

    #[test]
    fn binary_is_refused() {
        let mut t = Telnet::new(80, 24);
        assert_eq!(t.receive(&[IAC, WILL, 0]).1, vec![IAC, DONT, 0]);
    }

    #[test]
    fn does_not_repeat_replies() {
        let mut t = Telnet::new(80, 24);
        t.receive(&[IAC, WILL, 1]);
        assert!(t.receive(&[IAC, WILL, 1]).1.is_empty());
    }

    #[test]
    fn start_offers_naws_and_ttype() {
        assert_eq!(
            Telnet::new(80, 24).start(),
            vec![IAC, WILL, 31, IAC, WILL, 24]
        );
    }

    #[test]
    fn sends_window_size_after_do_naws_and_on_resize() {
        let mut t = Telnet::new(80, 24);
        assert!(t.resize(90, 30).is_empty());
        assert_eq!(
            t.receive(&[IAC, DO, 31]).1,
            vec![IAC, SB, 31, 0, 90, 0, 30, IAC, SE]
        );
        assert_eq!(t.resize(100, 40), vec![IAC, SB, 31, 0, 100, 0, 40, IAC, SE]);
    }

    #[test]
    fn naws_doubles_255() {
        let mut t = Telnet::new(255, 24);
        assert_eq!(
            t.receive(&[IAC, DO, 31]).1,
            vec![IAC, SB, 31, 0, 255, 255, 0, 24, IAC, SE]
        );
    }

    #[test]
    fn answers_terminal_type() {
        let mut t = Telnet::new(80, 24);
        let mut want = vec![IAC, SB, 24, 0];
        want.extend(b"xterm-256color");
        want.extend([IAC, SE]);
        assert_eq!(t.receive(&[IAC, SB, 24, 1, IAC, SE]).1, want);
    }

    #[test]
    fn subnegotiation_split_across_reads() {
        let mut t = Telnet::new(80, 24);
        assert!(t.receive(&[IAC, SB, 24]).1.is_empty());
        assert!(!t.receive(&[1, IAC, SE]).1.is_empty());
    }

    #[test]
    fn iac_split_across_reads() {
        let mut t = Telnet::new(80, 24);
        let (d1, _) = t.receive(b"a\xff");
        let (d2, r2) = t.receive(&[WILL, 1, b'b']);
        assert_eq!(
            (d1, d2, r2),
            (b"a".to_vec(), b"b".to_vec(), vec![IAC, DO, 1])
        );
    }

    #[test]
    fn strips_commands_and_keeps_data() {
        let mut t = Telnet::new(80, 24);
        assert_eq!(
            t.receive(&[b'a', IAC, IAC, b'b', IAC, 241, b'c']).0,
            b"a\xffbc".to_vec()
        );
    }

    #[test]
    fn encodes_input() {
        let t = Telnet::new(80, 24);
        assert_eq!(t.encode_input(b"ls\r"), b"ls\r\0".to_vec());
        assert_eq!(t.encode_input(&[255]), vec![255, 255]);
    }

    #[test]
    fn finds_login_prompts() {
        assert!(matches!(
            login_prompt("Ubuntu\r\nlogin: "),
            Some(LoginPrompt::Username)
        ));
        assert!(matches!(
            login_prompt("User Name:"),
            Some(LoginPrompt::Username)
        ));
        assert!(matches!(
            login_prompt("\x1b[1mUsername:\x1b[0m "),
            Some(LoginPrompt::Username)
        ));
        assert!(matches!(
            login_prompt("Password: "),
            Some(LoginPrompt::Password)
        ));
        assert!(login_prompt("Last login: Mon").is_none());
        assert!(login_prompt("password: x").is_none());
    }

    #[test]
    fn types_username_then_password_once() {
        let now = Instant::now();
        let mut a = AutoFill::new(Some("deploy".into()), Some("pw".into()), now);
        assert_eq!(a.on_output("login: ", now).as_deref(), Some("deploy\r"));
        assert!(!a.finished(now));
        assert_eq!(a.on_output("\r\nPassword: ", now).as_deref(), Some("pw\r"));
        assert!(a.finished(now));
        assert!(a.on_output("\r\nPassword: ", now).is_none());
    }

    #[test]
    fn prompt_split_across_chunks() {
        let now = Instant::now();
        let mut a = AutoFill::new(Some("u".into()), None, now);
        assert!(a.on_output("log", now).is_none());
        assert_eq!(a.on_output("in: ", now).as_deref(), Some("u\r"));
    }

    #[test]
    fn nothing_saved_is_finished_at_once() {
        assert!(AutoFill::new(None, None, Instant::now()).finished(Instant::now()));
    }

    #[test]
    fn without_username_nothing_is_typed_at_login() {
        let now = Instant::now();
        let mut a = AutoFill::new(None, Some("pw".into()), now);
        assert!(a.on_output("login: ", now).is_none());
        assert_eq!(a.on_output("\nPassword:", now).as_deref(), Some("pw\r"));
    }

    #[test]
    fn stops_after_user_types() {
        let now = Instant::now();
        let mut a = AutoFill::new(Some("u".into()), Some("p".into()), now);
        a.user_typed();
        assert!(a.finished(now));
        assert!(a.on_output("login: ", now).is_none());
    }

    #[test]
    fn stops_after_60_seconds() {
        let now = Instant::now();
        let mut a = AutoFill::new(Some("u".into()), None, now);
        let later = now + Duration::from_secs(61);
        assert!(a.finished(later));
        assert!(a.on_output("login: ", later).is_none());
    }

    #[test]
    fn endless_subnegotiation_is_capped() {
        let mut t = Telnet::new(80, 24);
        t.receive(&[IAC, SB, TTYPE]);
        t.receive(&vec![b'x'; 100_000]);
        assert!(t.sub.len() <= 1024, "{}", t.sub.len());
    }

    #[test]
    fn options_turned_back_on_after_dont_are_offered_again() {
        let mut t = Telnet::new(80, 24);
        t.start();
        let (_, first) = t.receive(&[IAC, DO, NAWS]);
        assert!(!first.windows(3).any(|w| w == [IAC, WILL, NAWS]));
        t.receive(&[IAC, DONT, NAWS]);
        let (_, again) = t.receive(&[IAC, DO, NAWS]);
        assert!(again.starts_with(&[IAC, WILL, NAWS]), "{again:?}");
        t.receive(&[IAC, DO, TTYPE]);
        t.receive(&[IAC, DONT, TTYPE]);
        let (_, ttype) = t.receive(&[IAC, DO, TTYPE]);
        assert_eq!(ttype, vec![IAC, WILL, TTYPE]);
    }
}
