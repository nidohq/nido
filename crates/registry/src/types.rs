//! The values that cross the interface, one Rust type per WIT type in
//! `wit/registry.wit`.

use core::fmt;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Network {
    Mainnet,
    Testnet,
    /// A standalone network, such as a quickstart node in end-to-end tests.
    Local,
}

impl Network {
    /// The passphrase whose hash is the network id in every signature payload.
    #[must_use]
    pub fn passphrase(self) -> &'static str {
        match self {
            Network::Mainnet => "Public Global Stellar Network ; September 2015",
            Network::Testnet => "Test SDF Network ; September 2015",
            Network::Local => "Standalone Network ; February 2017",
        }
    }
}

/// A record's key. The address stays text at the boundary; every command
/// that takes a key parses it first.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct AccountKey {
    pub network: Network,
    pub address: String,
}

/// What a well-formed contract address decodes to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContractAddress {
    /// The C... text form, checksum verified, in upper case.
    pub strkey: String,
    /// The 32-byte contract hash the text encodes.
    pub hash: [u8; 32],
}

/// Who made a change, and in what order. Ordered by counter, then device id
/// (the field order below is the comparison order).
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stamp {
    pub counter: u64,
    pub device: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    Pending,
    Unfinished,
    Known,
    OwnedHere,
    WatchOnly,
}

impl State {
    /// Facts about this device that `import` never changes or produces.
    #[must_use]
    pub fn is_per_device(self) -> bool {
        matches!(self, State::Pending | State::Unfinished | State::OwnedHere)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub key: AccountKey,
    pub state: State,
    pub changed: Stamp,
    pub removed: bool,
}

/// One ledger entry the host read from the network, untouched.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct LedgerEntry {
    /// stellar-xdr `LedgerEntry`.
    pub entry_xdr: Vec<u8>,
    pub live_until_ledger: Option<u32>,
}

/// What the host has read so far. It may be incomplete.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct LedgerSnapshot {
    pub protocol_version: u32,
    pub sequence: u32,
    pub close_time: u64,
    pub entries: Vec<LedgerEntry>,
    /// stellar-xdr `LedgerKey` of entries the network says do not exist.
    pub absent_keys: Vec<Vec<u8>>,
}

/// A single-use request to prove ownership.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Challenge {
    pub key: AccountKey,
    pub nonce: Vec<u8>,
    /// stellar-xdr `HashIdPreimage` the account's signers sign.
    pub preimage_xdr: Vec<u8>,
    pub expiration_ledger: u32,
}

/// The challenge's authorization entry with the account's credentials filled
/// in (stellar-xdr `SorobanAuthorizationEntry`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedAuthEntry {
    pub entry_xdr: Vec<u8>,
}

/// One entry of the Milestone 1 lists, as the host read it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LegacyEntry {
    Account(AccountKey),
    /// With the public key of the setup secret the host still holds.
    Pending(AccountKey, Vec<u8>),
    Unfinished(AccountKey),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegistryError {
    InvalidAddress,
    NotDeployed,
    NotProven(String),
    UnknownEntry,
    WrongState(State),
    UnknownChallenge,
    UnsupportedVersion(u32),
    Malformed(String),
    StoreFailed(String),
    VerifierFailed(String),
}

impl fmt::Display for RegistryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RegistryError::InvalidAddress => f.write_str("not a contract address"),
            RegistryError::NotDeployed => f.write_str("no account is deployed at the address"),
            RegistryError::NotProven(why) => write!(f, "ownership not proven: {why}"),
            RegistryError::UnknownEntry => f.write_str("no such entry"),
            RegistryError::WrongState(state) => write!(f, "the entry is {state:?}"),
            RegistryError::UnknownChallenge => f.write_str("no such challenge"),
            RegistryError::UnsupportedVersion(v) => write!(f, "unsupported registry version {v}"),
            RegistryError::Malformed(why) => write!(f, "malformed: {why}"),
            RegistryError::StoreFailed(why) => write!(f, "store failed: {why}"),
            RegistryError::VerifierFailed(why) => write!(f, "verifier failed: {why}"),
        }
    }
}

impl std::error::Error for RegistryError {}

/// A command that reads the chain either finishes or names the ledger keys it
/// still needs. Nothing is written in the second case.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done(Entry),
    NeedsState(Vec<Vec<u8>>),
}

/// The verifier port's answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    Accepted,
    Refused(String),
    NeedsState(Vec<Vec<u8>>),
}
