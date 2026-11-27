use russh::client::Msg;
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf};

use crate::client::{SshConnection, SshError};

/// What a shell channel produced.
pub enum ShellEvent {
    Output(Vec<u8>),
    Exit(Option<u32>),
}

/// The writable side of an interactive shell (keyboard input, resizes).
pub struct ShellWriter {
    inner: ChannelWriteHalf<Msg>,
}

impl ShellWriter {
    pub async fn write(&self, data: Vec<u8>) -> Result<(), SshError> {
        Ok(self.inner.data_bytes(data).await?)
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<(), SshError> {
        Ok(self.inner.window_change(cols, rows, 0, 0).await?)
    }

    pub async fn close(&self) {
        let _ = self.inner.eof().await;
        let _ = self.inner.close().await;
    }
}

/// The readable side of an interactive shell.
pub struct ShellReader {
    inner: ChannelReadHalf,
    exit_status: Option<u32>,
    done: bool,
}

impl ShellReader {
    /// Waits for the next chunk of output. Returns `Exit` once, when the
    /// channel closes; after that, `None`.
    pub async fn next(&mut self) -> Option<ShellEvent> {
        loop {
            match self.inner.wait().await {
                Some(ChannelMsg::Data { data }) => return Some(ShellEvent::Output(data.to_vec())),
                Some(ChannelMsg::ExtendedData { data, .. }) => return Some(ShellEvent::Output(data.to_vec())),
                Some(ChannelMsg::ExitStatus { exit_status }) => self.exit_status = Some(exit_status),
                Some(ChannelMsg::Close) | None => {
                    if self.done {
                        return None;
                    }
                    self.done = true;
                    return Some(ShellEvent::Exit(self.exit_status));
                }
                Some(_) => {}
            }
        }
    }
}

/// Opens a login shell with a PTY on the target server.
pub async fn open_shell(
    conn: &SshConnection,
    term: &str,
    cols: u32,
    rows: u32,
    startup_command: Option<&str>,
) -> Result<(ShellWriter, ShellReader), SshError> {
    let channel = conn.handle().channel_open_session().await?;
    if conn.forwards_agent() {
        channel.agent_forward(false).await?;
    }
    channel.request_pty(true, term, cols, rows, 0, 0, &[]).await?;
    channel.request_shell(true).await?;
    let (read, write) = channel.split();
    let writer = ShellWriter { inner: write };
    if let Some(cmd) = startup_command.map(str::trim).filter(|c| !c.is_empty()) {
        writer.write(format!("{cmd}\n").into_bytes()).await?;
    }
    Ok((writer, ShellReader { inner: read, exit_status: None, done: false }))
}
