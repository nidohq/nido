//! The commands. Each one loads the store, decides on a copy of what it
//! holds, and writes the copy back with a compare-and-swap, rerunning if
//! another writer got there first. `STATE_MACHINE.md` is the specification:
//! each command's tables map one to one onto the `match` in its body.

use std::collections::BTreeSet;

use crate::address::Key;
use crate::document::{Book, Record, StoredChallenge, MAX_COUNTER, MAX_DEVICE_BYTES};
use crate::ledger::{self, Deployment, CHALLENGE_LEDGERS};
use crate::merge;
use crate::ports::{Stamper, Store, Verifier};
use crate::types::{
    AccountKey, Challenge, Entry, LedgerSnapshot, LegacyEntry, Outcome, RegistryError,
    SignedAuthEntry, Stamp, State, Verdict,
};

/// Outstanding challenges kept at once; issuing another drops the one of
/// those already kept that expires first.
pub const MAX_CHALLENGES: usize = 16;

/// How many times a command reruns when another writer changed the store
/// between its load and its swap.
const MAX_ATTEMPTS: usize = 8;

/// What a command decided, and whether its changes are written.
enum Decision<R> {
    /// Write the changes, if any, and answer `R`.
    Commit(R),
    /// Write nothing and fail.
    Abort(RegistryError),
    /// Write the changes, then fail: only `prove` using up its challenge.
    CommitThenFail(RegistryError),
}

/// The registry core over the host's three ports.
pub struct Registry<S, T, V> {
    store: S,
    stamper: T,
    verifier: V,
}

/// Takes the next stamp, raised above every counter the store has seen.
fn stamp(book: &mut Book, stamper: &mut impl Stamper) -> Result<Stamp, RegistryError> {
    let next = stamper.next();
    if next.device.len() > MAX_DEVICE_BYTES {
        return Err(RegistryError::Malformed(
            "the stamper's device id is longer than 64 bytes".into(),
        ));
    }
    let counter = next.counter.max(book.clock + 1);
    if counter > MAX_COUNTER {
        return Err(RegistryError::StoreFailed(
            "no newer stamp counter is left".into(),
        ));
    }
    book.clock = counter;
    Ok(Stamp {
        counter,
        device: next.device,
    })
}

fn live(book: &Book, key: &Key) -> Option<Record> {
    book.records.get(key).filter(|r| r.is_live()).cloned()
}

/// Writes a live record in `state` with a new stamp and returns its entry.
fn put(
    book: &mut Book,
    stamper: &mut impl Stamper,
    key: &Key,
    state: State,
    setup_public_key: Option<[u8; 32]>,
) -> Result<Entry, RegistryError> {
    let record = Record {
        state,
        changed: stamp(book, stamper)?,
        removed: false,
        setup_public_key,
    };
    let entry = record.entry(key);
    book.records.insert(key.clone(), record);
    Ok(entry)
}

impl<S: Store, T: Stamper, V: Verifier> Registry<S, T, V> {
    pub fn new(store: S, stamper: T, verifier: V) -> Self {
        Registry {
            store,
            stamper,
            verifier,
        }
    }

    pub fn store(&self) -> &S {
        &self.store
    }

