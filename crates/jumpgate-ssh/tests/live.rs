//! Tests against a real OpenSSH server. Skipped unless these are set:
//!
//! JUMPGATE_SSH_TEST_PORT   port of an sshd on 127.0.0.1 (password + pubkey auth, TCP forwarding on)
//! JUMPGATE_SSH_TEST_USER / JUMPGATE_SSH_TEST_PASSWORD
//! JUMPGATE_SSH_TEST_KEY    path to an unencrypted private key authorized for the user
//! JUMPGATE_SSH_TEST_ENC_KEY path to a key encrypted with the passphrase "keypass"
//! JUMPGATE_SSH_TEST_KBD_PORT (optional) sshd allowing keyboard-interactive only
//! JUMPGATE_SSH_TEST_RSA_KEY (optional) an authorized RSA key, for the SSH agent test
//!
//! The agent tests also need OpenSSH's `ssh-agent` and `ssh-add`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use jumpgate_ssh::client::{LoginPrompt, SecretKind, SecretPrompt, SshError};
use jumpgate_ssh::known_hosts::KnownHosts;
use jumpgate_ssh::shell::{open_shell, ShellEvent};
use jumpgate_ssh::{forward, Auth, HopSpec, HostKeyPrompt, Interaction, KbdPrompt, SshConnection};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;

struct Env {
    port: u16,
    user: String,
    password: String,
    key: String,
    enc_key: String,
}

fn env() -> Option<Env> {
    Some(Env {
        port: std::env::var("JUMPGATE_SSH_TEST_PORT").ok()?.parse().ok()?,
        user: std::env::var("JUMPGATE_SSH_TEST_USER").ok()?,
        password: std::env::var("JUMPGATE_SSH_TEST_PASSWORD").ok()?,
        key: std::env::var("JUMPGATE_SSH_TEST_KEY").ok()?,
        enc_key: std::env::var("JUMPGATE_SSH_TEST_ENC_KEY").ok()?,
    })
}

#[derive(Default)]
struct TestUi {
    reject_host: bool,
    password: Option<String>,
    passphrase: Option<String>,
    host_prompts: AtomicUsize,
    secret_prompts: AtomicUsize,
    /// Secrets reported as accepted: (hop, kind, value).
    accepted: std::sync::Mutex<Vec<(usize, SecretKind, String)>>,
    /// Answer for login prompts: (user, password).
    login: Option<(String, String)>,
    login_prompts: AtomicUsize,
    /// Logins reported as accepted: (hop, user, password that worked).
    logins: std::sync::Mutex<Vec<(usize, String, Option<String>)>>,
}

#[async_trait]
impl Interaction for TestUi {
    async fn verify_host_key(&self, p: HostKeyPrompt) -> bool {
        assert!(p.fingerprint.starts_with("SHA256:"));
        self.host_prompts.fetch_add(1, Ordering::SeqCst);
        !self.reject_host
    }
    async fn keyboard_interactive(&self, _p: KbdPrompt) -> Option<Vec<String>> {
        None
    }
    async fn ask_login(&self, p: LoginPrompt) -> Option<(String, Zeroizing<String>)> {
        assert!(p.username.is_none() && !p.retry);
        self.login_prompts.fetch_add(1, Ordering::SeqCst);
        self.login.clone().map(|(u, pw)| (u, Zeroizing::new(pw)))
    }
    async fn login_accepted(&self, hop: usize, username: &str, password: Option<&Zeroizing<String>>) {
        self.logins.lock().unwrap().push((hop, username.to_string(), password.map(|p| p.to_string())));
    }
    async fn secret_accepted(&self, hop: usize, kind: SecretKind, secret: &Zeroizing<String>) {
        self.accepted.lock().unwrap().push((hop, kind, secret.to_string()));
    }
    async fn ask_secret(&self, p: SecretPrompt) -> Option<Zeroizing<String>> {
        self.secret_prompts.fetch_add(1, Ordering::SeqCst);
        match p.kind {
            SecretKind::Password => self.password.clone().map(Zeroizing::new),
            SecretKind::KeyPassphrase => self.passphrase.clone().map(Zeroizing::new),
        }
    }
}

fn hop(e: &Env, host: &str, auth: Vec<Auth>, allow_prompt: bool) -> HopSpec {
    HopSpec {
        label: host.into(),
        host: host.into(),
        port: e.port,
        username: e.user.clone(),
        auth,
        allow_prompt,
        keepalive_secs: 0,
        forward_agent: None,
    }
}

