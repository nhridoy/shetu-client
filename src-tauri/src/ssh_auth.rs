//! SSH user authentication: host key, agent keys, password, then keyboard-interactive.

use russh::client::KeyboardInteractiveAuthResponse as Kbd;
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::{client::AuthResult, MethodKind, MethodSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

pub(crate) const NON_INTERACTIVE: &str =
    "This server needs an interactive login (2FA). Connect in a terminal instead.";
pub(crate) const CANCELLED: &str = "Login cancelled";
const AGENT_CAP_WITH_PASSWORD: usize = 3;
/// Leaves one of OpenSSH's default 6 MaxAuthTries for the password prompt.
const AGENT_CAP_BEFORE_PROMPT: usize = 5;
const KBD_MAX_ROUNDS: usize = 10;
const AGENT_LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum PromptKind {
    Password,
    KeyboardInteractive,
}

/// A login password prompt or one keyboard-interactive round; each prompt is `(text, echo)`.
pub(crate) struct AuthPromptRequest {
    pub kind: PromptKind,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<(String, bool)>,
}

/// Asks the user; `None` means cancelled.
pub(crate) type Prompter = Arc<
    dyn Fn(AuthPromptRequest) -> Pin<Box<dyn Future<Output = Option<Vec<String>>> + Send>>
        + Send
        + Sync,
>;

/// How many times this connection is waiting on the user (login prompt, agent confirmation);
/// a connect timeout pauses while it is above zero.
pub(crate) type UserWaits = Arc<AtomicUsize>;

/// Counts one wait on the user for as long as it lives.
struct UserWait(UserWaits);

impl UserWait {
    fn start(waits: &UserWaits) -> Self {
        waits.fetch_add(1, Ordering::SeqCst);
        Self(Arc::clone(waits))
    }
}

impl Drop for UserWait {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(crate) struct LoginContext<F> {
    /// Connects to the agent; awaited only when the agent step is reached.
    pub agent: Option<F>,
    /// `None` = non-interactive.
    pub prompter: Option<Prompter>,
    pub waits: UserWaits,
}

enum Step {
    Success,
    /// Accepted, but the server wants another method too.
    Partial,
    Rejected,
}

/// Classifies a result; on failure remembers which methods the server still allows.
fn record(result: AuthResult, allowed: &mut Option<MethodSet>) -> Step {
    match result {
        AuthResult::Success => Step::Success,
        AuthResult::Failure { remaining_methods, partial_success } => {
            *allowed = Some(remaining_methods);
            if partial_success { Step::Partial } else { Step::Rejected }
        }
    }
}

/// Agent signer that never wedges the session. russh's session task blocks until it gets a
/// signature, so on an agent refusal this sends a dummy one (the server answers failure)
/// and sets `refused` to end the agent step.
struct AgentSigner<'a, A: AgentStream + Unpin> {
    agent: &'a mut AgentClient<A>,
    refused: bool,
    waits: UserWaits,
}

impl<A: AgentStream + Send + Unpin> russh::Signer for AgentSigner<'_, A> {
    type Error = russh::AgentAuthError;

    async fn auth_sign(
        &mut self,
        key: &russh::keys::agent::AgentIdentity,
        hash_alg: Option<russh::keys::HashAlg>,
        to_sign: Vec<u8>,
    ) -> Result<Vec<u8>, Self::Error> {
        // The agent may be showing a confirmation popup.
        let _waiting = UserWait::start(&self.waits);
        match self.agent.sign_request(key, hash_alg, to_sign.clone()).await {
            Ok(signed) => Ok(signed),
            Err(_) => {
                self.refused = true;
                Ok(append_dummy_signature(to_sign, &key.public_key(), hash_alg))
            }
        }
    }
}

/// Appends a well-formed but invalid signature blob, as the agent client would append a real one.
fn append_dummy_signature(mut data: Vec<u8>, key: &russh::keys::PublicKey, hash_alg: Option<russh::keys::HashAlg>) -> Vec<u8> {
    use russh::keys::ssh_key::Algorithm;
    let algorithm = match key.algorithm() {
        Algorithm::Rsa { .. } => Algorithm::Rsa { hash: hash_alg },
        other => other,
    };
    let (sig, trailer): (&[u8], &[u8]) = match algorithm {
        // Two mpints (r = s = 1) so strict parsers accept the shape.
        Algorithm::Ecdsa { .. } => (&[0, 0, 0, 1, 1, 0, 0, 0, 1, 1], &[]),
        Algorithm::SkEcdsaSha2NistP256 => (&[0, 0, 0, 1, 1, 0, 0, 0, 1, 1], &[0; 5]),
        Algorithm::SkEd25519 => (&[0; 64], &[0; 5]),
        _ => (&[0; 64], &[]),
    };
    let name = algorithm.as_str().as_bytes();
    let put = |buf: &mut Vec<u8>, bytes: &[u8]| {
        buf.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
        buf.extend_from_slice(bytes);
    };
    let mut blob = Vec::new();
    put(&mut blob, name);
    put(&mut blob, sig);
    blob.extend_from_slice(trailer);
    put(&mut data, &blob);
    data
}

/// Saved password used to auto-answer keyboard-interactive: never once the password step ran
/// (rejected or partial), and never after any partial success (the server wants a second factor).
fn auto_answer_password(config: &crate::ssh::SshConfig, password_ran: bool, partial_seen: bool) -> Option<String> {
    config.password.clone().filter(|_| !password_ran && !partial_seen)
}

pub(crate) async fn login<H, A, F>(
    session: &mut russh::client::Handle<H>,
    config: &crate::ssh::SshConfig,
    ctx: LoginContext<F>,
) -> Result<(), String>
where
    H: russh::client::Handler,
    A: AgentStream + Send + Unpin + 'static,
    F: Future<Output = Option<AgentClient<A>>>,
{
    let mut key_error = None;
    let mut cert_note = None;
    let result = try_login(session, config, ctx, &mut key_error, &mut cert_note).await;
    let result = match (result, cert_note) {
        (Err(e), Some(note)) if e != CANCELLED => Err(format!("{e}{note}")),
        (result, _) => result,
    };
    match (result, key_error) {
        (Err(e), Some(key)) if e != CANCELLED => Err(format!("{key}; then: {e}")),
        (result, _) => result,
    }
}

/// Why a saved certificate wasn't offered: `" (the key's certificate expired on <date>)"`.
fn certificate_skip_note(cert: &russh::keys::Certificate, now: u64) -> Option<String> {
    let date = |secs: u64| {
        chrono::DateTime::from_timestamp(secs.min(i64::MAX as u64) as i64, 0)
            .map(|d| d.format("%Y-%m-%d").to_string())
            .unwrap_or_default()
    };
    let view = crate::keys::certificate_view(cert, now);
    if view.expired {
        Some(format!(" (the key's certificate expired on {})", date(view.valid_before)))
    } else if view.not_yet_valid {
        Some(format!(" (the key's certificate is not valid until {})", date(view.valid_after)))
    } else {
        None
    }
}