    pub fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }

    pub fn verifier_mut(&mut self) -> &mut V {
        &mut self.verifier
    }

    fn load(&mut self) -> Result<(Option<Vec<u8>>, Book), RegistryError> {
        let bytes = self.store.load().map_err(RegistryError::StoreFailed)?;
        let book = match &bytes {
            None => Book::default(),
            Some(bytes) => Book::decode(bytes, MAX_COUNTER)?,
        };
        Ok((bytes, book))
    }

    /// Updates the registry document in the store: loads it, lets `decide`
    /// change a copy, and writes the copy back with compare-and-swap,
    /// deciding again on top of another writer's change. Nothing here
    /// touches the chain.
    fn update<R>(
        &mut self,
        mut decide: impl FnMut(&mut Book, &mut T, &mut V) -> Result<Decision<R>, RegistryError>,
    ) -> Result<R, RegistryError> {
        for _ in 0..MAX_ATTEMPTS {
            let (bytes, book) = self.load()?;
            let mut next = book.clone();
            let (write, answer) = match decide(&mut next, &mut self.stamper, &mut self.verifier)? {
                Decision::Commit(r) => (true, Ok(r)),
                Decision::Abort(e) => (false, Err(e)),
                Decision::CommitThenFail(e) => (true, Err(e)),
            };
            if !write || next == book {
                return answer;
            }
            // `Ok(false)`: another writer changed the store; load and decide again.
            if self
                .store
                .swap(bytes.as_deref(), &next.encode())
                .map_err(RegistryError::StoreFailed)?
            {
                return answer;
            }
        }
        Err(RegistryError::StoreFailed(
            "another writer kept changing the store".into(),
        ))
    }

    pub fn reserve(
        &mut self,
        key: &AccountKey,
        setup_public_key: &[u8],
    ) -> Result<Entry, RegistryError> {
        let (key, _) = Key::parse(key)?;
        let setup_public_key: [u8; 32] = setup_public_key
            .try_into()
            .map_err(|_| RegistryError::Malformed("a setup public key is 32 bytes".into()))?;
        self.update(|book, stamper, _| {
            Ok(match live(book, &key) {
                None => Decision::Commit(put(
                    book,
                    stamper,
                    &key,
                    State::Pending,
                    Some(setup_public_key),
                )?),
                Some(r)
                    if r.state == State::Pending
                        && r.setup_public_key == Some(setup_public_key) =>
                {
                    Decision::Commit(r.entry(&key))
                }
                // The address derives from its setup key alone, so another
                // key for a pending reservation is never legitimate.
                Some(r) => Decision::Abort(RegistryError::WrongState(r.state)),
            })
        })
    }

    pub fn finish_setup(
        &mut self,
        key: &AccountKey,
        snapshot: &LedgerSnapshot,
    ) -> Result<Outcome, RegistryError> {
        let (key, hash) = Key::parse(key)?;
        self.update(|book, stamper, _| {
            Ok(match live(book, &key) {
                None => Decision::Abort(RegistryError::UnknownEntry),
                Some(r) if r.state == State::OwnedHere => {
                    Decision::Commit(Outcome::Done(r.entry(&key)))
                }
                Some(r) if matches!(r.state, State::Pending | State::Unfinished) => {
                    match ledger::deployment(snapshot, hash)? {
                        Deployment::Deployed => Decision::Commit(Outcome::Done(put(
                            book,
                            stamper,
                            &key,
                            State::OwnedHere,
                            None,
                        )?)),
                        Deployment::NotDeployed => Decision::Abort(RegistryError::NotDeployed),
                        Deployment::Unknown => {
                            Decision::Commit(Outcome::NeedsState(vec![ledger::instance_key(hash)]))
                        }
                    }
                }
                Some(r) => Decision::Abort(RegistryError::WrongState(r.state)),
            })
        })
    }

    pub fn expire(&mut self, key: &AccountKey) -> Result<Entry, RegistryError> {
        let (key, _) = Key::parse(key)?;
        self.update(|book, stamper, _| {
            Ok(match live(book, &key) {
                None => Decision::Abort(RegistryError::UnknownEntry),
                Some(r) if r.state == State::Pending => {
                    Decision::Commit(put(book, stamper, &key, State::Unfinished, None)?)
                }
                Some(r) if r.state == State::Unfinished => Decision::Commit(r.entry(&key)),
                Some(r) => Decision::Abort(RegistryError::WrongState(r.state)),
            })
        })
    }

    /// `entropy` must hold at least 8 bytes; its first 8 are the nonce.
    pub fn issue_challenge(
        &mut self,
        key: &AccountKey,
        entropy: &[u8],
        latest_ledger: u32,
    ) -> Result<Challenge, RegistryError> {
        let (key, hash) = Key::parse(key)?;
        let nonce: [u8; 8] = entropy
            .get(..8)
            .and_then(|n| n.try_into().ok())
            .ok_or_else(|| RegistryError::Malformed("entropy is shorter than 8 bytes".into()))?;
        let expiration_ledger = latest_ledger
            .checked_add(CHALLENGE_LEDGERS)
            .ok_or_else(|| RegistryError::Malformed("latest ledger out of range".into()))?;
        let challenge = Challenge {
            key: key.account_key(),
            nonce: nonce.to_vec(),
            preimage_xdr: ledger::proof_preimage(
                key.network,
                hash,
                i64::from_be_bytes(nonce),
                expiration_ledger,
            ),
            expiration_ledger,
        };
        self.update(|book, _, _| {
            book.challenges.retain(|c| c.nonce != nonce);
            if book.challenges.len() >= MAX_CHALLENGES {
                let first = (0..book.challenges.len())
                    .min_by_key(|&i| book.challenges[i].expiration_ledger)
                    .expect("not empty");
                book.challenges.remove(first);
            }
            book.challenges.push(StoredChallenge {
                key: key.clone(),
                nonce,
                expiration_ledger,
            });
            Ok(Decision::Commit(challenge.clone()))
        })
    }

    pub fn prove(
        &mut self,
        nonce: &[u8],
        proof: &SignedAuthEntry,
        snapshot: &LedgerSnapshot,
    ) -> Result<Outcome, RegistryError> {
        self.update(|book, stamper, verifier| {
            let Some(at) = book.challenges.iter().position(|c| c.nonce[..] == *nonce) else {
                return Ok(Decision::Abort(RegistryError::UnknownChallenge));
            };
            let challenge = book.challenges[at].clone();
            let (_, hash) = Key::parse(&challenge.key.account_key())?;
            if snapshot.sequence > challenge.expiration_ledger {
                book.challenges.remove(at);
                return Ok(Decision::CommitThenFail(RegistryError::NotProven(
                    "the challenge expired".into(),
                )));
            }
            let entry = match ledger::check_proof(
                &proof.entry_xdr,
                hash,
                i64::from_be_bytes(challenge.nonce),
                challenge.expiration_ledger,
            ) {
                Ok(entry) => entry,
                Err(why) => {
                    book.challenges.remove(at);
                    return Ok(Decision::CommitThenFail(RegistryError::NotProven(why)));
                }
            };
            let envelope = ledger::proof_envelope(hash, entry);
            // This runs inside the store's compare-and-swap loop: if another
            // tab writes between the load and the swap, the account's own
            // check runs again, at most MAX_ATTEMPTS times. That costs a
            // second simulation only on a write race during a proof, which is
            // rare; checking outside the loop would let the verdict outlive
            // the challenge state it was judged against.
            let verdict = verifier
                .check(challenge.key.network.passphrase(), &envelope, snapshot)
                .map_err(RegistryError::VerifierFailed);
            Ok(match verdict {
                Err(e) => Decision::Abort(e),
                Ok(Verdict::NeedsState(keys)) => Decision::Commit(Outcome::NeedsState(keys)),
                Ok(Verdict::Refused(why)) => {
                    book.challenges.remove(at);
                    Decision::CommitThenFail(RegistryError::NotProven(why))
                }
                Ok(Verdict::Accepted) => {
                    book.challenges.remove(at);
                    let entry = match live(book, &challenge.key) {
                        Some(r) if r.state == State::OwnedHere => r.entry(&challenge.key),
                        _ => put(book, stamper, &challenge.key, State::OwnedHere, None)?,
                    };
                    Decision::Commit(Outcome::Done(entry))
                }
            })
        })
    }

    pub fn note(
        &mut self,
        key: &AccountKey,
        snapshot: &LedgerSnapshot,
    ) -> Result<Outcome, RegistryError> {
        let (key, hash) = Key::parse(key)?;
        self.update(|book, stamper, _| {
            Ok(match live(book, &key) {
                Some(r) => Decision::Commit(Outcome::Done(r.entry(&key))),
                None => match ledger::deployment(snapshot, hash)? {
                    Deployment::Deployed => Decision::Commit(Outcome::Done(put(
                        book,
                        stamper,
                        &key,
                        State::Known,
                        None,
                    )?)),
                    Deployment::NotDeployed => Decision::Abort(RegistryError::NotDeployed),
                    Deployment::Unknown => {
                        Decision::Commit(Outcome::NeedsState(vec![ledger::instance_key(hash)]))
                    }
                },
            })
        })
    }

    pub fn remove(&mut self, key: &AccountKey) -> Result<(), RegistryError> {
        let (key, _) = Key::parse(key)?;
        self.update(|book, stamper, _| {
            let Some(record) = book.records.get(&key).cloned() else {
                return Ok(Decision::Abort(RegistryError::UnknownEntry));
            };
            if record.removed {
                return Ok(Decision::Commit(()));
            }
            let marker = Record {
                state: record.state,
                changed: stamp(book, stamper)?,
                removed: true,
                setup_public_key: None,
            };
            book.records.insert(key.clone(), marker);
            Ok(Decision::Commit(()))
        })
    }

    /// Live entries, ordered by network then address.
    pub fn list(&mut self, only: Option<State>) -> Result<Vec<Entry>, RegistryError> {
        let (_, book) = self.load()?;
        Ok(book
            .records
            .iter()
            .filter(|(_, r)| r.is_live() && only.is_none_or(|s| r.state == s))
            .map(|(k, r)| r.entry(k))
            .collect())
    }

    pub fn export(&mut self) -> Result<Vec<u8>, RegistryError> {
        Ok(self.load()?.1.export())
    }

    pub fn import(&mut self, bytes: &[u8]) -> Result<Vec<Entry>, RegistryError> {
        let incoming = Book::decode_export(bytes)?;
        self.update(|book, _, _| Ok(Decision::Commit(merge::merge(book, &incoming))))
    }

    /// A key listed as an account is decided by its account entry alone: held
    /// it migrates as an account, not held it is dropped, and its setup
    /// entries are ignored either way. Of a key's setup entries, a pending
    /// one is taken before an unfinished one.
    pub fn migrate(
        &mut self,
        legacy: &[LegacyEntry],
        held: &[AccountKey],
    ) -> Result<Vec<Entry>, RegistryError> {
        let held: BTreeSet<Key> = held
            .iter()
            .filter_map(|k| Key::parse(k).ok())
            .map(|(k, _)| k)
            .collect();
        let accounts: BTreeSet<Key> = legacy
            .iter()
            .filter_map(|e| match e {
                LegacyEntry::Account(k) => Key::parse(k).ok().map(|(k, _)| k),
                _ => None,
            })
            .collect();
        let rank = |e: &LegacyEntry| match e {
            LegacyEntry::Account(_) => 0,
            LegacyEntry::Pending(..) => 1,
            LegacyEntry::Unfinished(_) => 2,
        };
        let mut ordered: Vec<&LegacyEntry> = legacy.iter().collect();
        ordered.sort_by_key(|e| rank(e));
        self.update(|book, stamper, _| {
            let mut added = Vec::new();
            for entry in &ordered {
                let (account, state, setup_public_key) = match entry {
                    LegacyEntry::Account(k) => (k, State::OwnedHere, None),
                    LegacyEntry::Pending(k, pk) => match <[u8; 32]>::try_from(pk.as_slice()) {
                        Ok(pk) => (k, State::Pending, Some(pk)),
                        Err(_) => (k, State::Unfinished, None),
                    },
                    LegacyEntry::Unfinished(k) => (k, State::Unfinished, None),
                };
                let Ok((key, _)) = Key::parse(account) else {
                    continue;
                };
                if book.records.contains_key(&key) {
                    continue;
                }
                let wanted = if matches!(entry, LegacyEntry::Account(_)) {
                    held.contains(&key)
                } else {
                    !accounts.contains(&key)
                };
                if wanted {
                    added.push(put(book, stamper, &key, state, setup_public_key)?);
                }
            }
            Ok(Decision::Commit(added))
        })
    }
}
