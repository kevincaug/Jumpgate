//! Text clipboard sharing over the CLIPRDR virtual channel.
//!
//! IronRDP calls the [`CliprdrBackend`] from inside the channel processor, where
//! nothing can be sent. The backend therefore only forwards events to the
//! session loop, which owns the active stage and answers through
//! [`ClipboardState`].

use ironrdp_cliprdr::backend::CliprdrBackend;
use ironrdp_cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest, FileContentsResponse,
    FormatDataRequest, FormatDataResponse, LockDataId, OwnedFormatDataResponse,
};
use tokio::sync::mpsc;

/// Text larger than this is not transferred.
const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug)]
pub(crate) enum ClipEvent {
    /// The channel is initialising and needs our current format list.
    RequestFormatList,
    /// Something was copied on the server; these formats are available.
    RemoteCopy(Vec<ClipboardFormatId>),
    /// The server is pasting and wants our data in this format.
    DataRequest(ClipboardFormatId),
    /// Data we asked for (after a remote copy) has arrived.
    DataResponse { ok: bool, data: Vec<u8> },
}

#[derive(Debug)]
pub(crate) struct ChannelBackend {
    tx: mpsc::UnboundedSender<ClipEvent>,
    temp_dir: String,
}

impl ChannelBackend {
    pub(crate) fn new(tx: mpsc::UnboundedSender<ClipEvent>) -> Self {
        Self { tx, temp_dir: std::env::temp_dir().display().to_string() }
    }

    fn send(&self, ev: ClipEvent) {
        let _ = self.tx.send(ev);
    }
}

ironrdp_core::impl_as_any!(ChannelBackend);

impl CliprdrBackend for ChannelBackend {
    fn temporary_directory(&self) -> &str {
        &self.temp_dir
    }

    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::USE_LONG_FORMAT_NAMES
    }

    fn on_ready(&mut self) {}

    fn on_request_format_list(&mut self) {
        self.send(ClipEvent::RequestFormatList);
    }

    fn on_process_negotiated_capabilities(&mut self, _capabilities: ClipboardGeneralCapabilityFlags) {}

    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        self.send(ClipEvent::RemoteCopy(available_formats.iter().map(|f| f.id()).collect()));
    }

    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        self.send(ClipEvent::DataRequest(request.format));
    }

    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        self.send(ClipEvent::DataResponse { ok: !response.is_error(), data: response.data().to_vec() });
    }

    // Only text is shared, so files are never offered or requested.
    fn on_file_contents_request(&mut self, _request: FileContentsRequest) {}
    fn on_file_contents_response(&mut self, _response: FileContentsResponse<'_>) {}
    fn on_lock(&mut self, _data_id: LockDataId) {}
    fn on_unlock(&mut self, _data_id: LockDataId) {}
}

/// What the session loop should do with the clipboard channel.
#[derive(Debug, PartialEq)]
pub(crate) enum ClipAction {
    /// Announce these formats as available on our side.
    Advertise(Vec<ClipboardFormat>),
    /// Ask the server for its clipboard in this format.
    Fetch(ClipboardFormatId),
    /// Answer a paste request from the server.
    Reply(Box<OwnedFormatDataResponse>),
    /// Remote text to put on the local clipboard.
    ToLocal(String),
    Nothing,
}

/// Clipboard bookkeeping for one session.
#[derive(Default)]
pub(crate) struct ClipboardState {
    /// Local text the server has been told about (None after a remote copy).
    local: Option<String>,
    /// The last text received from the server, to avoid echoing it back.
    last_remote: Option<String>,
    requested: Option<ClipboardFormatId>,
}

fn text_formats() -> Vec<ClipboardFormat> {
    vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]
}

/// Windows expects CRLF line endings on its clipboard.
fn to_remote(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\n', "\r\n")
}

fn to_local(text: &str) -> String {
    if cfg!(windows) {
        text.to_string()
    } else {
        text.replace("\r\n", "\n")
    }
}

impl ClipboardState {
    /// The user's local clipboard holds `text` (sent by the UI when the
    /// session gets focus). Advertises it unless the server already has it.
    pub(crate) fn local_text(&mut self, text: String) -> ClipAction {
        if text.is_empty() || text.len() > MAX_TEXT_BYTES {
            return ClipAction::Nothing;
        }
        let normalized = to_local(&text);
        if self.local.as_deref() == Some(normalized.as_str()) || self.last_remote.as_deref() == Some(normalized.as_str()) {
            return ClipAction::Nothing;
        }
        self.local = Some(normalized);
        ClipAction::Advertise(text_formats())
    }

