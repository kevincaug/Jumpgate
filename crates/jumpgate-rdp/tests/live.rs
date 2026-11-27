//! Live test against a real RDP server (e.g. xrdp). Skipped unless
//! JUMPGATE_RDP_TEST_PORT, JUMPGATE_RDP_TEST_USER and JUMPGATE_RDP_TEST_PASSWORD are set
//! (server on 127.0.0.1). JUMPGATE_RDP_TEST_CLIPBOARD=1 also checks clipboard
//! sharing; it types `xclip` commands into a focused terminal on the server.
//! JUMPGATE_RDP_TEST_NLA_PORT points at a server with NLA (e.g. FreeRDP's shadow
//! server) to check that rejected logons are reported as such. JUMPGATE_RDP_TEST_DUMP=<path> writes the final screen as
//! raw RGBA (convert with: magick -size WxH -depth 8 rgba:<path> out.png).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use jumpgate_rdp::cert::{CertPrompt, CertStore};
use jumpgate_rdp::session::{CertVerifier, MSG_FRAME};
use jumpgate_rdp::{connect, run, Input, Output, RdpParams};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

struct Accept(AtomicUsize);

#[async_trait]
impl CertVerifier for Accept {
    async fn verify(&self, p: CertPrompt) -> bool {
        assert!(p.fingerprint.len() == 95, "{}", p.fingerprint);
        self.0.fetch_add(1, Ordering::SeqCst);
        true
    }
}

struct Screen {
    w: usize,
    h: usize,
    px: Vec<u8>,
}

impl Screen {
    fn apply(&mut self, msg: &[u8]) {
        assert_eq!(msg[0], MSG_FRAME);
        let rd = |i: usize| u16::from_le_bytes([msg[i], msg[i + 1]]) as usize;
        let (x, y, w, h) = (rd(1), rd(3), rd(5), rd(7));
        for row in 0..h {
            let src = &msg[9 + row * w * 4..9 + (row + 1) * w * 4];
            let dst = ((y + row) * self.w + x) * 4;
            self.px[dst..dst + w * 4].copy_from_slice(src);
        }
    }
    fn distinct_colors(&self) -> usize {
        let mut set = std::collections::HashSet::new();
        for p in self.px.chunks(4).step_by(7) {
            set.insert([p[0], p[1], p[2]]);
        }
        set.len()
    }
}

#[tokio::test]
async fn logs_on_draws_and_takes_input() {
    let (Ok(port), Ok(user), Ok(password)) = (
        std::env::var("JUMPGATE_RDP_TEST_PORT"),
        std::env::var("JUMPGATE_RDP_TEST_USER"),
        std::env::var("JUMPGATE_RDP_TEST_PASSWORD"),
    ) else {
        return;
    };
    let port: u16 = port.parse().unwrap();
    let dir = std::env::temp_dir().join(format!("jumpgate-rdp-live-{}", std::process::id()));
    let certs = CertStore::new(dir.join("certs.json"));
    let verifier = Accept(AtomicUsize::new(0));
    let params = RdpParams {
        host: "127.0.0.1".into(),
        port,
        username: user,
        password: Zeroizing::new(password),
        domain: None,
        width: 1024,
        height: 768,
        scale_factor: 100,
        client_name: "ca-test".into(),
        clipboard: true,
    };

    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let local = tcp.local_addr().unwrap();
    let connected = connect(tcp, local, &params, &certs, &verifier, false).await.expect("connect");
    assert_eq!(verifier.0.load(Ordering::SeqCst), 1);
    assert_eq!(connected.desktop_size(), (1024, 768));

    let (tx, rx) = mpsc::unbounded_channel();
    let screen = Arc::new(std::sync::Mutex::new(Screen { w: 1024, h: 768, px: vec![0; 1024 * 768 * 4] }));
    let frames = Arc::new(AtomicUsize::new(0));
    let clips = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let (s2, f2, c2) = (screen.clone(), frames.clone(), clips.clone());
    // The session future is not Send, so like the app it runs on its own thread.
    let session = spawn_thread(move || run(connected, rx, move |out| match out {
        Output::Frame(msg) => {
            f2.fetch_add(1, Ordering::SeqCst);
            s2.lock().unwrap().apply(&msg);
        }
        Output::ClipboardText(t) => c2.lock().unwrap().push(t),
        Output::DesktopSize { width, height } => {
            let mut s = s2.lock().unwrap();
            *s = Screen { w: width as usize, h: height as usize, px: vec![0; width as usize * height as usize * 4] };
        }
        _ => {}
    }));

    // Wait for the desktop (xterm on a coloured background) to be drawn.
    for _ in 0..100 {
        if screen.lock().unwrap().distinct_colors() > 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(frames.load(Ordering::SeqCst) > 0, "no frames received");
    assert!(screen.lock().unwrap().distinct_colors() > 3, "screen looks blank");

    // Click into the xterm and type a command.
    tx.send(Input::MouseMove { x: 200, y: 100 }).unwrap();
    tx.send(Input::MouseButton { button: 0, down: true }).unwrap();
    tx.send(Input::MouseButton { button: 0, down: false }).unwrap();
    let before = frames.load(Ordering::SeqCst);
    // "echo hi" + Enter as scancodes
    for sc in [0x12u16, 0x2E, 0x23, 0x18, 0x39, 0x23, 0x17, 0x1C] {
        tx.send(Input::Key { scancode: sc, down: true }).unwrap();
        tx.send(Input::Key { scancode: sc, down: false }).unwrap();
    }
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(frames.load(Ordering::SeqCst) > before, "typing produced no screen updates");

    // Clipboard, server -> here: copy on the server with xclip (if installed there).
    if std::env::var("JUMPGATE_RDP_TEST_CLIPBOARD").is_ok() {
        type_text(&tx, "echo -n remote-clip-42 | xclip -selection clipboard\n");
        let got = wait_for(|| clips.lock().unwrap().iter().any(|t| t == "remote-clip-42")).await;
        assert!(got, "remote copy did not reach the local side: {:?}", clips.lock().unwrap());

        // Clipboard, here -> server: offer text, paste it into a file on the server.
        let out = format!("/tmp/ca-clip-{}.txt", std::process::id());
        tx.send(Input::ClipboardText("local clip\nline 2".into())).unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        type_text(&tx, &format!("xclip -o -selection clipboard > {out}\n"));
        let pasted = wait_for(|| std::fs::read_to_string(&out).is_ok_and(|t| !t.is_empty())).await;
        let text = std::fs::read_to_string(&out).unwrap_or_default();
        let _ = std::fs::remove_file(&out);
        assert!(pasted, "local text was not pasted on the server");
        assert_eq!(text.replace("\r\n", "\n"), "local clip\nline 2");
    }

    if let Ok(path) = std::env::var("JUMPGATE_RDP_TEST_DUMP") {
        let s = screen.lock().unwrap();
        std::fs::write(&path, &s.px).unwrap();
        println!("screen {}x{} written to {path}", s.w, s.h);
    }

    // Second connection: certificate is now trusted, no prompt.
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let local = tcp.local_addr().unwrap();
    let c2 = connect(tcp, local, &params, &certs, &verifier, false).await.expect("reconnect");
    assert_eq!(verifier.0.load(Ordering::SeqCst), 1);
    drop(c2);

    tx.send(Input::Close).unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(10), session).await;
    println!("session ended: {ended:?}");
    let _ = std::fs::remove_dir_all(dir);
}