fn kh(dir: &tempfile::TempDir) -> Arc<KnownHosts> {
    Arc::new(KnownHosts::new(dir.path().join("known_hosts")))
}

async fn run_echo(conn: &SshConnection) -> String {
    run_command(conn, "echo marker-$((40+2))").await
}

/// Runs `cmd` in a login shell and returns everything the shell printed.
async fn run_command(conn: &SshConnection, cmd: &str) -> String {
    let (w, mut r) = open_shell(conn, "xterm-256color", 80, 24, None).await.unwrap();
    w.write(format!("{cmd}; exit\n").into_bytes()).await.unwrap();
    let mut out = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, r.next()).await {
        match ev {
            ShellEvent::Output(d) => out.extend(d),
            ShellEvent::Exit(_) => break,
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tokio::test]
async fn password_login_shell_and_host_key_memory() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let ui = Arc::new(TestUi::default());
    let auth = vec![Auth::Password(Zeroizing::new(e.password.clone()))];
    let conn = SshConnection::connect(vec![hop(&e, "127.0.0.1", auth, false)], kh(&dir), ui.clone()).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
    conn.disconnect().await;
    assert_eq!(ui.host_prompts.load(Ordering::SeqCst), 1);

    // Second time the host key is remembered.
    let auth = vec![Auth::Password(Zeroizing::new(e.password.clone()))];
    let conn = SshConnection::connect(vec![hop(&e, "127.0.0.1", auth, false)], kh(&dir), ui.clone()).await.unwrap();
    conn.disconnect().await;
    assert_eq!(ui.host_prompts.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn rejected_host_key_and_wrong_password() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let ui = Arc::new(TestUi { reject_host: true, ..Default::default() });
    let auth = vec![Auth::Password(Zeroizing::new(e.password.clone()))];
    let err = SshConnection::connect(vec![hop(&e, "127.0.0.1", auth, false)], kh(&dir), ui).await.err().unwrap();
    assert!(matches!(err, SshError::HostKeyRejected(_)), "{err:?}");

    let ui = Arc::new(TestUi::default());
    let auth = vec![Auth::Password(Zeroizing::new("wrong".into()))];
    let err = SshConnection::connect(vec![hop(&e, "127.0.0.1", auth, false)], kh(&dir), ui).await.err().unwrap();
    assert!(matches!(err, SshError::AuthFailed { .. }), "{err:?}");
}

#[tokio::test]
async fn prompts_for_password_when_none_stored() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let ui = Arc::new(TestUi { password: Some(e.password.clone()), ..Default::default() });
    let conn = SshConnection::connect(vec![hop(&e, "127.0.0.1", vec![], true)], kh(&dir), ui.clone()).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 1);
    assert_eq!(*ui.accepted.lock().unwrap(), [(0, SecretKind::Password, e.password.clone())]);
}

