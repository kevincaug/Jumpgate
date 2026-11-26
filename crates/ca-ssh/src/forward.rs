//! Port forwarding over an established SSH connection:
//! local (`-L`), remote (`-R`) and dynamic SOCKS5 (`-D`).

use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, bail, Context, Result};
use russh::client::Msg;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

use crate::client::SshConnection;

/// Remote (`-R`) forwards registered on a connection: maps the server-side
/// listening port to the local destination that incoming channels go to.
#[derive(Clone, Default)]
pub struct RemoteForwards {
    map: Arc<Mutex<HashMap<u32, (String, u16)>>>,
}

impl RemoteForwards {
    pub(crate) fn dispatch(&self, channel: russh::Channel<Msg>, addr: &str, port: u32) {
        let dest = self.map.lock().unwrap().get(&port).cloned();
        let Some((host, dport)) = dest else {
            tracing::warn!("unexpected forwarded connection for {addr}:{port}");
            return;
        };
        tokio::spawn(async move {
            match TcpStream::connect((host.as_str(), dport)).await {
                Ok(mut tcp) => {
                    let mut ch = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut ch).await;
                }
                Err(e) => {
                    tracing::warn!("remote forward to {host}:{dport} failed: {e}");
                    let _ = channel.close().await;
                }
            }
        });
    }
}

/// A running forward. Stops when [`Forward::stop`] is called or it is dropped.
pub struct Forward {
    /// Human-readable description, e.g. `127.0.0.1:8080 → db:5432`.
    pub description: String,
    /// The port actually listened on (useful when 0 was requested).
    pub bound_port: u16,
    task: Option<JoinHandle<()>>,
    remote: Option<(Arc<SshConnection>, String, u32)>,
}

impl Forward {
    pub async fn stop(mut self) {
        self.shutdown().await;
    }

    async fn shutdown(&mut self) {
        if let Some(t) = self.task.take() {
            t.abort();
        }
        if let Some((conn, addr, port)) = self.remote.take() {
            conn.remote_forwards().map.lock().unwrap().remove(&port);
            let _ = conn.handle().cancel_tcpip_forward(addr, port).await;
        }
    }
}

impl Drop for Forward {
    fn drop(&mut self) {
        if let Some(t) = self.task.take() {
            t.abort();
        }
        if let Some((conn, addr, port)) = self.remote.take() {
            conn.remote_forwards().map.lock().unwrap().remove(&port);
            if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn(async move {
                    let _ = conn.handle().cancel_tcpip_forward(addr, port).await;
                });
            }
        }
    }
}

/// `ssh -L bind:port:dest:dport` — listen locally, connect to `dest` from the server.
pub async fn local(
    conn: Arc<SshConnection>,
    bind_host: &str,
    bind_port: u16,
    dest_host: String,
    dest_port: u16,
) -> Result<Forward> {
    let listener = TcpListener::bind((bind_host, bind_port))
        .await
        .with_context(|| format!("cannot listen on {bind_host}:{bind_port}"))?;
    let bound_port = listener.local_addr()?.port();
    let description = format!("{bind_host}:{bound_port} → {dest_host}:{dest_port}");
    let task = tokio::spawn(async move {
        while let Ok((mut tcp, peer)) = listener.accept().await {
            let conn = conn.clone();
            let dest_host = dest_host.clone();
            tokio::spawn(async move {
                let _ = tcp.set_nodelay(true);
                let ch = conn
                    .handle()
                    .channel_open_direct_tcpip(dest_host.clone(), dest_port.into(), peer.ip().to_string(), peer.port().into())
                    .await;
                match ch {
                    Ok(ch) => {
                        let mut stream = ch.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
                    }
                    Err(e) => tracing::warn!("forward to {dest_host}:{dest_port} refused: {e}"),
                }
            });
        }
    });
    Ok(Forward { description, bound_port, task: Some(task), remote: None })
}