fn spawn_thread<F, Fut>(make: F) -> tokio::sync::oneshot::Receiver<Fut::Output>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: std::future::Future,
    Fut::Output: Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let _ = tx.send(rt.block_on(make()));
    });
    rx
}

async fn wait_for(mut cond: impl FnMut() -> bool) -> bool {
    for _ in 0..50 {
        if cond() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    false
}

/// Types ASCII text as US-layout scancodes.
fn type_text(tx: &mpsc::UnboundedSender<Input>, text: &str) {
    const SHIFT: u16 = 0x2A;
    for ch in text.chars() {
        let (code, shift) = match ch {
            'a'..='z' => (b"\x1e\x30\x2e\x20\x12\x21\x22\x23\x17\x24\x25\x26\x32\x31\x18\x19\x10\x13\x1f\x14\x16\x2f\x11\x2d\x15\x2c"[(ch as u8 - b'a') as usize] as u16, false),
            '1'..='9' => ((ch as u8 - b'1' + 2) as u16, false),
            '0' => (0x0B, false),
            ' ' => (0x39, false),
            '\n' => (0x1C, false),
            '-' => (0x0C, false),
            '_' => (0x0C, true),
            '.' => (0x34, false),
            '>' => (0x34, true),
            '/' => (0x35, false),
            '|' => (0x2B, true),
            c => panic!("no scancode for {c:?}"),
        };
        if shift {
            tx.send(Input::Key { scancode: SHIFT, down: true }).unwrap();
        }
        tx.send(Input::Key { scancode: code, down: true }).unwrap();
        tx.send(Input::Key { scancode: code, down: false }).unwrap();
        if shift {
            tx.send(Input::Key { scancode: SHIFT, down: false }).unwrap();
        }
    }
}

#[tokio::test]
async fn nla_rejects_wrong_password_as_logon_failure() {
    let (Ok(port), Ok(user), Ok(password)) = (
        std::env::var("JUMPGATE_RDP_TEST_NLA_PORT"),
        std::env::var("JUMPGATE_RDP_TEST_USER"),
        std::env::var("JUMPGATE_RDP_TEST_PASSWORD"),
    ) else {
        return;
    };
    let port: u16 = port.parse().unwrap();
    let dir = std::env::temp_dir().join(format!("jumpgate-rdp-nla-{}", std::process::id()));
    let certs = CertStore::new(dir.join("certs.json"));
    let verifier = Accept(AtomicUsize::new(0));
    let attempt = |password: String| RdpParams {
        host: "127.0.0.1".into(),
        port,
        username: user.clone(),
        password: Zeroizing::new(password),
        domain: None,
        width: 800,
        height: 600,
        scale_factor: 100,
        client_name: "ca-test".into(),
        clipboard: false,
    };
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let local = tcp.local_addr().unwrap();
    let err = connect(tcp, local, &attempt("not-the-password".into()), &certs, &verifier, false).await.err().unwrap();
    match err.downcast_ref::<jumpgate_rdp::session::RdpError>() {
        Some(jumpgate_rdp::session::RdpError::LogonFailed(reason)) => assert!(reason.contains("incorrect"), "{reason}"),
        _ => panic!("expected a logon failure, got {err:#}"),
    }

    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let local = tcp.local_addr().unwrap();
    let ok = connect(tcp, local, &attempt(password), &certs, &verifier, false).await.expect("NLA logon");
    assert_eq!(ok.desktop_size(), (800, 600));
    let _ = std::fs::remove_dir_all(dir);
}