async fn try_login<H, A, F>(
    session: &mut russh::client::Handle<H>,
    config: &crate::ssh::SshConfig,
    ctx: LoginContext<F>,
    key_error: &mut Option<String>,
    cert_note: &mut Option<String>,
) -> Result<(), String>
where
    H: russh::client::Handler,
    A: AgentStream + Send + Unpin + 'static,
    F: Future<Output = Option<AgentClient<A>>>,
{
    let user = &config.username;
    // Methods the server still allows; unknown until the first failure lists them.
    let mut allowed: Option<MethodSet> = None;
    let allows = |allowed: &Option<MethodSet>, m: MethodKind| allowed.as_ref().is_none_or(|s| s.contains(&m));
    let mut last_error = "no authentication method succeeded".to_string();
    let mut partial_seen = false;
    // Only a key, certificate or agent identity the server accepted as one step counts.
    let mut key_partial = false;

    // No explicit credentials — send NONE auth request (servers like telehack.com accept it).
    if config.private_key.is_none() && config.password.is_none() {
        let auth = session.authenticate_none(user.clone()).await.map_err(|e| format!("none auth: {e}"))?;
        match record(auth, &mut allowed) {
            Step::Success => return Ok(()),
            Step::Partial => partial_seen = true,
            Step::Rejected => {}
        }
        last_error = "authentication required — add a password or SSH key".to_string();
    }

    // Server tries used by the saved key (and its certificate) before the agent.
    let mut saved_tries = 0usize;
    if let Some(pem) = config.private_key.as_deref() {
        match russh::keys::decode_secret_key(pem, config.passphrase.as_deref()) {
            Ok(key) => {
                saved_tries = 1;
                // A currently valid certificate goes first; a rejected one falls back to the key.
                let cert = config.certificate.as_deref().and_then(|text| crate::keys::parse_certificate(text).ok());
                if let Some(cert) = cert {
                    match certificate_skip_note(&cert, crate::keys::now_secs()) {
                        Some(note) => *cert_note = Some(note),
                        None => {
                            saved_tries += 1;
                            let auth = session
                                .authenticate_openssh_cert(user.clone(), Arc::new(key.clone()), cert)
                                .await
                                .map_err(|e| format!("certificate auth: {e}"))?;
                            match record(auth, &mut allowed) {
                                Step::Success => return Ok(()),
                                Step::Partial => (partial_seen, key_partial) = (true, true),
                                Step::Rejected => {}
                            }
                        }
                    }
                }
                // After a certificate partial success the server may no longer allow keys.
                if allows(&allowed, MethodKind::PublicKey) {
                    let key = russh::keys::key::PrivateKeyWithHashAlg::new(
                        Arc::new(key),
                        Some(russh::keys::HashAlg::Sha256),
                    );
                    let auth = session
                        .authenticate_publickey(user.clone(), key)
                        .await
                        .map_err(|e| format!("publickey auth: {e}"))?;
                    match record(auth, &mut allowed) {
                        Step::Success => return Ok(()),
                        Step::Partial => (partial_seen, key_partial) = (true, true),
                        Step::Rejected => {}
                    }
                }
            }
            Err(e) => *key_error = Some(format!("decode private key: {e}")),
        }
    }

    if let Some(connect) = ctx.agent.filter(|_| allows(&allowed, MethodKind::PublicKey)) {
        if let Some(mut agent) = connect.await {
            let cap = if config.password.is_some() {
                AGENT_CAP_WITH_PASSWORD
            } else if ctx.prompter.is_some() && allows(&allowed, MethodKind::Password) {
                // A rejected saved key used one of the server's tries too.
                AGENT_CAP_BEFORE_PROMPT - saved_tries
            } else {
                usize::MAX
            };
            // Agent unreachable, erroring or silent ends this step. Signing stays unlimited
            // because confirmation popups are legitimate.
            let mut identities = tokio::time::timeout(AGENT_LIST_TIMEOUT, agent.request_identities())
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
            // `ssh-add` loads a key with its certificate; certificates first so the cap can't drop them.
            identities.sort_by_key(|i| !matches!(i, russh::keys::agent::AgentIdentity::Certificate { .. }));
            let mut signer = AgentSigner { agent: &mut agent, refused: false, waits: Arc::clone(&ctx.waits) };
            for identity in identities.into_iter().take(cap) {
                if signer.refused || !allows(&allowed, MethodKind::PublicKey) {
                    break;
                }
                let key = identity.public_key().into_owned();
                let hash = key.algorithm().is_rsa().then_some(russh::keys::HashAlg::Sha256);
                let attempt = match identity {
                    russh::keys::agent::AgentIdentity::Certificate { certificate, .. } => {
                        session.authenticate_certificate_with(user.clone(), certificate, hash, &mut signer).await
                    }
                    _ => session.authenticate_publickey_with(user.clone(), key, hash, &mut signer).await,
                };
                match attempt {
                    Ok(auth) => match record(auth, &mut allowed) {
                        Step::Success => return Ok(()),
                        Step::Partial => (partial_seen, key_partial) = (true, true),
                        Step::Rejected => {}
                    },
                    Err(_) => break,
                }
            }
        }
    }

    // A team rule: keys, certificates and the agent only. A key the server accepted as one step
    // of several may still answer its code prompt; a password is never sent (the route cleared it).
    if config.keys_only && !key_partial {
        return Err("authentication rejected (team policy: key sign-in only)".into());
    }
    let (mut password_ran, mut password_rejected) = (false, false);
    // No saved password: ask once (interactive only); a wrong answer goes on to keyboard-interactive.
    let password = match (&config.password, &ctx.prompter) {
        (Some(saved), _) => Some(saved.clone()),
        (None, Some(prompter)) if !config.keys_only && allows(&allowed, MethodKind::Password) => {
            let _waiting = UserWait::start(&ctx.waits);
            let request = AuthPromptRequest {
                kind: PromptKind::Password,
                name: String::new(),
                instructions: String::new(),
                prompts: vec![("Password".to_string(), false)],
            };
            // No answer at all is a cancel; an empty string is a (legal) password.
            Some(prompter(request).await.and_then(|a| a.into_iter().next()).ok_or(CANCELLED)?)
        }
        _ => None,
    };
    if let Some(password) = password {
        if allows(&allowed, MethodKind::Password) {
            // Method list known before the request. With one, a failure means rejected; without
            // one (PAM-only server, no earlier step) only the post-failure list can tell, since a
            // discovery round trip is not allowed.
            let listed_before = allowed.as_ref().map(|s| s.contains(&MethodKind::Password));
            let auth = session
                .authenticate_password(user.clone(), password)
                .await
                .map_err(|e| format!("password auth: {e}"))?;
            match record(auth, &mut allowed) {
                Step::Success => return Ok(()),
                Step::Partial => password_ran = true,
                // No earlier list and `password` missing from the continue list: unsupported.
                Step::Rejected if listed_before.is_none() && !allows(&allowed, MethodKind::Password) => {}
                Step::Rejected => {
                    password_ran = true;
                    password_rejected = true;
                    last_error = "authentication rejected".to_string();
                }
            }
        }
    }

    // Non-interactive with a rejected password: nothing could answer, keep today's error.
    if !allows(&allowed, MethodKind::KeyboardInteractive) || (password_rejected && ctx.prompter.is_none()) {
        return Err(last_error);
    }
    let kbd_err = |e: russh::Error| format!("keyboard-interactive auth: {e}");
    let mut auto_answer = auto_answer_password(config, password_ran, partial_seen);
    // Once per login call: a rejected code sends later code prompts to the dialog.
    let mut totp = config.totp.clone();
    // A second attempt happens only after a wrong auto-answer, with auto-answer gone.
    'attempt: loop {
        let mut auto_answered = false;
        let mut reply = session
            .authenticate_keyboard_interactive_start(user.clone(), None)
            .await
            .map_err(kbd_err)?;
        // One extra pass so the reply to the last allowed round is still read.
        for round in 0..=KBD_MAX_ROUNDS {
            let (name, instructions, prompts) = match reply {
                Kbd::Success => return Ok(()),
                Kbd::Failure { remaining_methods, .. } => {
                    if auto_answered
                        && ctx.prompter.is_some()
                        && remaining_methods.contains(&MethodKind::KeyboardInteractive)
                    {
                        continue 'attempt;
                    }
                    return Err("authentication rejected".to_string());
                }
                Kbd::InfoRequest { .. } if round == KBD_MAX_ROUNDS => break,
                Kbd::InfoRequest { name, instructions, prompts } => (name, instructions, prompts),
            };
            let answers = if prompts.is_empty() {
                Vec::new()
            } else if let (1, true, Some(params)) = (prompts.len(), crate::totp::is_code_prompt(&prompts[0].prompt), &totp) {
                auto_answered = true;
                let code = crate::totp::code(params, crate::totp::unix_now());
                totp = None;
                vec![code]
            } else if let (1, false, false, Some(_)) = (
                prompts.len(),
                prompts[0].echo,
                // Only identities with TOTP keep the password away from code prompts; other hosts behave as before.
                config.totp.is_some() && crate::totp::is_code_prompt(&prompts[0].prompt),
                &auto_answer,
            ) {
                auto_answered = true;
                vec![auto_answer.take().unwrap_or_default()]
            } else if let Some(prompter) = &ctx.prompter {
                let prompts = prompts.into_iter().map(|p| (p.prompt, p.echo)).collect();
                let _waiting = UserWait::start(&ctx.waits);
                prompter(AuthPromptRequest { kind: PromptKind::KeyboardInteractive, name, instructions, prompts }).await.ok_or(CANCELLED)?
            } else {
                return Err(NON_INTERACTIVE.to_string());
            };
            reply = session.authenticate_keyboard_interactive_respond(answers).await.map_err(kbd_err)?;
        }
        return Err("authentication rejected".to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::SshConfig;
    use russh::keys::agent::client::{AgentClient, AgentStream};
    use russh::keys::ssh_key::{Algorithm, LineEnding, PrivateKey, PublicKey};
    use russh::{MethodKind, MethodSet};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    type Agent = AgentClient<Box<dyn AgentStream + Send + Unpin>>;

    fn random_key() -> PrivateKey {
        PrivateKey::random(&mut rand10::rng(), Algorithm::Ed25519).unwrap()
    }

    fn fp(key: &PublicKey) -> String {
        format!("pk:{}", key.fingerprint(Default::default()))
    }

    /// Test server: accepts `keys`, `password` and one keyboard-interactive round of `kbd`
    /// (prompt, expected answer) pairs; logs every attempt it sees.
    #[derive(Clone, Default)]
    struct Srv {
        keys: Vec<PublicKey>,
        password: Option<&'static str>,
        kbd: Vec<(&'static str, &'static str)>,
        methods: Option<MethodSet>,
        /// Methods listed after a failed password, when different from `methods`.
        after_password: Option<MethodSet>,
        /// Correct password gets "partial success, continue with keyboard-interactive".
        password_partial: bool,
        /// Keyboard-interactive answers every round with another zero-prompt request.
        kbd_endless: bool,
        /// With `kbd_endless`: accept once this many responses arrived.
        kbd_accept_after: Option<usize>,
        kbd_responses: usize,
        /// A second keyboard-interactive round, sent after `kbd` was answered correctly.
        kbd_then: Vec<(&'static str, &'static str)>,
        kbd_then_sent: bool,
        /// Expected answer `"<totp>"` accepts this TOTP's current or previous code.
        totp: Option<crate::totp::TotpParams>,
        /// Accepts user certificates signed by this CA.
        ca: Option<PublicKey>,
        /// A trusted certificate gets "partial success, continue with keyboard-interactive".
        cert_partial: bool,
        /// Key replies list these methods: a known key as a partial success, any other rejected.
        key_continue: Option<MethodSet>,
        log: Arc<Mutex<Vec<String>>>,
    }

    fn now_secs() -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
    }

    impl russh::server::Handler for Srv {
        type Error = russh::Error;
        async fn auth_openssh_certificate(
            &mut self,
            _: &str,
            certificate: &russh::keys::Certificate,
        ) -> Result<russh::server::Auth, Self::Error> {
            let principal = certificate.valid_principals().first().cloned().unwrap_or_default();
            self.log.lock().unwrap().push(format!("cert:{principal}"));
            let ok = self.ca.as_ref().is_some_and(|ca| certificate.signature_key() == ca.key_data());
            Ok(if ok && self.cert_partial {
                russh::server::Auth::Reject {
                    proceed_with_methods: Some(MethodSet::from(&[MethodKind::KeyboardInteractive][..])),
                    partial_success: true,
                }
            } else if ok {
                russh::server::Auth::Accept
            } else {
                russh::server::Auth::reject()
            })
        }
        async fn auth_publickey(
            &mut self,
            _: &str,
            key: &PublicKey,
        ) -> Result<russh::server::Auth, Self::Error> {
            self.log.lock().unwrap().push(fp(key));
            let ok = self.keys.iter().any(|k| k.key_data() == key.key_data());
            Ok(match self.key_continue.clone() {
                Some(methods) => {
                    russh::server::Auth::Reject { proceed_with_methods: Some(methods), partial_success: ok }
                }
                None if ok => russh::server::Auth::Accept,
                None => russh::server::Auth::reject(),
            })
        }
        async fn auth_password(
            &mut self,
            _: &str,
            password: &str,
        ) -> Result<russh::server::Auth, Self::Error> {
            self.log.lock().unwrap().push("password".into());
            Ok(if self.password == Some(password) && self.password_partial {
                russh::server::Auth::Reject {
                    proceed_with_methods: Some(MethodSet::from(&[MethodKind::KeyboardInteractive][..])),
                    partial_success: true,
                }
            } else if self.password == Some(password) {
                russh::server::Auth::Accept
            } else if self.methods.as_ref().is_none_or(|m| m.contains(&MethodKind::Password)) {
                // Like OpenSSH: a wrong password keeps `password` among the methods that can continue.
                russh::server::Auth::Reject {
                    proceed_with_methods: Some(
                        self.after_password.clone().or_else(|| self.methods.clone()).unwrap_or_else(MethodSet::all),
                    ),
                    partial_success: false,
                }
            } else {
                russh::server::Auth::reject()
            })
        }
        async fn auth_keyboard_interactive<'a>(
            &'a mut self,
            _: &str,
            _: &str,
            response: Option<russh::server::Response<'a>>,
        ) -> Result<russh::server::Auth, Self::Error> {
            if self.kbd_endless {
                self.log.lock().unwrap().push("kbdint".into());
                self.kbd_responses += usize::from(response.is_some());
                if Some(self.kbd_responses) == self.kbd_accept_after {
                    return Ok(russh::server::Auth::Accept);
                }
                return Ok(russh::server::Auth::Partial {
                    name: "".into(),
                    instructions: "".into(),
                    prompts: Vec::new().into(),
                });
            }
            if self.kbd.is_empty() {
                return Ok(russh::server::Auth::reject());
            }
            let Some(response) = response else {
                self.log.lock().unwrap().push("kbdint".into());
                let prompts: Vec<_> = self.kbd.iter().map(|(p, _)| ((*p).into(), false)).collect();
                return Ok(russh::server::Auth::Partial {
                    name: "".into(),
                    instructions: "".into(),
                    prompts: prompts.into(),
                });
            };
            let answers: Vec<String> = response.map(|b| String::from_utf8_lossy(&b).into_owned()).collect();
            for answer in &answers {
                self.log.lock().unwrap().push(format!("kbd-answer:{answer}"));
            }
            let round = if self.kbd_then_sent { &self.kbd_then } else { &self.kbd };
            let now = now_secs();
            let matches = |expected: &str, answer: &str| match (expected, &self.totp) {
                ("<totp>", Some(p)) => [now, now - p.period].iter().any(|t| crate::totp::code(p, *t) == answer),
                _ => expected == answer,
            };
            let ok = answers.len() == round.len() && round.iter().zip(&answers).all(|((_, e), a)| matches(e, a));
            if ok && !self.kbd_then_sent && !self.kbd_then.is_empty() {
                self.kbd_then_sent = true;
                let prompts: Vec<_> = self.kbd_then.iter().map(|(p, _)| ((*p).into(), false)).collect();
                return Ok(russh::server::Auth::Partial { name: "".into(), instructions: "".into(), prompts: prompts.into() });
            }
            Ok(if ok { russh::server::Auth::Accept } else { russh::server::Auth::reject() })
        }
    }

    struct Client;
    impl russh::client::Handler for Client {
        type Error = russh::Error;
        async fn check_server_key(&mut self, _: &PublicKey) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    fn config(key: Option<String>, password: Option<&str>) -> SshConfig {
        SshConfig {
            host: "test".into(),
            port: 22,
            username: "user".into(),
            private_key: key,
            password: password.map(String::from),
            ..Default::default()
        }
    }

    fn pem(key: &PrivateKey) -> String {
        key.to_openssh(LineEnding::LF).unwrap().to_string()
    }

    async fn run(srv: Srv, config: SshConfig, agent: Option<Agent>, prompter: Option<Prompter>) -> Result<(), String> {
        run_with(srv, config, agent.map(|agent| async move { Some(agent) }), prompter, UserWaits::default()).await
    }

    async fn run_with(
        srv: Srv,
        config: SshConfig,
        agent: Option<impl std::future::Future<Output = Option<Agent>> + Send>,
        prompter: Option<Prompter>,
        waits: UserWaits,
    ) -> Result<(), String> {
        let (server_io, client_io) = tokio::io::duplex(1 << 16);
        let mut server_config = russh::server::Config::default();
        server_config.keys.push(random_key());
        server_config.auth_rejection_time = std::time::Duration::ZERO;
        server_config.auth_rejection_time_initial = Some(std::time::Duration::ZERO);
        if let Some(methods) = srv.methods.clone() {
            server_config.methods = methods;
        }
        tokio::spawn(async move {
            if let Ok(running) = russh::server::run_stream(Arc::new(server_config), server_io, srv).await {
                let _ = running.await;
            }
        });
        let mut session =
            russh::client::connect_stream(Arc::new(russh::client::Config::default()), client_io, Client)
                .await
                .unwrap();
        login(&mut session, &config, LoginContext { agent, prompter, waits }).await
    }

    #[derive(Clone)]
    struct Allow;
    impl russh::keys::agent::server::Agent for Allow {}

    /// Agent that refuses every sign request, like a declined `ssh-add -c` confirm.
    #[derive(Clone)]
    struct RefuseSign;
    impl russh::keys::agent::server::Agent for RefuseSign {
        async fn confirm_request(&self, msg: russh::keys::agent::server::MessageType) -> bool {
            !matches!(msg, russh::keys::agent::server::MessageType::Sign)
        }
    }

    /// Agent that records the connection's wait count while it asks the user to confirm a signature.
    #[derive(Clone)]
    struct ConfirmWatch(UserWaits, Arc<Mutex<Vec<usize>>>);
    impl russh::keys::agent::server::Agent for ConfirmWatch {
        async fn confirm_request(&self, msg: russh::keys::agent::server::MessageType) -> bool {
            if matches!(msg, russh::keys::agent::server::MessageType::Sign) {
                self.1.lock().unwrap().push(self.0.load(Ordering::SeqCst));
            }
            true
        }
    }

    /// In-process agent holding `keys`.
    async fn agent_with(keys: &[PrivateKey]) -> Agent {
        agent_serving(keys, Allow).await
    }

    async fn agent_serving(keys: &[PrivateKey], behaviour: impl russh::keys::agent::server::Agent + Sync) -> Agent {
        let (server_io, client_io) = tokio::io::duplex(1 << 16);
        tokio::spawn(russh::keys::agent::server::serve(
            futures::stream::iter(vec![Ok::<_, std::io::Error>(server_io)]),
            behaviour,
        ));
        let mut agent = AgentClient::connect(client_io).dynamic();
        for key in keys {
            agent.add_identity(key, &[]).await.unwrap();
        }
        agent
    }

    fn count(log: &Arc<Mutex<Vec<String>>>, entry: &str) -> usize {
        log.lock().unwrap().iter().filter(|e| *e == entry).count()
    }

    fn methods(kinds: &[MethodKind]) -> Option<MethodSet> {
        Some(MethodSet::from(kinds))
    }

    #[tokio::test]
    async fn key_host_skips_agent_on_success() {
        let host_key = random_key();
        let agent_keys = [random_key(), random_key()];
        let agent = agent_with(&agent_keys).await;
        let srv = Srv { keys: vec![host_key.public_key().clone()], ..Default::default() };
        let log = srv.log.clone();
        run(srv, config(Some(pem(&host_key)), None), Some(agent), None).await.unwrap();
        assert_eq!(*log.lock().unwrap(), vec![fp(host_key.public_key())]);
    }

    #[tokio::test]
    async fn keys_only_never_sends_a_password_or_asks_for_one() {
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        let asked = Arc::new(AtomicUsize::new(0));
        let seen = asked.clone();
        let prompter: Prompter = Arc::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Some(vec!["pw".to_string()]) })
        });
        let mut keys_only = config(None, Some("pw"));
        keys_only.keys_only = true;
        let err = run(srv, keys_only, None, Some(prompter)).await.unwrap_err();
        // "authentication rejected" keeps forwards and transfers from retrying it.
        assert_eq!(err, "authentication rejected (team policy: key sign-in only)");
        assert!(!log.lock().unwrap().iter().any(|e| e == "password"), "{:?}", log.lock().unwrap());
        assert_eq!(asked.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn password_host_unchanged_without_agent() {
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        run(srv, config(None, Some("pw")), None, None).await.unwrap();
        assert_eq!(*log.lock().unwrap(), vec!["password".to_string()]);
    }

    #[tokio::test]
    async fn accepted_key_never_discovers_the_agent() {
        let host_key = random_key();
        let srv = Srv { keys: vec![host_key.public_key().clone()], ..Default::default() };
        let discovered = Arc::new(AtomicUsize::new(0));
        let seen = discovered.clone();
        let discover = async move {
            seen.fetch_add(1, Ordering::SeqCst);
            None::<Agent>
        };
        run_with(srv, config(Some(pem(&host_key)), None), Some(discover), None, UserWaits::default()).await.unwrap();
        assert_eq!(discovered.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn agent_confirmation_counts_as_waiting_on_the_user() {
        let key = random_key();
        let waits = UserWaits::default();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let agent = agent_serving(&[key.clone()], ConfirmWatch(waits.clone(), seen.clone())).await;
        let srv = Srv { keys: vec![key.public_key().clone()], ..Default::default() };
        within(run_with(srv, config(None, None), Some(async move { Some(agent) }), None, waits.clone()))
            .await
            .unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![1]);
        assert_eq!(waits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn login_prompt_counts_as_waiting_only_for_its_connection() {
        let srv = Srv { kbd: vec![("Code: ", "1")], methods: methods(&[MethodKind::PublicKey, MethodKind::KeyboardInteractive]), ..Default::default() };
        let (mine, other) = (UserWaits::default(), UserWaits::default());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (m, o, s) = (mine.clone(), other.clone(), seen.clone());
        let prompter: Prompter = Arc::new(move |_| {
            s.lock().unwrap().push((m.load(Ordering::SeqCst), o.load(Ordering::SeqCst)));
            Box::pin(async { Some(vec!["1".to_string()]) })
        });
        let no_agent = None::<std::future::Ready<Option<Agent>>>;
        within(run_with(srv, config(Some(pem(&random_key())), None), no_agent, Some(prompter), mine.clone()))
            .await
            .unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![(1, 0)]);
        assert_eq!(mine.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn agent_keys_tried_after_host_key() {
        let host_key = random_key();
        let agent_keys = [random_key(), random_key()];
        let agent = agent_with(&agent_keys).await;
        let srv = Srv { keys: vec![agent_keys[1].public_key().clone()], ..Default::default() };
        let log = srv.log.clone();
        run(srv, config(Some(pem(&host_key)), None), Some(agent), None).await.unwrap();
        let log = log.lock().unwrap().clone();
        assert_eq!(log.first(), Some(&fp(host_key.public_key())));
        assert_eq!(log.last(), Some(&fp(agent_keys[1].public_key())));
    }

    #[tokio::test]
    async fn agent_capped_at_three_when_password_saved() {
        let agent_keys: Vec<_> = (0..5).map(|_| random_key()).collect();
        let agent = agent_with(&agent_keys).await;
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        run(srv, config(None, Some("pw")), Some(agent), None).await.unwrap();
        let log = log.lock().unwrap().clone();
        let agent_attempts = log.iter().take_while(|e| *e != "password").count();
        assert_eq!(agent_attempts, 3, "{log:?}");
        assert_eq!(log.last().map(String::as_str), Some("password"));
    }

    #[tokio::test]
    async fn agent_capped_at_five_when_password_can_be_prompted() {
        let agent_keys: Vec<_> = (0..6).map(|_| random_key()).collect();
        let agent = agent_with(&agent_keys).await;
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        let prompted = log.clone();
        let prompter: Prompter = Arc::new(move |request: AuthPromptRequest| {
            assert!(matches!(request.kind, PromptKind::Password));
            prompted.lock().unwrap().push("prompt".into());
            Box::pin(async { Some(vec!["pw".to_string()]) })
        });
        within(run(srv, config(None, None), Some(agent), Some(prompter))).await.unwrap();
        let log = log.lock().unwrap().clone();
        let agent_attempts = log.iter().take_while(|e| *e != "prompt").count();
        assert_eq!(agent_attempts, 5, "{log:?}");
        assert_eq!(log[5..], ["prompt".to_string(), "password".to_string()], "{log:?}");
    }

    #[tokio::test]
    async fn rejected_saved_key_counts_against_the_agent_cap() {
        // OpenSSH's default MaxAuthTries is 6: saved key + 4 agent keys leaves one for the prompt.
        let agent_keys: Vec<_> = (0..6).map(|_| random_key()).collect();
        let agent = agent_with(&agent_keys).await;
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        let prompted = log.clone();
        let prompter: Prompter = Arc::new(move |_| {
            prompted.lock().unwrap().push("prompt".into());
            Box::pin(async { Some(vec!["pw".to_string()]) })
        });
        let saved = config(Some(pem(&random_key())), None);
        within(run(srv, saved, Some(agent), Some(prompter))).await.unwrap();
        let log = log.lock().unwrap().clone();
        let publickey_attempts = log.iter().take_while(|e| *e != "prompt").count();
        assert_eq!(publickey_attempts, 5, "{log:?}");
        assert_eq!(log[5..], ["prompt".to_string(), "password".to_string()], "{log:?}");
    }

    #[tokio::test]
    async fn fourth_of_five_agent_keys_connects_without_prompting() {
        let agent_keys: Vec<_> = (0..5).map(|_| random_key()).collect();
        let mut agent = agent_with(&agent_keys).await;
        // The test agent stores keys in a HashMap, so accept whichever key it lists fourth.
        let fourth = match &agent.request_identities().await.unwrap()[3] {
            russh::keys::agent::AgentIdentity::PublicKey { key, .. } => key.clone(),
            other => panic!("unexpected identity {other:?}"),
        };
        let srv = Srv { keys: vec![fourth.clone()], ..Default::default() };
        let log = srv.log.clone();
        let prompter: Prompter = Arc::new(|_| panic!("must not prompt"));
        within(run(srv, config(None, None), Some(agent), Some(prompter))).await.unwrap();
        let log = log.lock().unwrap();
        assert_eq!(log.len(), 4);
        assert_eq!(log.last(), Some(&fp(&fourth)));
    }

    fn totp_params(secret: &[u8]) -> crate::totp::TotpParams {
        crate::totp::TotpParams { secret: secret.to_vec(), algorithm: crate::totp::Algorithm::Sha1, digits: 6, period: 30 }
    }

    fn counting_prompter(answer: impl Fn() -> String + Send + Sync + 'static) -> (Prompter, Arc<AtomicUsize>) {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let answer = Arc::new(answer);
        let prompter: Prompter = Arc::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
            let answer = answer.clone();
            Box::pin(async move { Some(vec![answer()]) })
        });
        (prompter, calls)
    }

    #[tokio::test]
    async fn totp_auto_fills_code_prompt() {
        let srv = Srv {
            kbd: vec![("Verification code: ", "<totp>")],
            totp: Some(totp_params(b"identity-secret")),
            methods: methods(&[MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let log = srv.log.clone();
        let mut config = config(None, None);
        config.totp = Some(totp_params(b"identity-secret"));
        within(run(srv, config, None, None)).await.unwrap();
        assert_eq!(count(&log, "kbdint"), 1);
    }

    #[tokio::test]
    async fn totp_only_for_code_prompts() {
        let srv = Srv { kbd: vec![("Password: ", "pw")], methods: methods(&[MethodKind::KeyboardInteractive]), ..Default::default() };
        let log = srv.log.clone();
        let mut config = config(None, None);
        config.totp = Some(totp_params(b"identity-secret"));
        let (prompter, calls) = counting_prompter(|| "pw".into());
        within(run(srv, config, None, Some(prompter))).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(log.lock().unwrap().iter().filter(|e| e.starts_with("kbd-answer:")).count(), 1);
    }

    #[tokio::test]
    async fn password_not_sent_to_code_prompt() {
        let server_totp = totp_params(b"the-real-secret");
        let srv = Srv {
            kbd: vec![("Verification code: ", "<totp>")],
            totp: Some(server_totp.clone()),
            methods: methods(&[MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let log = srv.log.clone();
        let mut config = config(None, Some("pw"));
        config.totp = Some(totp_params(b"a-stale-secret"));
        let (prompter, calls) = counting_prompter(move || crate::totp::code(&server_totp, now_secs()));
        within(run(srv, config, None, Some(prompter))).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(count(&log, "kbd-answer:pw"), 0);
    }

    #[tokio::test]
    async fn plain_password_host_still_auto_answers_any_single_prompt() {
        let srv = Srv { kbd: vec![("Verification code: ", "pw")], methods: methods(&[MethodKind::KeyboardInteractive]), ..Default::default() };
        let log = srv.log.clone();
        within(run(srv, config(None, Some("pw")), None, None)).await.unwrap();
        assert_eq!(count(&log, "kbd-answer:pw"), 1);
    }

    #[tokio::test]
    async fn password_prompt_naming_a_host_gets_the_password_not_the_code() {
        let srv = Srv { kbd: vec![("(deploy@hotpot) Password:", "pw")], methods: methods(&[MethodKind::KeyboardInteractive]), ..Default::default() };
        let mut config = config(None, Some("pw"));
        config.totp = Some(totp_params(b"identity-secret"));
        within(run(srv, config, None, None)).await.unwrap();
    }

    #[tokio::test]
    async fn rejected_code_goes_to_dialog() {
        let server_totp = totp_params(b"the-real-secret");
        let srv = Srv {
            kbd: vec![("Verification code: ", "<totp>")],
            totp: Some(server_totp.clone()),
            methods: methods(&[MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let mut config = config(None, None);
        config.totp = Some(totp_params(b"a-stale-secret"));
        let (prompter, calls) = counting_prompter(move || crate::totp::code(&server_totp, now_secs()));
        within(run(srv, config, None, Some(prompter))).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn password_then_code_chain() {
        let srv = Srv {
            kbd: vec![("Password: ", "pw")],
            kbd_then: vec![("Verification code: ", "<totp>")],
            totp: Some(totp_params(b"identity-secret")),
            methods: methods(&[MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let mut config = config(None, Some("pw"));
        config.totp = Some(totp_params(b"identity-secret"));
        within(run(srv, config, None, None)).await.unwrap();
    }

    #[tokio::test]
    async fn kbdint_auto_answers_when_password_method_absent() {
        let srv = Srv {
            kbd: vec![("Password: ", "pw")],
            methods: methods(&[MethodKind::PublicKey, MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let log = srv.log.clone();
        run(srv, config(Some(pem(&random_key())), Some("pw")), None, None).await.unwrap();
        assert_eq!(count(&log, "password"), 0);
        assert_eq!(count(&log, "kbdint"), 1);
    }

    #[tokio::test]
    async fn kbdint_auto_answers_when_password_method_unsupported() {
        let srv = Srv {
            kbd: vec![("Password: ", "pw")],
            methods: methods(&[MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let log = srv.log.clone();
        within(run(srv, config(None, Some("pw")), None, None)).await.unwrap();
        assert_eq!(count(&log, "kbdint"), 1);
    }

    #[tokio::test]
    async fn kbdint_no_auto_answer_after_rejected_password() {
        let srv = Srv { kbd: vec![("Code: ", "123456")], ..Default::default() };
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let prompter: Prompter = Arc::new(move |request: AuthPromptRequest| {
            seen.fetch_add(1, Ordering::SeqCst);
            assert_eq!(request.prompts, vec![("Code: ".to_string(), false)]);
            Box::pin(async { Some(vec!["123456".to_string()]) })
        });
        run(srv, config(None, Some("pw")), None, Some(prompter)).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn kbdint_no_auto_answer_when_rejected_password_vanishes_from_methods() {
        let srv = Srv {
            kbd: vec![("Password: ", "pw")],
            methods: methods(&[MethodKind::PublicKey, MethodKind::Password, MethodKind::KeyboardInteractive]),
            after_password: methods(&[MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let log = srv.log.clone();
        let err = run(srv, config(Some(pem(&random_key())), Some("pw")), None, None).await.unwrap_err();
        assert_eq!(err, "authentication rejected");
        assert_eq!(count(&log, "kbdint"), 0);
    }

    #[tokio::test]
    async fn kbdint_non_interactive_fails_with_message() {
        let srv = Srv {
            kbd: vec![("Password: ", "pw"), ("Code: ", "1")],
            methods: methods(&[MethodKind::PublicKey, MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let err = run(srv, config(Some(pem(&random_key())), Some("pw")), None, None).await.unwrap_err();
        assert!(
            err.contains("This server needs an interactive login (2FA). Connect in a terminal instead."),
            "{err}"
        );
    }

    #[tokio::test]
    async fn kbdint_cancel_is_login_cancelled() {
        let srv = Srv { kbd: vec![("Code: ", "1")], methods: methods(&[MethodKind::PublicKey, MethodKind::KeyboardInteractive]), ..Default::default() };
        let prompter: Prompter = Arc::new(|_| Box::pin(async { None }));
        let err = run(srv, config(Some(pem(&random_key())), None), None, Some(prompter)).await.unwrap_err();
        assert_eq!(err, "Login cancelled");
    }

    #[tokio::test]
    async fn password_prompted_when_none_saved() {
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let prompter: Prompter = Arc::new(move |request: AuthPromptRequest| {
            s.lock().unwrap().push((request.kind, request.prompts));
            Box::pin(async { Some(vec!["pw".to_string()]) })
        });
        within(run(srv, config(None, None), None, Some(prompter))).await.unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![(PromptKind::Password, vec![("Password".to_string(), false)])]);
        assert_eq!(count(&log, "password"), 1);
    }

    #[tokio::test]
    async fn non_interactive_skips_password_prompt() {
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        assert!(within(run(srv, config(None, None), None, None)).await.is_err());
        assert_eq!(count(&log, "password"), 0);
    }

    #[tokio::test]
    async fn password_prompt_cancel_is_login_cancelled() {
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        let prompter: Prompter = Arc::new(|_| Box::pin(async { None }));
        let err = within(run(srv, config(None, None), None, Some(prompter))).await.unwrap_err();
        assert_eq!(err, "Login cancelled");
        assert_eq!(count(&log, "password"), 0);
    }

    #[tokio::test]
    async fn password_prompt_empty_answer_list_is_cancel() {
        let srv = Srv { password: Some(""), ..Default::default() };
        let log = srv.log.clone();
        let prompter: Prompter = Arc::new(|_| Box::pin(async { Some(Vec::new()) }));
        let err = within(run(srv, config(None, None), None, Some(prompter))).await.unwrap_err();
        assert_eq!(err, "Login cancelled");
        assert_eq!(count(&log, "password"), 0);
    }

    #[tokio::test]
    async fn password_prompt_counts_as_waiting_on_the_user() {
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let waits = UserWaits::default();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (w, s) = (waits.clone(), seen.clone());
        let prompter: Prompter = Arc::new(move |_| {
            s.lock().unwrap().push(w.load(Ordering::SeqCst));
            Box::pin(async { Some(vec!["pw".to_string()]) })
        });
        let no_agent = None::<std::future::Ready<Option<Agent>>>;
        within(run_with(srv, config(None, None), no_agent, Some(prompter), waits.clone())).await.unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![1]);
        assert_eq!(waits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn password_prompt_skipped_when_server_lacks_password() {
        let srv = Srv { kbd: vec![("Code: ", "1")], methods: methods(&[MethodKind::KeyboardInteractive]), ..Default::default() };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let prompter: Prompter = Arc::new(move |request: AuthPromptRequest| {
            s.lock().unwrap().push(request.kind);
            Box::pin(async { Some(vec!["1".to_string()]) })
        });
        within(run(srv, config(None, None), None, Some(prompter))).await.unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![PromptKind::KeyboardInteractive]);
    }

    #[tokio::test]
    async fn wrong_prompted_password_moves_on_to_kbdint() {
        let srv = Srv { password: Some("right"), kbd: vec![("Code: ", "1")], ..Default::default() };
        let log = srv.log.clone();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let prompter: Prompter = Arc::new(move |request: AuthPromptRequest| {
            let password = request.kind == PromptKind::Password;
            s.lock().unwrap().push(request.kind);
            Box::pin(async move { Some(vec![if password { "wrong" } else { "1" }.to_string()]) })
        });
        within(run(srv, config(None, None), None, Some(prompter))).await.unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![PromptKind::Password, PromptKind::KeyboardInteractive]);
        assert_eq!(count(&log, "password"), 1);
    }

    #[test]
    fn prompt_kind_serializes_for_the_event() {
        assert_eq!(serde_json::to_value(PromptKind::Password).unwrap(), "password");
        assert_eq!(serde_json::to_value(PromptKind::KeyboardInteractive).unwrap(), "keyboard-interactive");
    }

    #[tokio::test]
    async fn bad_key_falls_through_to_password() {
        let bad = Some("not a key".to_string());
        let srv = Srv { password: Some("pw"), ..Default::default() };
        run(srv, config(bad.clone(), Some("pw")), None, None).await.unwrap();

        let srv = Srv { password: Some("other"), ..Default::default() };
        let err = run(srv, config(bad, Some("pw")), None, None).await.unwrap_err();
        assert!(err.starts_with("decode private key"), "{err}");
        assert!(err.contains("; then: "), "{err}");
    }

    fn within<T>(f: impl std::future::Future<Output = T>) -> impl std::future::Future<Output = T> {
        async { tokio::time::timeout(std::time::Duration::from_secs(10), f).await.expect("login hung") }
    }

    #[tokio::test]
    async fn agent_sign_refusal_does_not_wedge_session() {
        let agent = agent_serving(&[random_key()], RefuseSign).await;
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        within(run(srv, config(None, Some("pw")), Some(agent), None)).await.unwrap();
        assert_eq!(count(&log, "password"), 1);
    }

    #[tokio::test]
    async fn silent_agent_is_skipped_after_timeout() {
        // The peer accepts the connection but never answers the identities request.
        let (_silent_peer, client_io) = tokio::io::duplex(1 << 16);
        let agent: Agent = AgentClient::connect(client_io).dynamic();
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        within(run(srv, config(None, Some("pw")), Some(agent), None)).await.unwrap();
        assert_eq!(count(&log, "password"), 1);
    }

    #[test]
    fn no_auto_answer_after_any_partial_success() {
        let cfg = config(None, Some("pw"));
        assert_eq!(auto_answer_password(&cfg, false, false).as_deref(), Some("pw"), "plain PAM");
        assert_eq!(auto_answer_password(&cfg, false, true), None, "after a partial success");
        assert_eq!(auto_answer_password(&cfg, true, false), None, "after the password step");
    }

    #[test]
    fn partial_success_is_not_a_rejection() {
        let mut allowed = None;
        let remaining = MethodSet::from(&[MethodKind::KeyboardInteractive][..]);
        let result = AuthResult::Failure { remaining_methods: remaining.clone(), partial_success: true };
        assert!(matches!(record(result, &mut allowed), Step::Partial));
        assert_eq!(allowed, Some(remaining));
        let result = AuthResult::Failure { remaining_methods: MethodSet::empty(), partial_success: false };
        assert!(matches!(record(result, &mut allowed), Step::Rejected));
        assert!(matches!(record(AuthResult::Success, &mut allowed), Step::Success));
    }

    #[tokio::test]
    async fn password_then_two_factor_kbdint_with_prompter() {
        let srv = Srv {
            password: Some("pw"),
            password_partial: true,
            kbd: vec![("Password: ", "pw"), ("Code: ", "1")],
            ..Default::default()
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let prompter: Prompter = Arc::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Some(vec!["pw".to_string(), "1".to_string()]) })
        });
        within(run(srv, config(None, Some("pw")), None, Some(prompter))).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn kbdint_rounds_are_capped() {
        let srv = Srv { kbd_endless: true, ..Default::default() };
        let log = srv.log.clone();
        let err = within(run(srv, config(Some(pem(&random_key())), None), None, None)).await.unwrap_err();
        assert_eq!(err, "authentication rejected");
        assert!(count(&log, "kbdint") <= KBD_MAX_ROUNDS + 1, "{:?}", log.lock().unwrap());
    }

    #[tokio::test]
    async fn kbdint_success_on_the_last_round_is_accepted() {
        let srv = Srv { kbd_endless: true, kbd_accept_after: Some(KBD_MAX_ROUNDS), ..Default::default() };
        within(run(srv, config(Some(pem(&random_key())), None), None, None)).await.unwrap();
    }

    #[tokio::test]
    async fn stale_auto_answer_falls_back_to_prompter() {
        let srv = Srv {
            kbd: vec![("Password: ", "fresh")],
            methods: methods(&[MethodKind::PublicKey, MethodKind::KeyboardInteractive]),
            ..Default::default()
        };
        let log = srv.log.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let prompter: Prompter = Arc::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Some(vec!["fresh".to_string()]) })
        });
        within(run(srv, config(Some(pem(&random_key())), Some("stale")), None, Some(prompter)))
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(count(&log, "kbdint"), 2);
    }

    // ---- user certificates ----

    use crate::keys::tests::sign_cert;
    use russh::keys::ssh_key::certificate::{CertType, Certificate};

    fn with_cert(key: &PrivateKey, cert: &Certificate) -> SshConfig {
        SshConfig { certificate: Some(cert.to_openssh().unwrap()), ..config(Some(pem(key)), None) }
    }

    #[tokio::test]
    async fn saved_certificate_logs_in_to_a_certificate_only_server() {
        let (ca, key) = (random_key(), random_key());
        let cert = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        let srv = Srv { ca: Some(ca.public_key().clone()), ..Default::default() };
        let log = srv.log.clone();
        within(run(srv, with_cert(&key, &cert), None, None)).await.unwrap();
        assert_eq!(count(&log, "cert:deploy"), 1);
    }

    #[tokio::test]
    async fn rsa_certificate_logs_in() {
        let ca = random_key();
        let key = PrivateKey::random(&mut rand10::rng(), Algorithm::Rsa { hash: None }).unwrap();
        let cert = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        let srv = Srv { ca: Some(ca.public_key().clone()), ..Default::default() };
        within(run(srv, with_cert(&key, &cert), None, None)).await.unwrap();
    }

    #[tokio::test]
    async fn rejected_certificate_falls_back_to_the_key() {
        let (ca, key) = (random_key(), random_key());
        let cert = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        let srv = Srv { keys: vec![key.public_key().clone()], ..Default::default() };
        let log = srv.log.clone();
        within(run(srv, with_cert(&key, &cert), None, None)).await.unwrap();
        assert_eq!(count(&log, "cert:deploy"), 1);
        assert_eq!(count(&log, &fp(key.public_key())), 1);
    }

    #[tokio::test]
    async fn rejected_certificate_counts_against_the_agent_cap() {
        // Certificate + key + 3 agent keys leaves one of OpenSSH's 6 default tries for the prompt.
        let (ca, key) = (random_key(), random_key());
        let cert = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        let agent_keys: Vec<_> = (0..6).map(|_| random_key()).collect();
        let agent = agent_with(&agent_keys).await;
        let srv = Srv { password: Some("pw"), ..Default::default() };
        let log = srv.log.clone();
        let prompted = log.clone();
        let prompter: Prompter = Arc::new(move |_| {
            prompted.lock().unwrap().push("prompt".into());
            Box::pin(async { Some(vec!["pw".to_string()]) })
        });
        within(run(srv, with_cert(&key, &cert), Some(agent), Some(prompter))).await.unwrap();
        let log = log.lock().unwrap().clone();
        let publickey_attempts = log.iter().take_while(|e| *e != "prompt").count();
        assert_eq!(publickey_attempts, 5, "{log:?}");
        assert_eq!(log[5..], ["prompt".to_string(), "password".to_string()], "{log:?}");
    }

    #[tokio::test]
    async fn no_key_request_after_the_certificate_leaves_only_a_second_factor() {
        let (ca, key) = (random_key(), random_key());
        let cert = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        let srv =
            Srv { ca: Some(ca.public_key().clone()), cert_partial: true, kbd: vec![("Code: ", "1")], ..Default::default() };
        let log = srv.log.clone();
        let prompter: Prompter = Arc::new(|_| Box::pin(async { Some(vec!["1".to_string()]) }));
        within(run(srv, with_cert(&key, &cert), None, Some(prompter))).await.unwrap();
        assert_eq!(count(&log, &fp(key.public_key())), 0, "{:?}", log.lock().unwrap());
    }

    #[tokio::test]
    async fn keys_only_still_answers_a_second_factor_after_the_key() {
        let (ca, key) = (random_key(), random_key());
        let cert = sign_cert(&key, &ca, CertType::User, 0, u64::MAX);
        let srv =
            Srv { ca: Some(ca.public_key().clone()), cert_partial: true, kbd: vec![("Code: ", "1")], ..Default::default() };
        let prompter: Prompter = Arc::new(|_| Box::pin(async { Some(vec!["1".to_string()]) }));
        let mut config = with_cert(&key, &cert);
        config.keys_only = true;
        within(run(srv, config, None, Some(prompter))).await.unwrap();
    }

    #[tokio::test]
    async fn keys_only_rejected_key_never_reaches_keyboard_interactive() {
        let srv = Srv { keys: vec![random_key().public_key().clone()], kbd: vec![("Password: ", "pw")], ..Default::default() };
        let log = srv.log.clone();
        let prompter: Prompter = Arc::new(|_| Box::pin(async { Some(vec!["pw".to_string()]) }));
        let key = random_key();
        let mut config = config(Some(pem(&key)), None);
        config.keys_only = true;
        let err = within(run(srv, config, None, Some(prompter))).await.unwrap_err();
        assert_eq!(err, "authentication rejected (team policy: key sign-in only)");
        assert_eq!(count(&log, &fp(key.public_key())), 1, "{:?}", log.lock().unwrap());
        assert!(!log.lock().unwrap().iter().any(|e| e.starts_with("kbd") || e == "prompt"), "{:?}", log.lock().unwrap());
    }

    #[tokio::test]
    async fn keys_only_rejected_key_dropping_publickey_from_the_list_is_still_refused() {
        let srv = Srv {
            key_continue: Some(MethodSet::from(&[MethodKind::KeyboardInteractive][..])),
            kbd: vec![("Password: ", "pw")],
            ..Default::default()
        };
        let log = srv.log.clone();
        let prompter: Prompter = Arc::new(|_| Box::pin(async { Some(vec!["pw".to_string()]) }));
        let mut config = config(Some(pem(&random_key())), None);
        config.keys_only = true;
        let err = within(run(srv, config, None, Some(prompter))).await.unwrap_err();
        assert_eq!(err, "authentication rejected (team policy: key sign-in only)");
        assert!(!log.lock().unwrap().iter().any(|e| e.starts_with("kbd") || e == "prompt"), "{:?}", log.lock().unwrap());
    }

    #[tokio::test]
    async fn keys_only_skips_the_password_after_a_key_partial_and_answers_the_code() {
        let key = random_key();
        let srv = Srv {
            keys: vec![key.public_key().clone()],
            key_continue: Some(MethodSet::from(&[MethodKind::Password, MethodKind::KeyboardInteractive][..])),
            password: Some("pw"),
            kbd: vec![("Code: ", "1")],
            ..Default::default()
        };
        let log = srv.log.clone();
        let prompter: Prompter = Arc::new(|_| Box::pin(async { Some(vec!["1".to_string()]) }));
        let mut config = config(Some(pem(&key)), None);
        config.keys_only = true;
        within(run(srv, config, None, Some(prompter))).await.unwrap();
        assert_eq!(count(&log, "password"), 0, "{:?}", log.lock().unwrap());
    }

    #[tokio::test]
    async fn expired_certificate_is_skipped() {
        let (ca, key) = (random_key(), random_key());
        let cert = sign_cert(&key, &ca, CertType::User, 0, 1_000_000_000);
        let srv = Srv { keys: vec![key.public_key().clone()], ca: Some(ca.public_key().clone()), ..Default::default() };
        let log = srv.log.clone();
        within(run(srv, with_cert(&key, &cert), None, None)).await.unwrap();
        assert_eq!(count(&log, "cert:deploy"), 0);
    }

    #[tokio::test]
    async fn expired_certificate_is_named_when_login_fails() {
        let (ca, key) = (random_key(), random_key());
        let cert = sign_cert(&key, &ca, CertType::User, 0, 1_000_000_000);
        let srv = Srv { ca: Some(ca.public_key().clone()), ..Default::default() };
        let err = within(run(srv, with_cert(&key, &cert), None, None)).await.unwrap_err();
        assert!(err.ends_with(" (the key's certificate expired on 2001-09-09)"), "{err}");
    }

    /// An agent offering `plain` keys and then one certificate (for `cert_key`), signing with them.
    async fn cert_agent(plain: Vec<PrivateKey>, cert_key: PrivateKey, cert: Certificate) -> Agent {
        use russh::keys::ssh_key::encoding::Encode;
        use signature::Signer;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut io, client_io) = tokio::io::duplex(1 << 16);
        let put = |out: &mut Vec<u8>, bytes: &[u8]| {
            out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
            out.extend_from_slice(bytes);
        };
        tokio::spawn(async move {
            let cert_blob = cert.to_bytes().unwrap();
            loop {
                let mut len = [0u8; 4];
                if io.read_exact(&mut len).await.is_err() {
                    break;
                }
                let mut msg = vec![0u8; u32::from_be_bytes(len) as usize];
                io.read_exact(&mut msg).await.unwrap();
                let mut out = Vec::new();
                match msg[0] {
                    11 => {
                        out.push(12);
                        out.extend_from_slice(&((plain.len() + 1) as u32).to_be_bytes());
                        for k in &plain {
                            put(&mut out, &k.public_key().to_bytes().unwrap());
                            put(&mut out, b"");
                        }
                        put(&mut out, &cert_blob);
                        put(&mut out, b"cert");
                    }
                    13 => {
                        let take = |r: &mut &[u8]| {
                            let n = u32::from_be_bytes(r[..4].try_into().unwrap()) as usize;
                            let v = r[4..4 + n].to_vec();
                            *r = &r[4 + n..];
                            v
                        };
                        let mut r = &msg[1..];
                        let (blob, data) = (take(&mut r), take(&mut r));
                        let key = if blob == cert_blob {
                            &cert_key
                        } else {
                            plain.iter().find(|k| k.public_key().to_bytes().unwrap() == blob).unwrap()
                        };
                        let sig: russh::keys::ssh_key::Signature = key.try_sign(&data).unwrap();
                        out.push(14);
                        put(&mut out, &sig.encode_vec().unwrap());
                    }
                    _ => out.push(5),
                }
                let mut frame = (out.len() as u32).to_be_bytes().to_vec();
                frame.extend_from_slice(&out);
                if io.write_all(&frame).await.is_err() {
                    break;
                }
            }
        });
        AgentClient::connect(client_io).dynamic()
    }

    #[tokio::test]
    async fn agent_certificate_is_tried_before_plain_keys() {
        let (ca, cert_key) = (random_key(), random_key());
        let cert = sign_cert(&cert_key, &ca, CertType::User, 0, u64::MAX);
        let agent = cert_agent((0..4).map(|_| random_key()).collect(), cert_key, cert).await;
        // A saved password caps the agent at 3 tries; the certificate comes 5th from the agent.
        let srv = Srv { ca: Some(ca.public_key().clone()), ..Default::default() };
        let log = srv.log.clone();
        within(run(srv, config(None, Some("wrong")), Some(agent), None)).await.unwrap();
        assert_eq!(log.lock().unwrap().first().map(String::as_str), Some("cert:deploy"));
    }
}
