//! `nido-registry` as a WebAssembly component: the `registry` world of
//! `../wit/registry.wit`. Each exported command builds a `Registry` over the
//! host's imported `store`, `stamper` and `verifier` and runs the core's
//! command; this file only converts between the WIT types and the core's.

// wit-bindgen's generated lifting code rebuilds each list with
// `Vec::from_raw_parts(ptr, len, len)`, which this lint flags.
#![allow(clippy::same_length_and_capacity)]

wit_bindgen::generate!({ path: "../wit", world: "registry" });

use exports::nido::registry::commands::Guest;
use nido::registry::types as wit;
use nido::registry::{stamper, store, verifier};
use nido_registry as core;

struct Component;
export!(Component);

struct HostStore;
struct HostStamper;
struct HostVerifier;

impl core::Store for HostStore {
    fn load(&mut self) -> Result<Option<Vec<u8>>, String> {
        store::load()
    }

    fn swap(&mut self, expected: Option<&[u8]>, next: &[u8]) -> Result<bool, String> {
        store::swap(expected, next)
    }
}

impl core::Stamper for HostStamper {
    fn next(&mut self) -> core::Stamp {
        let stamp = stamper::next();
        core::Stamp {
            counter: stamp.counter,
            device: stamp.device,
        }
    }
}

impl core::Verifier for HostVerifier {
    fn check(
        &mut self,
        network_passphrase: &str,
        envelope_xdr: &[u8],
        snapshot: &core::LedgerSnapshot,
    ) -> Result<core::Verdict, String> {
        let verdict =
            verifier::check(network_passphrase, envelope_xdr, &snapshot_to_wit(snapshot))?;
        Ok(match verdict {
            verifier::Verdict::Accepted => core::Verdict::Accepted,
            verifier::Verdict::Refused(why) => core::Verdict::Refused(why),
            verifier::Verdict::NeedsState(keys) => core::Verdict::NeedsState(keys),
        })
    }
}

fn registry() -> core::Registry<HostStore, HostStamper, HostVerifier> {
    core::Registry::new(HostStore, HostStamper, HostVerifier)
}

fn network(n: wit::Network) -> core::Network {
    match n {
        wit::Network::Mainnet => core::Network::Mainnet,
        wit::Network::Testnet => core::Network::Testnet,
        wit::Network::Local => core::Network::Local,
    }
}

fn network_to_wit(n: core::Network) -> wit::Network {
    match n {
        core::Network::Mainnet => wit::Network::Mainnet,
        core::Network::Testnet => wit::Network::Testnet,
        core::Network::Local => wit::Network::Local,
    }
}

fn key(k: wit::AccountKey) -> core::AccountKey {
    core::AccountKey {
        network: network(k.network),
        address: k.address,
    }
}

fn key_to_wit(k: core::AccountKey) -> wit::AccountKey {
    wit::AccountKey {
        network: network_to_wit(k.network),
        address: k.address,
    }
}

fn state(s: wit::State) -> core::State {
    match s {
        wit::State::Pending => core::State::Pending,
        wit::State::Unfinished => core::State::Unfinished,
        wit::State::Known => core::State::Known,
        wit::State::OwnedHere => core::State::OwnedHere,
        wit::State::WatchOnly => core::State::WatchOnly,
    }
}

fn state_to_wit(s: core::State) -> wit::State {
    match s {
        core::State::Pending => wit::State::Pending,
        core::State::Unfinished => wit::State::Unfinished,
        core::State::Known => wit::State::Known,
        core::State::OwnedHere => wit::State::OwnedHere,
        core::State::WatchOnly => wit::State::WatchOnly,
    }
}

fn entry_to_wit(e: core::Entry) -> wit::Entry {
    wit::Entry {
        key: key_to_wit(e.key),
        state: state_to_wit(e.state),
        changed: wit::Stamp {
            device: e.changed.device,
            counter: e.changed.counter,
        },
        removed: e.removed,
    }
}

fn snapshot(s: wit::LedgerSnapshot) -> core::LedgerSnapshot {
    core::LedgerSnapshot {
        protocol_version: s.protocol_version,
        sequence: s.sequence,
        close_time: s.close_time,
        entries: s
            .entries
            .into_iter()
            .map(|e| core::LedgerEntry {
                entry_xdr: e.entry_xdr,
                live_until_ledger: e.live_until_ledger,
            })
            .collect(),
        absent_keys: s.absent_keys,
    }
}

fn snapshot_to_wit(s: &core::LedgerSnapshot) -> wit::LedgerSnapshot {
    wit::LedgerSnapshot {
        protocol_version: s.protocol_version,
        sequence: s.sequence,
        close_time: s.close_time,
        entries: s
            .entries
            .iter()
            .map(|e| wit::LedgerEntry {
                entry_xdr: e.entry_xdr.clone(),
                live_until_ledger: e.live_until_ledger,
            })
            .collect(),
        absent_keys: s.absent_keys.clone(),
    }
}

fn outcome_to_wit(o: core::Outcome) -> wit::Outcome {
    match o {
        core::Outcome::Done(e) => wit::Outcome::Done(entry_to_wit(e)),
        core::Outcome::NeedsState(keys) => wit::Outcome::NeedsState(keys),
    }
}