#[tokio::test]
async fn asks_for_user_name_and_password_when_none_is_set() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let no_user = |port: u16, prompt: bool| HopSpec { username: String::new(), port, ..hop(&e, "127.0.0.1", vec![], prompt) };

    // Password server: the typed password is used straight away.
    let ui = Arc::new(TestUi { login: Some((e.user.clone(), e.password.clone())), ..Default::default() });
    let conn = SshConnection::connect(vec![no_user(e.port, true)], kh(&dir), ui.clone()).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
    assert_eq!(ui.login_prompts.load(Ordering::SeqCst), 1);
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 0);
    assert_eq!(*ui.logins.lock().unwrap(), [(0, e.user.clone(), Some(e.password.clone()))]);
    assert!(ui.accepted.lock().unwrap().is_empty(), "reported as a login, not as a plain password");

    // Wrong password typed with the user name: asked again for the password only.
    let ui = Arc::new(TestUi {
        login: Some((e.user.clone(), "wrong".into())),
        password: Some(e.password.clone()),
        ..Default::default()
    });
    let conn = SshConnection::connect(vec![no_user(e.port, true)], kh(&dir), ui.clone()).await.unwrap();
    conn.disconnect().await;
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 1);
    assert_eq!(*ui.logins.lock().unwrap(), [(0, e.user.clone(), Some(e.password.clone()))]);

    // Keyboard-interactive-only server answers its "Password:" with the typed one.
    if let Some(kbd) = std::env::var("JUMPGATE_SSH_TEST_KBD_PORT").ok().and_then(|p| p.parse().ok()) {
        let ui = Arc::new(TestUi { login: Some((e.user.clone(), e.password.clone())), ..Default::default() });
        let conn = SshConnection::connect(vec![no_user(kbd, true)], kh(&dir), ui.clone()).await.unwrap();
        conn.disconnect().await;
        assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 0);
        assert_eq!(*ui.logins.lock().unwrap(), [(0, e.user.clone(), Some(e.password.clone()))]);
    }

    // Without prompting allowed, no user name means failure, not a guess.
    let ui = Arc::new(TestUi::default());
    let err = SshConnection::connect(vec![no_user(e.port, false)], kh(&dir), ui.clone()).await.err().unwrap();
    assert!(matches!(err, SshError::AuthFailed { .. }), "{err:?}");
    assert_eq!(ui.login_prompts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn wrong_typed_password_is_not_reported() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    // The prompt always answers "wrong": three tries, then failure, nothing accepted.
    let ui = Arc::new(TestUi { password: Some("wrong".into()), ..Default::default() });
    let err = SshConnection::connect(vec![hop(&e, "127.0.0.1", vec![], true)], kh(&dir), ui.clone()).await.err().unwrap();
    assert!(matches!(err, SshError::AuthFailed { .. }), "{err:?}");
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 3);
    assert!(ui.accepted.lock().unwrap().is_empty());
}

#[tokio::test]
async fn keyboard_interactive_only_server() {
    let Some(e) = env() else { return };
    let Some(port) = std::env::var("JUMPGATE_SSH_TEST_KBD_PORT").ok().and_then(|p| p.parse::<u16>().ok()) else { return };
    let dir = tempfile::tempdir().unwrap();
    let kbd_hop = |auth, prompt| HopSpec { port, ..hop(&e, "127.0.0.1", auth, prompt) };

    // Stored password answers the "Password:" question without any prompt.
    let ui = Arc::new(TestUi::default());
    let auth = vec![Auth::Password(Zeroizing::new(e.password.clone()))];
    let conn = SshConnection::connect(vec![kbd_hop(auth, false)], kh(&dir), ui.clone()).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 0);

    // No stored password: asked as a normal password prompt, and reported once accepted.
    let ui = Arc::new(TestUi { password: Some(e.password.clone()), ..Default::default() });
    let conn = SshConnection::connect(vec![kbd_hop(vec![], true)], kh(&dir), ui.clone()).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 1);
    assert_eq!(*ui.accepted.lock().unwrap(), [(0, SecretKind::Password, e.password.clone())]);

    // A wrong stored password leads to a prompt (marked as a retry).
    let ui = Arc::new(TestUi { password: Some(e.password.clone()), ..Default::default() });
    let auth = vec![Auth::Password(Zeroizing::new("stale".into()))];
    let conn = SshConnection::connect(vec![kbd_hop(auth, true)], kh(&dir), ui.clone()).await.unwrap();
    conn.disconnect().await;
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 1);
    assert_eq!(ui.accepted.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn key_logins_including_encrypted_key_prompt() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let ui = Arc::new(TestUi::default());
    let text = Zeroizing::new(std::fs::read_to_string(&e.key).unwrap());
    let auth = vec![Auth::PrivateKey { text, passphrase: None }];
    let conn = SshConnection::connect(vec![hop(&e, "127.0.0.1", auth, false)], kh(&dir), ui).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));

    let ui = Arc::new(TestUi { passphrase: Some("keypass".into()), ..Default::default() });
    let auth = vec![Auth::KeyFile { path: e.enc_key.clone().into(), passphrase: None }];
    let conn = SshConnection::connect(vec![hop(&e, "127.0.0.1", auth, true)], kh(&dir), ui.clone()).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 1);
    assert_eq!(*ui.accepted.lock().unwrap(), [(0, SecretKind::KeyPassphrase, "keypass".to_string())]);
}

/// A private ssh-agent for one test, killed on drop.
struct TestAgent {
    child: std::process::Child,
    socket: std::path::PathBuf,
    _dir: tempfile::TempDir,
}

