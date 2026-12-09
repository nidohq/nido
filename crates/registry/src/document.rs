//! The record format: one versioned JSON document.
//!
//! The stored document is the export plus each pending setup's public key,
//! the outstanding challenges and the highest stamp counter seen. `export`
//! writes only the records, without setup public keys. Decoding refuses a
//! version it does not know rather than guess at it.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::address::{parse_address, Key};
use crate::types::{Entry, Network, RegistryError, Stamp, State};

/// The only version this core reads or writes.
pub const VERSION: u32 = 1;

/// The highest stamp counter a document may hold: JavaScript's largest exact
/// integer, so a host reads every counter without loss.
pub const MAX_COUNTER: u64 = (1 << 53) - 1;

/// The highest stamp counter an imported record may hold. It leaves the
/// 2^52 - 1 counters above it, up to `MAX_COUNTER`, for local changes.
pub const MAX_IMPORT_COUNTER: u64 = 1 << 52;

/// The longest device id a stamp may carry, in bytes. Until exports are
/// signed (#373) an imported stamp is kept as it arrives, so this bounds what
/// one record can add to the stored document.
pub const MAX_DEVICE_BYTES: usize = 64;

/// A record in memory. Its key is the map key it is stored under.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Record {
    pub state: State,
    pub changed: Stamp,
    pub removed: bool,
    /// Only on a live `pending` record; never exported.
    pub setup_public_key: Option<[u8; 32]>,
}

impl Record {
    pub fn is_live(&self) -> bool {
        !self.removed
    }

    pub fn entry(&self, key: &Key) -> Entry {
        Entry {
            key: key.account_key(),
            state: self.state,
            changed: self.changed.clone(),
            removed: self.removed,
        }
    }
}

/// An outstanding challenge, as kept in the store.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredChallenge {
    pub key: Key,
    pub nonce: [u8; 8],
    pub expiration_ledger: u32,
}