fn error_to_wit(e: core::RegistryError) -> wit::RegistryError {
    match e {
        core::RegistryError::InvalidAddress => wit::RegistryError::InvalidAddress,
        core::RegistryError::NotDeployed => wit::RegistryError::NotDeployed,
        core::RegistryError::NotProven(why) => wit::RegistryError::NotProven(why),
        core::RegistryError::UnknownEntry => wit::RegistryError::UnknownEntry,
        core::RegistryError::WrongState(s) => wit::RegistryError::WrongState(state_to_wit(s)),
        core::RegistryError::UnknownChallenge => wit::RegistryError::UnknownChallenge,
        core::RegistryError::UnsupportedVersion(v) => wit::RegistryError::UnsupportedVersion(v),
        core::RegistryError::Malformed(why) => wit::RegistryError::Malformed(why),
        core::RegistryError::StoreFailed(why) => wit::RegistryError::StoreFailed(why),
        core::RegistryError::VerifierFailed(why) => wit::RegistryError::VerifierFailed(why),
    }
}

type Answer<T> = Result<T, wit::RegistryError>;

fn entries_to_wit(entries: Vec<core::Entry>) -> Vec<wit::Entry> {
    entries.into_iter().map(entry_to_wit).collect()
}

impl Guest for Component {
    fn parse_address(text: String) -> Answer<wit::ContractAddress> {
        let parsed = core::parse_address(&text).map_err(error_to_wit)?;
        Ok(wit::ContractAddress {
            strkey: parsed.strkey,
            hash: parsed.hash.to_vec(),
        })
    }

    fn reserve(k: wit::AccountKey, setup_public_key: Vec<u8>) -> Answer<wit::Entry> {
        registry()
            .reserve(&key(k), &setup_public_key)
            .map(entry_to_wit)
            .map_err(error_to_wit)
    }

    fn finish_setup(k: wit::AccountKey, s: wit::LedgerSnapshot) -> Answer<wit::Outcome> {
        registry()
            .finish_setup(&key(k), &snapshot(s))
            .map(outcome_to_wit)
            .map_err(error_to_wit)
    }

    fn expire(k: wit::AccountKey) -> Answer<wit::Entry> {
        registry()
            .expire(&key(k))
            .map(entry_to_wit)
            .map_err(error_to_wit)
    }

    fn issue_challenge(
        k: wit::AccountKey,
        entropy: Vec<u8>,
        latest_ledger: u32,
    ) -> Answer<wit::Challenge> {
        let c = registry()
            .issue_challenge(&key(k), &entropy, latest_ledger)
            .map_err(error_to_wit)?;
        Ok(wit::Challenge {
            key: key_to_wit(c.key),
            nonce: c.nonce,
            preimage_xdr: c.preimage_xdr,
            expiration_ledger: c.expiration_ledger,
        })
    }

    fn prove(
        nonce: Vec<u8>,
        proof: wit::SignedAuthEntry,
        s: wit::LedgerSnapshot,
    ) -> Answer<wit::Outcome> {
        let proof = core::SignedAuthEntry {
            entry_xdr: proof.entry_xdr,
        };
        registry()
            .prove(&nonce, &proof, &snapshot(s))
            .map(outcome_to_wit)
            .map_err(error_to_wit)
    }

    fn note(k: wit::AccountKey, s: wit::LedgerSnapshot) -> Answer<wit::Outcome> {
        registry()
            .note(&key(k), &snapshot(s))
            .map(outcome_to_wit)
            .map_err(error_to_wit)
    }

    fn remove(k: wit::AccountKey) -> Answer<()> {
        registry().remove(&key(k)).map_err(error_to_wit)
    }

    fn list(only: Option<wit::State>) -> Answer<Vec<wit::Entry>> {
        registry()
            .list(only.map(state))
            .map(entries_to_wit)
            .map_err(error_to_wit)
    }

    fn export() -> Answer<Vec<u8>> {
        registry().export().map_err(error_to_wit)
    }

    fn import(bytes: Vec<u8>) -> Answer<Vec<wit::Entry>> {
        registry()
            .import(&bytes)
            .map(entries_to_wit)
            .map_err(error_to_wit)
    }

    fn migrate(
        legacy: Vec<wit::LegacyEntry>,
        held: Vec<wit::AccountKey>,
    ) -> Answer<Vec<wit::Entry>> {
        let legacy: Vec<core::LegacyEntry> = legacy
            .into_iter()
            .map(|e| match e {
                wit::LegacyEntry::Account(k) => core::LegacyEntry::Account(key(k)),
                wit::LegacyEntry::Pending((k, pk)) => core::LegacyEntry::Pending(key(k), pk),
                wit::LegacyEntry::Unfinished(k) => core::LegacyEntry::Unfinished(key(k)),
            })
            .collect();
        let held: Vec<core::AccountKey> = held.into_iter().map(key).collect();
        registry()
            .migrate(&legacy, &held)
            .map(entries_to_wit)
            .map_err(error_to_wit)
    }
}