impl TestAgent {
    /// `None` when OpenSSH's ssh-agent is not installed.
    fn start(keys: &[&str]) -> Option<Self> {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("agent.sock");
        let child = std::process::Command::new("ssh-agent")
            .arg("-D")
            .arg("-a")
            .arg(&socket)
            .stdout(std::process::Stdio::null())
            .spawn()
            .ok()?;
        let agent = Self { child, socket, _dir: dir };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !agent.socket.exists() {
            assert!(std::time::Instant::now() < deadline, "ssh-agent did not start");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        // ssh-add reads passphrases through SSH_ASKPASS: the encrypted test
        // key's is "keypass".
        let askpass = agent._dir.path().join("askpass.sh");
        std::fs::write(&askpass, "#!/bin/sh\necho keypass\n").unwrap();
        std::fs::set_permissions(&askpass, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
        for key in keys {
            let status = std::process::Command::new("ssh-add")
                .arg(key)
                .env("SSH_AUTH_SOCK", &agent.socket)
                .env("SSH_ASKPASS", &askpass)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env("DISPLAY", ":0")
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(status.success(), "ssh-add {key}");
        }
        Some(agent)
    }

    fn location(&self) -> jumpgate_ssh::agent::AgentLocation {
        jumpgate_ssh::agent::AgentLocation::Path(self.socket.clone())
    }
}

impl Drop for TestAgent {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[tokio::test]
async fn agent_login_and_forwarding() {
    let Some(e) = env() else { return };
    let Some(agent) = TestAgent::start(&[&e.key]) else { return };
    let keys = jumpgate_ssh::agent::list_keys(&agent.location()).await.unwrap();
    assert_eq!(keys.len(), 1);
    assert!(keys[0].fingerprint.starts_with("SHA256:"));

    // Logs in with the agent's key alone; no prompts allowed.
    let dir = tempfile::tempdir().unwrap();
    let ui = Arc::new(TestUi::default());
    let spec = HopSpec {
        forward_agent: Some(agent.location()),
        ..hop(&e, "127.0.0.1", vec![Auth::Agent(agent.location())], false)
    };
    let conn = SshConnection::connect(vec![spec], kh(&dir), ui.clone()).await.unwrap();
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 0);
    // With forwarding, the server sees the same key.
    let out = run_command(&conn, "ssh-add -l").await;
    assert!(out.contains(&keys[0].fingerprint), "{out}");

    // Without forwarding the server has no agent.
    let conn = SshConnection::connect(vec![hop(&e, "127.0.0.1", vec![Auth::Agent(agent.location())], false)], kh(&dir), ui)
        .await
        .unwrap();
    let out = run_command(&conn, "ssh-add -l; echo status=$?").await;
    assert!(!out.contains(&keys[0].fingerprint) && out.contains("status=2"), "{out}");

    // RSA keys are signed with rsa-sha2 (OpenSSH no longer accepts ssh-rsa).
    let Ok(rsa) = std::env::var("JUMPGATE_SSH_TEST_RSA_KEY") else { return };
    let agent = TestAgent::start(&[&rsa]).unwrap();
    let ui = Arc::new(TestUi::default());
    let spec = hop(&e, "127.0.0.1", vec![Auth::Agent(agent.location())], false);
    let conn = SshConnection::connect(vec![spec], kh(&dir), ui).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
}

#[tokio::test]
async fn encrypted_key_file_is_used_through_the_agent() {
    let Some(e) = env() else { return };
    let Some(agent) = TestAgent::start(&[&e.enc_key]) else { return };
    let dir = tempfile::tempdir().unwrap();
    // The passphrase prompt would be answered with "cancel": it must not come.
    let ui = Arc::new(TestUi::default());
    let auth = vec![Auth::KeyFile { path: e.enc_key.clone().into(), passphrase: None }, Auth::Agent(agent.location())];
    let conn = SshConnection::connect(vec![hop(&e, "127.0.0.1", auth, true)], kh(&dir), ui.clone()).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
    assert_eq!(ui.secret_prompts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn empty_or_missing_agent_falls_back_to_password() {
    let Some(e) = env() else { return };
    let Some(agent) = TestAgent::start(&[]) else { return };
    assert!(jumpgate_ssh::agent::list_keys(&agent.location()).await.unwrap().is_empty());
    let missing = jumpgate_ssh::agent::AgentLocation::Path("/nonexistent/agent.sock".into());
    assert!(jumpgate_ssh::agent::list_keys(&missing).await.is_err());

    let dir = tempfile::tempdir().unwrap();
    let auth = vec![
        Auth::Agent(missing),
        Auth::Agent(agent.location()),
        Auth::Password(Zeroizing::new(e.password.clone())),
    ];
    let ui = Arc::new(TestUi::default());
    let conn = SshConnection::connect(vec![hop(&e, "127.0.0.1", auth, false)], kh(&dir), ui).await.unwrap();
    assert!(run_echo(&conn).await.contains("marker-42"));
}

#[tokio::test]
async fn jump_host_then_forwards() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let ui = Arc::new(TestUi::default());
    let key = Zeroizing::new(std::fs::read_to_string(&e.key).unwrap());
    let hops = vec![
        hop(&e, "127.0.0.1", vec![Auth::Password(Zeroizing::new(e.password.clone()))], false),
        // Second hop is reached through the first one.
        hop(&e, "localhost", vec![Auth::PrivateKey { text: key, passphrase: None }], false),
    ];
    let conn = Arc::new(SshConnection::connect(hops, kh(&dir), ui).await.unwrap());
    assert!(run_echo(&conn).await.contains("marker-42"));

    // Local forward to the sshd itself: we should read its version banner.
    let fwd = forward::local(conn.clone(), "127.0.0.1", 0, "127.0.0.1".into(), e.port).await.unwrap();
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", fwd.bound_port)).await.unwrap();
    let mut buf = [0u8; 7];
    s.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"SSH-2.0");
    fwd.stop().await;

    // SOCKS5 proxy through the server.
    let socks = forward::dynamic(conn.clone(), "127.0.0.1", 0).await.unwrap();
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", socks.bound_port)).await.unwrap();
    s.write_all(&[5, 1, 0]).await.unwrap();
    let mut r = [0u8; 2];
    s.read_exact(&mut r).await.unwrap();
    let mut req = vec![5, 1, 0, 1, 127, 0, 0, 1];
    req.extend_from_slice(&e.port.to_be_bytes());
    s.write_all(&req).await.unwrap();
    let mut rep = [0u8; 10];
    s.read_exact(&mut rep).await.unwrap();
    assert_eq!(rep[1], 0, "SOCKS connect failed");
    s.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"SSH-2.0");

    // Remote forward: the server listens and sends connections back to a local listener.
    let local = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_port = local.local_addr().unwrap().port();
    let rfwd = forward::remote(conn.clone(), "127.0.0.1", 0, "127.0.0.1".into(), local_port).await.unwrap();
    let accept = tokio::spawn(async move {
        let (mut sock, _) = local.accept().await.unwrap();
        sock.write_all(b"pong").await.unwrap();
    });
    let (w, mut r) = open_shell(&conn, "dumb", 80, 24, None).await.unwrap();
    let cmd = format!("exec 3<>/dev/tcp/127.0.0.1/{}; head -c4 <&3; echo; exit\n", rfwd.bound_port);
    w.write(cmd.into_bytes()).await.unwrap();
    let mut out = Vec::new();
    while let Ok(Some(ShellEvent::Output(d))) =
        tokio::time::timeout(std::time::Duration::from_secs(10), r.next()).await
    {
        out.extend(d);
    }
    accept.await.unwrap();
    assert!(String::from_utf8_lossy(&out).contains("pong"));
    conn.disconnect().await;
}

async fn sftp_session(e: &Env, dir: &tempfile::TempDir) -> (SshConnection, jumpgate_ssh::sftp::SftpClient, String) {
    let ui = Arc::new(TestUi::default());
    let auth = vec![Auth::Password(Zeroizing::new(e.password.clone()))];
    let conn = SshConnection::connect(vec![hop(e, "127.0.0.1", auth, false)], kh(dir), ui).await.unwrap();
    let sftp = jumpgate_ssh::sftp::SftpClient::open(&conn).await.unwrap();
    let home = sftp.home().await.unwrap();
    let work = jumpgate_ssh::sftp::join(&home, &format!("ca-test-{}-{}", std::process::id(), dir.path().file_name().unwrap().to_string_lossy()));
    sftp.mkdir(&work).await.unwrap();
    (conn, sftp, work)
}

/// Every file below `root` with its contents, by relative path.
fn tree(root: &std::path::Path) -> std::collections::BTreeMap<String, Vec<u8>> {
    fn walk(dir: &std::path::Path, rel: &str, out: &mut std::collections::BTreeMap<String, Vec<u8>>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let e = e.unwrap();
            let name = format!("{rel}{}", e.file_name().to_string_lossy());
            let md = std::fs::symlink_metadata(e.path()).unwrap();
            if md.is_dir() {
                out.insert(format!("{name}/"), Vec::new());
                walk(&e.path(), &format!("{name}/"), out);
            } else if md.is_file() {
                out.insert(name, std::fs::read(e.path()).unwrap());
            }
        }
    }
    let mut out = Default::default();
    walk(root, "", &mut out);
    out
}

