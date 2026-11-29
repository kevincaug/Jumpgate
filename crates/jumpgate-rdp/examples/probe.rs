//! Tries one RDP logon and prints the outcome (for checking error reporting).
//! Usage: cargo run -p jumpgate-rdp --example probe -- <port> <user> <password>
use async_trait::async_trait;
use jumpgate_rdp::cert::{CertPrompt, CertStore};
use jumpgate_rdp::session::CertVerifier;
use jumpgate_rdp::{connect, RdpParams};

struct Accept;
#[async_trait]
impl CertVerifier for Accept {
    async fn verify(&self, _: CertPrompt) -> bool {
        true
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let port: u16 = a[0].parse().unwrap();
    let params = RdpParams {
        host: "127.0.0.1".into(),
        port,
        username: a[1].clone(),
        password: zeroize::Zeroizing::new(a[2].clone()),
        domain: None,
        width: 800,
        height: 600,
        scale_factor: 100,
        client_name: "probe".into(),
        clipboard: false,
    };
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let addr = tcp.local_addr().unwrap();
    let store = CertStore::new(std::env::temp_dir().join("ca-probe-certs.json"));
    match connect(tcp, addr, &params, &store, &Accept, true).await {
        Ok(c) => println!("OK {:?}", c.desktop_size()),
        Err(e) => println!("ERR [logon_failed={}] {e:#}", e.downcast_ref::<jumpgate_rdp::session::RdpError>().is_some_and(|e| matches!(e, jumpgate_rdp::session::RdpError::LogonFailed(_)))),
    }
}
