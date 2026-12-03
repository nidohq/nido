//! The three ports the host supplies (WIT `store`, `stamper`, `verifier`).

use crate::types::{LedgerSnapshot, Stamp, Verdict};

/// Keeps the registry bytes.
pub trait Store {
    fn load(&mut self) -> Result<Option<Vec<u8>>, String>;
    /// Writes `next` only if the stored bytes are still `expected`. `Ok(false)`
    /// means they changed and nothing was written.
    fn swap(&mut self, expected: Option<&[u8]>, next: &[u8]) -> Result<bool, String>;
}

/// Orders changes: this device's id and a counter that rises with every call.
pub trait Stamper {
    fn next(&mut self) -> Stamp;
}

/// Runs the account contract's own authorization check, locally.
pub trait Verifier {
    /// `envelope_xdr` is a stellar-xdr `TransactionEnvelope` carrying one
    /// contract call and its signed authorization entries.
    fn check(
        &mut self,
        network_passphrase: &str,
        envelope_xdr: &[u8],
        snapshot: &LedgerSnapshot,
    ) -> Result<Verdict, String>;
}