/// Everything the store holds, decoded.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub(crate) struct Book {
    pub records: BTreeMap<Key, Record>,
    pub challenges: Vec<StoredChallenge>,
    /// The highest stamp counter this store has seen, imports included.
    pub clock: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Document {
    version: u32,
    records: Vec<RecordDoc>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    challenges: Vec<ChallengeDoc>,
    #[serde(default, skip_serializing_if = "is_zero")]
    clock: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RecordDoc {
    network: Network,
    address: String,
    state: State,
    changed: Stamp,
    removed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    setup_public_key: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ChallengeDoc {
    network: Network,
    address: String,
    nonce: String,
    expiration_ledger: u32,
}

#[allow(clippy::trivially_copy_pass_by_ref)] // serde's skip_serializing_if passes a reference
fn is_zero(n: &u64) -> bool {
    *n == 0
}

fn malformed(why: impl Into<String>) -> RegistryError {
    RegistryError::Malformed(why.into())
}

fn parse_key(network: Network, address: &str) -> Result<Key, RegistryError> {
    let parsed =
        parse_address(address).map_err(|_| malformed(format!("bad address {address:?}")))?;
    Ok(Key {
        network,
        address: parsed.strkey,
    })
}

impl Book {
    /// Decodes an export, the bytes `import` takes: a document as
    /// [`Book::decode`] reads it, with record counters held to
    /// [`MAX_IMPORT_COUNTER`], and none of the fields only the stored form
    /// carries (the clock, challenges, a setup public key).
    pub fn decode_export(bytes: &[u8]) -> Result<Book, RegistryError> {
        let book = Book::decode(bytes, MAX_IMPORT_COUNTER)?;
        let value: serde_json::Value =
            serde_json::from_slice(bytes).map_err(|e| malformed(format!("not JSON: {e}")))?;
        if value.get("clock").is_some() || value.get("challenges").is_some() {
            return Err(malformed("an export carries no clock or challenges"));
        }
        let records = value.get("records").and_then(serde_json::Value::as_array);
        if records.is_some_and(|rs| rs.iter().any(|r| r.get("setupPublicKey").is_some())) {
            return Err(malformed("an export carries no setup public keys"));
        }
        Ok(book)
    }

    /// Decodes stored or exported bytes. Every record must parse; a document
    /// with one bad record is refused whole, as is one with a record counter
    /// above `max_counter`.
    pub fn decode(bytes: &[u8], max_counter: u64) -> Result<Book, RegistryError> {
        let value: serde_json::Value =
            serde_json::from_slice(bytes).map_err(|e| malformed(format!("not JSON: {e}")))?;
        let version = value
            .get("version")
            .and_then(serde_json::Value::as_u64)
            .ok_or_else(|| malformed("no version"))?;
        if version != u64::from(VERSION) {
            let version = u32::try_from(version).map_err(|_| malformed("version out of range"))?;
            return Err(RegistryError::UnsupportedVersion(version));
        }
        let doc: Document = serde_json::from_value(value)
            .map_err(|e| malformed(format!("version 1 document: {e}")))?;

        if doc.clock > MAX_COUNTER {
            return Err(malformed("stamp counter out of range"));
        }
        let mut book = Book {
            clock: doc.clock,
            ..Book::default()
        };
        for r in doc.records {
            let key = parse_key(r.network, &r.address)?;
            let setup_public_key = match r.setup_public_key {
                None => None,
                Some(hex) => {
                    if r.removed || r.state != State::Pending {
                        return Err(malformed(
                            "a setup public key outside a live pending record",
                        ));
                    }
                    Some(decode_hex::<32>(&hex).ok_or_else(|| malformed("bad setup public key"))?)
                }
            };
            if r.changed.counter > max_counter {
                return Err(malformed("stamp counter out of range"));
            }
            if r.changed.device.len() > MAX_DEVICE_BYTES {
                return Err(malformed("device id longer than 64 bytes"));
            }
            book.clock = book.clock.max(r.changed.counter);
            let record = Record {
                state: r.state,
                changed: r.changed,
                removed: r.removed,
                setup_public_key,
            };
            if book.records.insert(key, record).is_some() {
                return Err(malformed(format!("two records for {}", r.address)));
            }
        }
        for c in doc.challenges {
            book.challenges.push(StoredChallenge {
                key: parse_key(c.network, &c.address)?,
                nonce: decode_hex::<8>(&c.nonce).ok_or_else(|| malformed("bad challenge nonce"))?,
                expiration_ledger: c.expiration_ledger,
            });
        }
        Ok(book)
    }

    /// The stored form: everything.
    pub fn encode(&self) -> Vec<u8> {
        self.to_bytes(true)
    }

    /// The exported form: records and removal markers only.
    pub fn export(&self) -> Vec<u8> {
        self.to_bytes(false)
    }

    fn to_bytes(&self, stored: bool) -> Vec<u8> {
        let records = self
            .records
            .iter()
            .map(|(key, r)| RecordDoc {
                network: key.network,
                address: key.address.clone(),
                state: r.state,
                changed: r.changed.clone(),
                removed: r.removed,
                setup_public_key: if stored {
                    r.setup_public_key.map(|k| encode_hex(&k))
                } else {
                    None
                },
            })
            .collect();
        let challenges = if stored {
            self.challenges
                .iter()
                .map(|c| ChallengeDoc {
                    network: c.key.network,
                    address: c.key.address.clone(),
                    nonce: encode_hex(&c.nonce),
                    expiration_ledger: c.expiration_ledger,
                })
                .collect()
        } else {
            Vec::new()
        };
        let doc = Document {
            version: VERSION,
            records,
            challenges,
            clock: if stored { self.clock } else { 0 },
        };
        serde_json::to_vec(&doc).expect("a registry document always serializes")
    }
}

fn encode_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[usize::from(b >> 4)] as char);
        out.push(DIGITS[usize::from(b & 0xf)] as char);
    }
    out
}

fn decode_hex<const N: usize>(text: &str) -> Option<[u8; N]> {
    let digits = text.as_bytes();
    if digits.len() != N * 2 {
        return None;
    }
    let nibble = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    };
    let mut out = [0u8; N];
    for (i, pair) in digits.chunks_exact(2).enumerate() {
        out[i] = (nibble(pair[0])? << 4) | nibble(pair[1])?;
    }
    Some(out)
}