fn collect_progress() -> (Arc<std::sync::Mutex<Vec<jumpgate_ssh::transfer::Progress>>>, impl Fn(&jumpgate_ssh::transfer::Progress) + Sync) {
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = seen.clone();
    (seen, move |p: &jumpgate_ssh::transfer::Progress| sink.lock().unwrap().push(p.clone()))
}

#[tokio::test]
async fn sftp_browse_upload_download() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let (_conn, sftp, work) = sftp_session(&e, &dir).await;
    let cancel = jumpgate_ssh::transfer::CancelFlag::default();

    let data: Vec<u8> = (0..700_000u32).map(|i| (i % 251) as u8).collect();
    let local = dir.path().join("up.bin");
    std::fs::write(&local, &data).unwrap();
    let remote = jumpgate_ssh::sftp::join(&work, "up.bin");
    let (seen, progress) = collect_progress();
    let report = sftp.upload(&local, &remote, &cancel, &progress).await.unwrap();
    assert_eq!((report.files, report.bytes), (1, data.len() as u64));
    let last = seen.lock().unwrap().last().cloned().unwrap();
    assert_eq!((last.done, last.total, last.files_done, last.files_total), (data.len() as u64, data.len() as u64, 1, 1));

    let listing = sftp.list(&work).await.unwrap();
    assert_eq!(listing.len(), 1);
    assert_eq!(listing[0].size, data.len() as u64);

    let renamed = jumpgate_ssh::sftp::join(&work, "renamed.bin");
    sftp.rename(&remote, &renamed).await.unwrap();
    let back = dir.path().join("down.bin");
    sftp.download(&renamed, &back, &cancel, &|_| {}).await.unwrap();
    assert_eq!(std::fs::read(&back).unwrap(), data);

    sftp.remove(&work).await.unwrap();
    assert!(!sftp.list(&sftp.home().await.unwrap()).await.unwrap().iter().any(|e| e.path == work));
}

