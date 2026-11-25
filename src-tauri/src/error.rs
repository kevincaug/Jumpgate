use serde::{Serialize, Serializer};

/// Error type for Tauri commands: any error, sent to the UI as its message
/// (with the cause chain, e.g. "connecting to db: connection refused").
pub struct CmdError(anyhow::Error);

pub type CmdResult<T> = Result<T, CmdError>;

impl<E: Into<anyhow::Error>> From<E> for CmdError {
    fn from(e: E) -> Self {
        Self(e.into())
    }
}

impl Serialize for CmdError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&format!("{:#}", self.0))
    }
}

macro_rules! bail_cmd {
    ($($t:tt)*) => { return Err($crate::error::CmdError::from(anyhow::anyhow!($($t)*))) };
}
pub(crate) use bail_cmd;
