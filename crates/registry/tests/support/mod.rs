//! Fake ports and ledger fixtures shared by the registry's tests.
#![allow(dead_code)]

use std::collections::BTreeMap;

use nido_registry::{
    instance_key, proof_invocation, AccountKey, Challenge, LedgerEntry, LedgerSnapshot, Network,
    Registry, SignedAuthEntry, Stamp, Stamper, Store, Verdict, Verifier,
};
use stellar_xdr::{
    ContractDataDurability, ContractDataEntry, ContractExecutable, ContractId, ExtensionPoint,
    Hash, LedgerEntryData, LedgerEntryExt, Limits, ScAddress, ScContractInstance, ScMap,
    ScMapEntry, ScVal, ScVec, SorobanAddressCredentials, SorobanAuthorizationEntry,
    SorobanCredentials, WriteXdr,
};

/// An in-memory store with compare-and-swap.
#[derive(Default)]
pub struct MemStore {
    pub bytes: Option<Vec<u8>>,
    /// Bytes another tab writes just before the next swap, once.
    pub interfere: Option<Vec<u8>>,
}

impl Store for MemStore {
    fn load(&mut self) -> Result<Option<Vec<u8>>, String> {
        Ok(self.bytes.clone())
    }

    fn swap(&mut self, expected: Option<&[u8]>, next: &[u8]) -> Result<bool, String> {
        if let Some(theirs) = self.interfere.take() {
            self.bytes = Some(theirs);
        }
        if self.bytes.as_deref() != expected {
            return Ok(false);
        }
        self.bytes = Some(next.to_vec());
        Ok(true)
    }
}

/// A device id and a counter from 1.
pub struct Counter {
    pub device: String,
    pub counter: u64,
}

impl Counter {
    pub fn new(device: &str) -> Self {
        Counter {
            device: device.into(),
            counter: 0,
        }
    }
}

impl Stamper for Counter {
    fn next(&mut self) -> Stamp {
        self.counter += 1;
        Stamp {
            counter: self.counter,
            device: self.device.clone(),
        }
    }
}

/// A verifier that answers whatever the test sets, and records what it saw.
pub struct StandIn {
    pub answer: Result<Verdict, String>,
    pub seen: Vec<(String, Vec<u8>)>,
}

impl Default for StandIn {
    fn default() -> Self {
        StandIn {
            answer: Ok(Verdict::Accepted),
            seen: Vec::new(),
        }
    }
}

impl Verifier for StandIn {
    fn check(
        &mut self,
        passphrase: &str,
        envelope: &[u8],
        _: &LedgerSnapshot,
    ) -> Result<Verdict, String> {
        self.seen.push((passphrase.into(), envelope.to_vec()));
        self.answer.clone()
    }
}

pub type TestRegistry = Registry<MemStore, Counter, StandIn>;

pub fn registry(device: &str) -> TestRegistry {
    Registry::new(
        MemStore::default(),
        Counter::new(device),
        StandIn::default(),
    )
}

/// The contract hash of test account `i`.
pub fn hash(i: u8) -> [u8; 32] {
    [i; 32]
}

pub fn address(i: u8) -> String {
    stellar_strkey::Contract(hash(i))
        .to_string()
        .as_str()
        .to_owned()
}

pub fn key(network: Network, i: u8) -> AccountKey {
    AccountKey {
        network,
        address: address(i),
    }
}

pub fn testnet(i: u8) -> AccountKey {
    key(Network::Testnet, i)
}

fn contract(i: u8) -> ScAddress {
    ScAddress::Contract(ContractId(Hash(hash(i))))
}

/// Encodes on a thread with room for the deepest fixture: writing a deeply
/// nested value recurses further than a test thread's stack allows.
fn to_xdr<T: WriteXdr + Send + 'static>(value: T) -> Vec<u8> {
    std::thread::Builder::new()
        .stack_size(64 << 20)
        .spawn(move || value.to_xdr(Limits::none()).unwrap())
        .unwrap()
        .join()
        .unwrap()
}

/// A value nested `depth` vectors deep.
pub fn nested(depth: usize) -> ScVal {
    (0..depth).fold(ScVal::Void, |inner, _| {
        ScVal::Vec(Some(ScVec(vec![inner].try_into().unwrap())))
    })
}

/// A snapshot that holds account `i`'s contract instance.
pub fn deployed(i: u8) -> LedgerSnapshot {
    deployed_with(i, None)
}

/// As `deployed`, with `storage` nested that many vectors deep.
pub fn deployed_nested(i: u8, depth: usize) -> LedgerSnapshot {
    let entry = ScMapEntry {
        key: ScVal::Void,
        val: nested(depth),
    };
    deployed_with(i, Some(ScMap(vec![entry].try_into().unwrap())))
}

