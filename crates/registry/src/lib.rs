//! The wallet's account registry (#372, Milestone 2 of #369): the record
//! format, the state machine and the merge rule, with no I/O.
//!
//! [`STATE_MACHINE.md`](../STATE_MACHINE.md) is the specification and
//! `wit/registry.wit` the interface. [`Registry`] runs each command against
//! three ports the host supplies: a [`Store`] that keeps the bytes, a
//! [`Stamper`] that orders changes, and a [`Verifier`] that judges an
//! ownership proof by running the account's own check. The core never reads
//! the network or a clock and makes no randomness: evidence comes in as
//! arguments, and a command that needs more of the ledger names the keys.

// Each command's errors are specified in STATE_MACHINE.md, beside its table.
#![allow(clippy::missing_errors_doc, clippy::missing_panics_doc)]

mod address;
mod document;
mod ledger;
mod merge;
mod ports;
mod registry;
mod types;

pub use address::parse_address;
pub use document::{MAX_COUNTER, MAX_DEVICE_BYTES, MAX_IMPORT_COUNTER, VERSION};
pub use ledger::{instance_key, proof_invocation, CHALLENGE_LEDGERS};
pub use ports::{Stamper, Store, Verifier};
pub use registry::{Registry, MAX_CHALLENGES};
pub use types::*;