    pub(crate) fn handle(&mut self, ev: ClipEvent) -> ClipAction {
        match ev {
            ClipEvent::RequestFormatList => {
                ClipAction::Advertise(if self.local.is_some() { text_formats() } else { Vec::new() })
            }
            ClipEvent::RemoteCopy(formats) => {
                // The server now owns the clipboard.
                self.local = None;
                let pick = [ClipboardFormatId::CF_UNICODETEXT, ClipboardFormatId::CF_TEXT]
                    .into_iter()
                    .find(|f| formats.contains(f));
                match pick {
                    Some(f) => {
                        self.requested = Some(f);
                        ClipAction::Fetch(f)
                    }
                    None => ClipAction::Nothing,
                }
            }
            ClipEvent::DataRequest(format) => {
                let response = match (&self.local, format) {
                    (Some(t), ClipboardFormatId::CF_UNICODETEXT) => FormatDataResponse::new_unicode_string(&to_remote(t)),
                    (Some(t), ClipboardFormatId::CF_TEXT) => FormatDataResponse::new_string(&to_remote(t)),
                    _ => FormatDataResponse::new_error(),
                };
                ClipAction::Reply(Box::new(response))
            }
            ClipEvent::DataResponse { ok, data } => {
                let format = self.requested.take();
                if !ok || data.len() > MAX_TEXT_BYTES {
                    return ClipAction::Nothing;
                }
                let response = FormatDataResponse::new_data(data);
                let text = match format {
                    Some(ClipboardFormatId::CF_UNICODETEXT) => response.to_unicode_string().ok(),
                    Some(ClipboardFormatId::CF_TEXT) => response.to_string().ok(),
                    _ => None,
                };
                match text.map(|t| to_local(t.trim_end_matches('\0'))) {
                    Some(t) if !t.is_empty() => {
                        self.last_remote = Some(t.clone());
                        ClipAction::ToLocal(t)
                    }
                    _ => ClipAction::Nothing,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(s: &str) -> Vec<u8> {
        let mut v: Vec<u8> = s.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
        v.extend([0, 0]);
        v
    }

    #[test]
    fn remote_copy_is_fetched_and_not_echoed_back() {
        let mut st = ClipboardState::default();
        let formats = vec![ClipboardFormatId::new(49_000), ClipboardFormatId::CF_UNICODETEXT];
        assert_eq!(st.handle(ClipEvent::RemoteCopy(formats)), ClipAction::Fetch(ClipboardFormatId::CF_UNICODETEXT));
        let got = st.handle(ClipEvent::DataResponse { ok: true, data: utf16("héllo\r\nwörld") });
        let expected = if cfg!(windows) { "héllo\r\nwörld" } else { "héllo\nwörld" };
        assert_eq!(got, ClipAction::ToLocal(expected.into()));
        // The UI writes it to the local clipboard and later reports it back: no echo.
        assert_eq!(st.local_text(expected.into()), ClipAction::Nothing);
    }

    #[test]
    fn local_text_is_offered_and_served_with_crlf() {
        let mut st = ClipboardState::default();
        assert_eq!(st.handle(ClipEvent::RequestFormatList), ClipAction::Advertise(vec![]));
        assert_eq!(st.local_text("a\nb".into()), ClipAction::Advertise(text_formats()));
        assert_eq!(st.local_text("a\nb".into()), ClipAction::Nothing);
        let ClipAction::Reply(resp) = st.handle(ClipEvent::DataRequest(ClipboardFormatId::CF_UNICODETEXT)) else {
            panic!("expected a reply")
        };
        assert_eq!(resp.data(), utf16("a\r\nb").as_slice());
        // Image-only copy on the server: nothing to fetch, and local is cleared.
        assert_eq!(st.handle(ClipEvent::RemoteCopy(vec![ClipboardFormatId::new(8)])), ClipAction::Nothing);
        let ClipAction::Reply(resp) = st.handle(ClipEvent::DataRequest(ClipboardFormatId::CF_UNICODETEXT)) else {
            panic!()
        };
        assert!(resp.is_error());
        assert_eq!(st.local_text("a\nb".into()), ClipAction::Advertise(text_formats()));
    }
}