#[tokio::test]
async fn sftp_folder_upload_and_download() {
    use std::os::unix::fs::PermissionsExt;
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let (conn, sftp, work) = sftp_session(&e, &dir).await;
    let cancel = jumpgate_ssh::transfer::CancelFlag::default();

    // A project folder: nested folders, an empty one, an executable, many
    // small files, a big one, and a link to a folder (not followed).
    let proj = dir.path().join("proj");
    std::fs::create_dir_all(proj.join("src/deep")).unwrap();
    std::fs::create_dir_all(proj.join("empty")).unwrap();
    std::fs::create_dir_all(proj.join("many")).unwrap();
    std::fs::write(proj.join("README"), b"hello").unwrap();
    std::fs::write(proj.join("run.sh"), b"#!/bin/sh\necho ran\n").unwrap();
    std::fs::set_permissions(proj.join("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let big: Vec<u8> = (0..1_500_000u32).map(|i| (i % 253) as u8).collect();
    std::fs::write(proj.join("src/deep/big.bin"), &big).unwrap();
    for i in 0..30 {
        std::fs::write(proj.join(format!("many/f{i:02}.txt")), format!("file {i}")).unwrap();
    }
    std::os::unix::fs::symlink(proj.join("src"), proj.join("loop")).unwrap();

    let remote = jumpgate_ssh::sftp::join(&work, "proj");
    let (seen, progress) = collect_progress();
    let report = sftp.upload(&proj, &remote, &cancel, &progress).await.unwrap();
    assert_eq!(report.files, 33, "{report:?}");
    assert!(report.failed.is_empty(), "{report:?}");
    assert_eq!(report.skipped, ["proj/loop (link to a folder)"]);
    {
        let seen = seen.lock().unwrap();
        assert!(seen.first().unwrap().scanning);
        let last = seen.last().unwrap();
        assert_eq!((last.files_done, last.files_total), (33, 33));
        assert_eq!(last.done, last.total);
        assert_eq!(last.total, report.bytes);
    }
    let out = run_command(&conn, &format!("cd {remote} && ls -d empty && ./run.sh && cat many/f07.txt; echo; sha256sum src/deep/big.bin")).await;
    assert!(out.contains("empty") && out.contains("ran") && out.contains("file 7"), "{out}");

    // Uploading again merges into the existing folder.
    std::fs::write(proj.join("README"), b"changed").unwrap();
    let again = sftp.upload(&proj, &remote, &cancel, &|_| {}).await.unwrap();
    assert_eq!(again.files, 33);

    // Download it back: identical tree, executable still executable.
    let back = dir.path().join("back");
    std::fs::create_dir(&back).unwrap();
    let (seen, progress) = collect_progress();
    let report = sftp.download(&remote, &back.join("proj"), &cancel, &progress).await.unwrap();
    assert_eq!(report.files, 33);
    assert!(seen.lock().unwrap().iter().any(|p| p.scanning && p.files_total > 0));
    let mut expected = tree(&proj);
    expected.remove("loop/");
    expected.retain(|k, _| !k.starts_with("loop/"));
    assert_eq!(tree(&back.join("proj")), expected);
    let mode = std::fs::metadata(back.join("proj/run.sh")).unwrap().permissions().mode();
    assert!(mode & 0o100 != 0, "mode {mode:o}");

    // A file the server won't let us read is reported; the rest is copied
    // and no empty file is left behind. A link to a folder is skipped.
    run_command(&conn, &format!("chmod 000 {remote}/many/f03.txt && ln -s src {remote}/srclink")).await;
    let back2 = dir.path().join("back2");
    let report = sftp.download(&remote, &back2, &cancel, &|_| {}).await.unwrap();
    assert_eq!((report.files, report.failed_count), (32, 1), "{report:?}");
    assert_eq!(report.failed[0].path, "proj/many/f03.txt");
    assert!(report.failed[0].error.contains("ermission"), "{report:?}");
    assert!(!back2.join("many/f03.txt").exists());
    assert!(back2.join("many/f04.txt").exists());
    assert_eq!(report.skipped, ["proj/srclink (link to a folder)"]);

    run_command(&conn, &format!("chmod 644 {remote}/many/f03.txt")).await;
    sftp.remove(&work).await.unwrap();
}

#[tokio::test]
async fn sftp_cancel_removes_the_partial_file() {
    let Some(e) = env() else { return };
    let dir = tempfile::tempdir().unwrap();
    let (_conn, sftp, work) = sftp_session(&e, &dir).await;
    let data = vec![7u8; 20_000_000];
    let local = dir.path().join("big.bin");
    std::fs::write(&local, &data).unwrap();
    let remote = jumpgate_ssh::sftp::join(&work, "big.bin");

    // Cancel as soon as the first bytes are through.
    let cancel = jumpgate_ssh::transfer::CancelFlag::default();
    let stop = |p: &jumpgate_ssh::transfer::Progress| {
        if p.done > 0 {
            cancel.cancel()
        }
    };
    let err = sftp.upload(&local, &remote, &cancel, &stop).await.unwrap_err();
    assert!(err.downcast_ref::<jumpgate_ssh::transfer::Cancelled>().is_some(), "{err:#}");
    assert!(sftp.list(&work).await.unwrap().is_empty(), "partial upload left behind");

    let fine = jumpgate_ssh::transfer::CancelFlag::default();
    sftp.upload(&local, &remote, &fine, &|_| {}).await.unwrap();
    let cancel = jumpgate_ssh::transfer::CancelFlag::default();
    let stop = |p: &jumpgate_ssh::transfer::Progress| {
        if p.done > 0 {
            cancel.cancel()
        }
    };
    let back = dir.path().join("back.bin");
    let err = sftp.download(&remote, &back, &cancel, &stop).await.unwrap_err();
    assert!(err.downcast_ref::<jumpgate_ssh::transfer::Cancelled>().is_some(), "{err:#}");
    assert!(!back.exists(), "partial download left behind");
    sftp.remove(&work).await.unwrap();
}
