//! Embedded Remote Desktop sessions for ConnectAggregator, built on IronRDP.
//!
//! [`session::connect`] performs the RDP connection sequence (TLS, NLA /
//! CredSSP, capability exchange) over any byte stream — a TCP socket, or a
//! channel through an SSH jump host. [`session::run`] then drives the active
//! session: it decodes screen updates into an RGBA framebuffer and hands
//! changed rectangles to the caller, and turns keyboard / mouse input into RDP
//! input events.

pub mod cert;
mod clipboard;
pub mod session;

pub use session::{connect, run, Ended, Input, Output, RdpParams};
