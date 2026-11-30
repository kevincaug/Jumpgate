//! Core data model for Jumpgate: the connection document (folders,
//! connections, credentials), its on-disk store, and the encrypted vault that
//! holds secrets such as passwords and private keys.

pub mod export;
pub mod import;
pub mod model;
pub mod store;
pub mod vault;

pub use model::*;