fn deployed_with(i: u8, storage: Option<ScMap>) -> LedgerSnapshot {
    let entry = stellar_xdr::LedgerEntry {
        last_modified_ledger_seq: 1,
        data: LedgerEntryData::ContractData(ContractDataEntry {
            ext: ExtensionPoint::V0,
            contract: contract(i),
            key: ScVal::LedgerKeyContractInstance,
            durability: ContractDataDurability::Persistent,
            val: ScVal::ContractInstance(ScContractInstance {
                executable: ContractExecutable::Wasm(Hash([7; 32])),
                storage,
            }),
        }),
        ext: LedgerEntryExt::V0,
    };
    LedgerSnapshot {
        sequence: 10,
        entries: vec![LedgerEntry {
            entry_xdr: to_xdr(entry),
            live_until_ledger: Some(1000),
        }],
        ..LedgerSnapshot::default()
    }
}

/// A snapshot in which the network says account `i` has no instance.
pub fn absent(i: u8) -> LedgerSnapshot {
    LedgerSnapshot {
        sequence: 10,
        absent_keys: vec![instance_key(hash(i))],
        ..LedgerSnapshot::default()
    }
}

/// A snapshot that says nothing.
pub fn empty() -> LedgerSnapshot {
    LedgerSnapshot {
        sequence: 10,
        ..LedgerSnapshot::default()
    }
}

pub fn at_ledger(sequence: u32) -> LedgerSnapshot {
    LedgerSnapshot {
        sequence,
        ..LedgerSnapshot::default()
    }
}

/// How a proof departs from its challenge.
#[derive(Clone, Copy, Debug)]
pub enum Tamper {
    None,
    OtherAccount,
    OtherNonce,
    OtherExpiry,
    OtherCall,
    V2Credentials,
    TooDeep,
    NotXdr,
}

/// The challenge's authorization entry "signed" for the stand-in verifier.
pub fn proof(challenge: &Challenge, account: u8, tamper: Tamper) -> SignedAuthEntry {
    let nonce = i64::from_be_bytes(challenge.nonce[..8].try_into().unwrap());
    let (address, invocation_of) = match tamper {
        Tamper::OtherAccount => (contract(account.wrapping_add(1)), account.wrapping_add(1)),
        Tamper::OtherCall => (contract(account), account.wrapping_add(1)),
        _ => (contract(account), account),
    };
    let credentials = SorobanAddressCredentials {
        address,
        nonce: if matches!(tamper, Tamper::OtherNonce) {
            nonce ^ 1
        } else {
            nonce
        },
        signature_expiration_ledger: challenge.expiration_ledger
            + u32::from(matches!(tamper, Tamper::OtherExpiry)),
        signature: if matches!(tamper, Tamper::TooDeep) {
            nested(600)
        } else {
            ScVal::Void
        },
    };
    let entry = SorobanAuthorizationEntry {
        credentials: if matches!(tamper, Tamper::V2Credentials) {
            SorobanCredentials::AddressV2(credentials)
        } else {
            SorobanCredentials::Address(credentials)
        },
        root_invocation: proof_invocation(hash(invocation_of)),
    };
    SignedAuthEntry {
        entry_xdr: if matches!(tamper, Tamper::NotXdr) {
            vec![1, 2, 3]
        } else {
            to_xdr(entry)
        },
    }
}

/// One exported or stored record, as the tests read it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Seen {
    pub state: String,
    pub counter: u64,
    pub device: String,
    pub removed: bool,
}

pub type Records = BTreeMap<(String, String), Seen>;

/// The records of a registry document, markers included.
pub fn records_of(bytes: &[u8]) -> Records {
    let doc: serde_json::Value = serde_json::from_slice(bytes).unwrap();
    let mut out = BTreeMap::new();
    for r in doc["records"].as_array().unwrap() {
        let k = (
            r["network"].as_str().unwrap().to_owned(),
            r["address"].as_str().unwrap().to_owned(),
        );
        let seen = Seen {
            state: r["state"].as_str().unwrap().to_owned(),
            counter: r["changed"]["counter"].as_u64().unwrap(),
            device: r["changed"]["device"].as_str().unwrap().to_owned(),
            removed: r["removed"].as_bool().unwrap(),
        };
        assert!(out.insert(k, seen).is_none(), "two records for one key");
    }
    out
}

pub fn records(reg: &mut TestRegistry) -> Records {
    records_of(&reg.export().unwrap())
}

/// The stored document's highest counter seen.
pub fn clock(reg: &TestRegistry) -> u64 {
    reg.store().bytes.as_deref().map_or(0, |b| {
        serde_json::from_slice::<serde_json::Value>(b).unwrap()["clock"]
            .as_u64()
            .unwrap_or(0)
    })
}