/// `ssh -R bind:port:dest:dport` — the server listens, connections come back
/// through the tunnel and are connected to `dest` from this machine.
pub async fn remote(
    conn: Arc<SshConnection>,
    bind_host: &str,
    bind_port: u16,
    dest_host: String,
    dest_port: u16,
) -> Result<Forward> {
    let port = conn
        .handle()
        .tcpip_forward(bind_host, bind_port.into())
        .await
        .map_err(|e| anyhow!("the server refused to listen on {bind_host}:{bind_port}: {e}"))?;
    let port = if bind_port == 0 { port } else { bind_port.into() };
    conn.remote_forwards().map.lock().unwrap().insert(port, (dest_host.clone(), dest_port));
    Ok(Forward {
        description: format!("server {bind_host}:{port} → {dest_host}:{dest_port}"),
        bound_port: port as u16,
        task: None,
        remote: Some((conn, bind_host.to_string(), port)),
    })
}

/// `ssh -D bind:port` — a local SOCKS5 proxy whose connections leave from the server.
pub async fn dynamic(conn: Arc<SshConnection>, bind_host: &str, bind_port: u16) -> Result<Forward> {
    let listener = TcpListener::bind((bind_host, bind_port))
        .await
        .with_context(|| format!("cannot listen on {bind_host}:{bind_port}"))?;
    let bound_port = listener.local_addr()?.port();
    let description = format!("SOCKS5 {bind_host}:{bound_port}");
    let task = tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let conn = conn.clone();
            tokio::spawn(async move {
                if let Err(e) = socks5(tcp, conn).await {
                    tracing::debug!("SOCKS connection ended: {e:#}");
                }
            });
        }
    });
    Ok(Forward { description, bound_port, task: Some(task), remote: None })
}

/// Minimal SOCKS5 server (RFC 1928): no authentication, CONNECT only.
async fn socks5(mut tcp: TcpStream, conn: Arc<SshConnection>) -> Result<()> {
    let _ = tcp.set_nodelay(true);
    let (host, port) = socks5_handshake(&mut tcp).await?;
    match conn.handle().channel_open_direct_tcpip(host.clone(), port.into(), "127.0.0.1", 0).await {
        Ok(ch) => {
            // Success, bound address 0.0.0.0:0.
            tcp.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
            let mut stream = ch.into_stream();
            tokio::io::copy_bidirectional(&mut tcp, &mut stream).await?;
            Ok(())
        }
        Err(e) => {
            // 0x05: connection refused.
            tcp.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
            bail!("{host}:{port}: {e}")
        }
    }
}

/// Reads the greeting and CONNECT request; returns the requested destination.
pub(crate) async fn socks5_handshake<S: AsyncReadExt + AsyncWriteExt + Unpin>(s: &mut S) -> Result<(String, u16)> {
    let mut head = [0u8; 2];
    s.read_exact(&mut head).await?;
    if head[0] != 5 {
        bail!("not a SOCKS5 client");
    }
    let mut methods = vec![0u8; head[1] as usize];
    s.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        s.write_all(&[5, 0xff]).await?;
        bail!("client requires SOCKS authentication");
    }
    s.write_all(&[5, 0]).await?;

    let mut req = [0u8; 4];
    s.read_exact(&mut req).await?;
    if req[1] != 1 {
        // Command not supported.
        s.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
        bail!("only CONNECT is supported");
    }
    let host = match req[3] {
        1 => {
            let mut a = [0u8; 4];
            s.read_exact(&mut a).await?;
            Ipv4Addr::from(a).to_string()
        }
        3 => {
            let len = s.read_u8().await? as usize;
            let mut name = vec![0u8; len];
            s.read_exact(&mut name).await?;
            String::from_utf8(name).context("invalid host name")?
        }
        4 => {
            let mut a = [0u8; 16];
            s.read_exact(&mut a).await?;
            Ipv6Addr::from(a).to_string()
        }
        t => bail!("unknown address type {t}"),
    };
    let port = s.read_u16().await?;
    Ok((host, port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn socks5_domain_connect_request() {
        let (mut client, mut server) = tokio::io::duplex(256);
        let srv = tokio::spawn(async move { socks5_handshake(&mut server).await.unwrap() });
        client.write_all(&[5, 1, 0]).await.unwrap();
        let mut reply = [0u8; 2];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [5, 0]);
        let mut req = vec![5, 1, 0, 3, 11];
        req.extend_from_slice(b"example.com");
        req.extend_from_slice(&443u16.to_be_bytes());
        client.write_all(&req).await.unwrap();
        assert_eq!(srv.await.unwrap(), ("example.com".to_string(), 443));
    }
}
