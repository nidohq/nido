//! One test per row of `STATE_MACHINE.md`'s command tables, plus the format
//! and store behaviour the tables rely on.

mod support;

use nido_registry::{
    parse_address, Entry, LegacyEntry, Network, Outcome, Registry, RegistryError, State, Verdict,
    CHALLENGE_LEDGERS, MAX_CHALLENGES, MAX_COUNTER, MAX_IMPORT_COUNTER,
};
use support::*;

const PK: [u8; 32] = [9; 32];

fn done(outcome: Outcome) -> Entry {
    match outcome {
        Outcome::Done(entry) => entry,
        Outcome::NeedsState(keys) => panic!("expected done, needs {keys:?}"),
    }
}

fn state(reg: &mut TestRegistry, i: u8) -> Option<(State, bool)> {
    let seen = records(reg);
    seen.get(&("testnet".to_owned(), address(i))).map(|s| {
        let state = match s.state.as_str() {
            "pending" => State::Pending,
            "unfinished" => State::Unfinished,
            "known" => State::Known,
            "owned-here" => State::OwnedHere,
            "watch-only" => State::WatchOnly,
            other => panic!("unknown state {other}"),
        };
        (state, s.removed)
    })
}

fn owned(reg: &mut TestRegistry, i: u8) {
    reg.reserve(&testnet(i), &PK).unwrap();
    done(reg.finish_setup(&testnet(i), &deployed(i)).unwrap());
}

fn known(reg: &mut TestRegistry, i: u8) {
    done(reg.note(&testnet(i), &deployed(i)).unwrap());
}

#[test]
fn parse_address_accepts_only_checksummed_contract_addresses() {
    let parsed = parse_address(&address(1)).unwrap();
    assert_eq!(parsed.hash, hash(1));
    assert_eq!(parsed.strkey, address(1));
    assert_eq!(
        parse_address(&address(1).to_lowercase()),
        Err(RegistryError::InvalidAddress)
    );
    let mut bad = address(1);
    bad.replace_range(10..11, if &bad[10..11] == "A" { "B" } else { "A" });
    assert_eq!(parse_address(&bad), Err(RegistryError::InvalidAddress));
    let account = stellar_strkey::ed25519::PublicKey([1; 32]).to_string();
    assert_eq!(
        parse_address(account.as_str()),
        Err(RegistryError::InvalidAddress)
    );
}

#[test]
fn every_keyed_command_refuses_a_bad_address() {
    let mut reg = registry("a");
    let bad = nido_registry::AccountKey {
        network: Network::Testnet,
        address: "CNOTANADDRESS".into(),
    };
    assert_eq!(reg.reserve(&bad, &PK), Err(RegistryError::InvalidAddress));
    assert_eq!(
        reg.finish_setup(&bad, &empty()),
        Err(RegistryError::InvalidAddress)
    );
    assert_eq!(reg.expire(&bad), Err(RegistryError::InvalidAddress));
    assert_eq!(
        reg.issue_challenge(&bad, &[0; 8], 1),
        Err(RegistryError::InvalidAddress)
    );
    assert_eq!(reg.note(&bad, &empty()), Err(RegistryError::InvalidAddress));
    assert_eq!(reg.remove(&bad), Err(RegistryError::InvalidAddress));
    assert!(reg.store().bytes.is_none());
}

#[test]
fn reserve() {
    let mut reg = registry("a");
    // absent -> pending
    let e = reg.reserve(&testnet(1), &PK).unwrap();
    assert_eq!((e.state, e.removed), (State::Pending, false));
    // pending, same key -> unchanged, no write
    let before = reg.store().bytes.clone();
    assert_eq!(reg.reserve(&testnet(1), &PK).unwrap(), e);
    assert_eq!(reg.store().bytes, before);
    // pending, another key -> wrong-state, nothing written
    assert_eq!(
        reg.reserve(&testnet(1), &[8; 32]),
        Err(RegistryError::WrongState(State::Pending))
    );
    assert_eq!(reg.store().bytes, before);
    // removed -> pending
    reg.remove(&testnet(1)).unwrap();
    assert_eq!(reg.reserve(&testnet(1), &PK).unwrap().state, State::Pending);
    // unfinished, known, owned-here -> wrong-state
    reg.expire(&testnet(1)).unwrap();
    assert_eq!(
        reg.reserve(&testnet(1), &PK),
        Err(RegistryError::WrongState(State::Unfinished))
    );
    known(&mut reg, 2);
    assert_eq!(
        reg.reserve(&testnet(2), &PK),
        Err(RegistryError::WrongState(State::Known))
    );
    owned(&mut reg, 3);
    assert_eq!(
        reg.reserve(&testnet(3), &PK),
        Err(RegistryError::WrongState(State::OwnedHere))
    );
    // a key that is not 32 bytes
    assert!(matches!(
        reg.reserve(&testnet(4), &[1; 31]),
        Err(RegistryError::Malformed(_))
    ));
}

#[test]
fn finish_setup() {
    let mut reg = registry("a");
    // absent -> unknown-entry
    assert_eq!(
        reg.finish_setup(&testnet(1), &deployed(1)),
        Err(RegistryError::UnknownEntry)
    );
    // pending: unknown -> needs-state naming the instance key, nothing written
    reg.reserve(&testnet(1), &PK).unwrap();
    let before = reg.store().bytes.clone();
    assert_eq!(
        reg.finish_setup(&testnet(1), &empty()).unwrap(),
        Outcome::NeedsState(vec![nido_registry::instance_key(hash(1))])
    );
    assert_eq!(reg.store().bytes, before);
    // pending: not deployed -> not-deployed
    assert_eq!(
        reg.finish_setup(&testnet(1), &absent(1)),
        Err(RegistryError::NotDeployed)
    );
    // another account's instance is not this one's
    assert!(matches!(
        reg.finish_setup(&testnet(1), &deployed(2)).unwrap(),
        Outcome::NeedsState(_)
    ));
    // pending: deployed -> owned-here
    assert_eq!(
        done(reg.finish_setup(&testnet(1), &deployed(1)).unwrap()).state,
        State::OwnedHere
    );
    // owned-here -> unchanged
    let before = reg.store().bytes.clone();
    done(reg.finish_setup(&testnet(1), &deployed(1)).unwrap());
    assert_eq!(reg.store().bytes, before);
    // unfinished: deployed -> owned-here
    reg.reserve(&testnet(2), &PK).unwrap();
    reg.expire(&testnet(2)).unwrap();
    assert_eq!(
        done(reg.finish_setup(&testnet(2), &deployed(2)).unwrap()).state,
        State::OwnedHere
    );
    // known -> wrong-state; removed -> unknown-entry
    known(&mut reg, 3);
    assert_eq!(
        reg.finish_setup(&testnet(3), &deployed(3)),
        Err(RegistryError::WrongState(State::Known))
    );
    reg.remove(&testnet(3)).unwrap();
    assert_eq!(
        reg.finish_setup(&testnet(3), &deployed(3)),
        Err(RegistryError::UnknownEntry)
    );
}

#[test]
fn finish_setup_refuses_a_contradictory_or_garbled_snapshot() {
    let mut reg = registry("a");
    reg.reserve(&testnet(1), &PK).unwrap();
    let mut both = deployed(1);
    both.absent_keys = absent(1).absent_keys;
    assert!(matches!(
        reg.finish_setup(&testnet(1), &both),
        Err(RegistryError::Malformed(_))
    ));
    let mut garbled = empty();
    garbled.entries.push(nido_registry::LedgerEntry {
        entry_xdr: vec![0xff],
        live_until_ledger: None,
    });
    assert!(matches!(
        reg.finish_setup(&testnet(1), &garbled),
        Err(RegistryError::Malformed(_))
    ));
    assert!(matches!(
        reg.finish_setup(&testnet(1), &deployed_nested(1, 600)),
        Err(RegistryError::Malformed(_))
    ));
    assert!(matches!(
        reg.note(&testnet(2), &deployed_nested(2, 600)),
        Err(RegistryError::Malformed(_))
    ));
    done(
        reg.finish_setup(&testnet(1), &deployed_nested(1, 100))
            .unwrap(),
    );
}

#[test]
fn expire() {
    let mut reg = registry("a");
    assert_eq!(reg.expire(&testnet(1)), Err(RegistryError::UnknownEntry));
    reg.reserve(&testnet(1), &PK).unwrap();
    assert_eq!(reg.expire(&testnet(1)).unwrap().state, State::Unfinished);
    let before = reg.store().bytes.clone();
    assert_eq!(reg.expire(&testnet(1)).unwrap().state, State::Unfinished);
    assert_eq!(reg.store().bytes, before);
    let stored = String::from_utf8(before.unwrap()).unwrap();
    assert!(
        !stored.contains("setupPublicKey"),
        "expire drops the setup public key: {stored}"
    );
    owned(&mut reg, 2);
    assert_eq!(
        reg.expire(&testnet(2)),
        Err(RegistryError::WrongState(State::OwnedHere))
    );
    reg.remove(&testnet(2)).unwrap();
    assert_eq!(reg.expire(&testnet(2)), Err(RegistryError::UnknownEntry));
}

#[test]
fn note() {
    let mut reg = registry("a");
    assert_eq!(
        reg.note(&testnet(1), &absent(1)),
        Err(RegistryError::NotDeployed)
    );
    assert!(matches!(
        reg.note(&testnet(1), &empty()).unwrap(),
        Outcome::NeedsState(_)
    ));
    assert!(reg.store().bytes.is_none());
    assert_eq!(
        done(reg.note(&testnet(1), &deployed(1)).unwrap()).state,
        State::Known
    );
    // any live state -> unchanged, whatever the snapshot says
    owned(&mut reg, 2);
    assert_eq!(
        done(reg.note(&testnet(2), &absent(2)).unwrap()).state,
        State::OwnedHere
    );
    reg.reserve(&testnet(3), &PK).unwrap();
    assert_eq!(
        done(reg.note(&testnet(3), &deployed(3)).unwrap()).state,
        State::Pending
    );
    // removed -> known
    reg.remove(&testnet(1)).unwrap();
    assert_eq!(
        done(reg.note(&testnet(1), &deployed(1)).unwrap()).state,
        State::Known
    );
}

#[test]
fn remove() {
    let mut reg = registry("a");
    assert_eq!(reg.remove(&testnet(1)), Err(RegistryError::UnknownEntry));
    owned(&mut reg, 1);
    reg.remove(&testnet(1)).unwrap();
    assert_eq!(state(&mut reg, 1), Some((State::OwnedHere, true)));
    assert!(reg.list(None).unwrap().is_empty());
    let before = reg.store().bytes.clone();
    reg.remove(&testnet(1)).unwrap();
    assert_eq!(reg.store().bytes, before);
}

#[test]
fn list_filters_live_entries_by_state() {
    let mut reg = registry("a");
    owned(&mut reg, 1);
    known(&mut reg, 2);
    reg.reserve(&testnet(3), &PK).unwrap();
    owned(&mut reg, 4);
    reg.remove(&testnet(4)).unwrap();
    let owned_here: Vec<_> = reg
        .list(Some(State::OwnedHere))
        .unwrap()
        .into_iter()
        .map(|e| e.key)
        .collect();
    assert_eq!(owned_here, vec![testnet(1)]);
    assert_eq!(reg.list(None).unwrap().len(), 3);
}

#[test]
fn a_local_network_keys_its_own_records_and_proves_with_its_passphrase() {
    let mut reg = registry("a");
    reg.note(&key(Network::Local, 1), &deployed(1)).unwrap();
    reg.note(&key(Network::Testnet, 1), &deployed(1)).unwrap();
    assert_eq!(reg.list(None).unwrap().len(), 2);
    let exported = String::from_utf8(reg.export().unwrap()).unwrap();
    assert!(exported.contains(r#""network":"local""#), "{exported}");
    assert!(registry("b").import(exported.as_bytes()).is_ok());

    let c = reg
        .issue_challenge(&key(Network::Local, 2), &[2; 8], 100)
        .unwrap();
    reg.prove(&c.nonce, &proof(&c, 2, Tamper::None), &at_ledger(120))
        .unwrap();
    let (passphrase, _) = &reg.verifier_mut().seen[0];
    assert_eq!(passphrase, "Standalone Network ; February 2017");
}

#[test]
fn records_are_keyed_by_network_and_address() {
    let mut reg = registry("a");
    reg.note(&key(Network::Testnet, 1), &deployed(1)).unwrap();
    reg.note(&key(Network::Mainnet, 1), &deployed(1)).unwrap();
    assert_eq!(reg.list(None).unwrap().len(), 2);
    let lower = nido_registry::AccountKey {
        network: Network::Testnet,
        address: address(1).to_lowercase(),
    };
    assert_eq!(
        reg.note(&lower, &deployed(1)),
        Err(RegistryError::InvalidAddress)
    );
    assert_eq!(reg.list(None).unwrap().len(), 2);
}

mod prove {
    use super::*;

    fn challenged(reg: &mut TestRegistry, i: u8) -> nido_registry::Challenge {
        reg.issue_challenge(&testnet(i), &[i, 1, 2, 3, 4, 5, 6, 7, 99], 100)
            .unwrap()
    }

    #[test]
    fn issue_challenge_changes_no_record_and_expires_after_a_fixed_number_of_ledgers() {
        let mut reg = registry("a");
        let c = challenged(&mut reg, 1);
        assert_eq!(c.nonce, vec![1, 1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(c.expiration_ledger, 100 + CHALLENGE_LEDGERS);
        assert!(!c.preimage_xdr.is_empty());
        assert!(reg.list(None).unwrap().is_empty());
        assert!(matches!(
            reg.issue_challenge(&testnet(1), &[0; 7], 1),
            Err(RegistryError::Malformed(_))
        ));
    }

    #[test]
    fn an_accepted_proof_makes_the_entry_owned_here_from_any_state() {
        for setup in 0..4u8 {
            let mut reg = registry("a");
            match setup {
                0 => {}
                1 => known(&mut reg, 1),
                2 => {
                    known(&mut reg, 1);
                    reg.remove(&testnet(1)).unwrap();
                }
                _ => {
                    reg.reserve(&testnet(1), &PK).unwrap();
                    reg.expire(&testnet(1)).unwrap();
                }
            }
            let c = challenged(&mut reg, 1);
            let entry = done(
                reg.prove(&c.nonce, &proof(&c, 1, Tamper::None), &at_ledger(120))
                    .unwrap(),
            );
            assert_eq!((entry.state, entry.removed), (State::OwnedHere, false));
            let (passphrase, _) = &reg.verifier_mut().seen[0];
            assert_eq!(passphrase, Network::Testnet.passphrase());
            // single use
            assert_eq!(
                reg.prove(&c.nonce, &proof(&c, 1, Tamper::None), &at_ledger(120)),
                Err(RegistryError::UnknownChallenge)
            );
        }
    }

    #[test]
    fn the_verifier_runs_the_proof_invocation_with_the_signed_entry() {
        use stellar_xdr::{Limits, OperationBody, ReadXdr, TransactionEnvelope};
        let mut reg = registry("a");
        let c = challenged(&mut reg, 1);
        let p = proof(&c, 1, Tamper::None);
        reg.prove(&c.nonce, &p, &at_ledger(120)).unwrap();
        let (_, envelope) = &reg.verifier_mut().seen[0];
        let TransactionEnvelope::Tx(tx) =
            TransactionEnvelope::from_xdr(envelope, Limits::none()).unwrap()
        else {
            panic!("a v1 envelope")
        };
        let OperationBody::InvokeHostFunction(op) = &tx.tx.operations[0].body else {
            panic!("an invoke")
        };
        assert_eq!(op.auth.len(), 1);
        assert_eq!(
            op.auth[0],
            stellar_xdr::SorobanAuthorizationEntry::from_xdr(&p.entry_xdr, Limits::none()).unwrap()
        );
    }

    #[test]
    fn a_proof_that_is_not_the_challenges_own_is_refused_and_uses_the_challenge_up() {
        for tamper in [
            Tamper::OtherAccount,
            Tamper::OtherNonce,
            Tamper::OtherExpiry,
            Tamper::OtherCall,
            Tamper::V2Credentials,
            Tamper::TooDeep,
            Tamper::NotXdr,
        ] {
            let mut reg = registry("a");
            let c = challenged(&mut reg, 1);
            let refused = reg.prove(&c.nonce, &proof(&c, 1, tamper), &at_ledger(120));
            assert!(
                matches!(refused, Err(RegistryError::NotProven(_))),
                "{tamper:?}: {refused:?}"
            );
            assert!(
                reg.verifier_mut().seen.is_empty(),
                "{tamper:?} reached the verifier"
            );
            assert_eq!(
                reg.prove(&c.nonce, &proof(&c, 1, Tamper::None), &at_ledger(120)),
                Err(RegistryError::UnknownChallenge),
                "{tamper:?} left the challenge usable"
            );
            assert!(reg.list(None).unwrap().is_empty());
        }
    }

    #[test]
    fn an_expired_challenge_is_refused_and_used_up() {
        let mut reg = registry("a");
        let c = challenged(&mut reg, 1);
        // the expiration ledger itself is still in time
        reg.verifier_mut().answer = Ok(Verdict::NeedsState(vec![vec![1]]));
        assert!(matches!(
            reg.prove(
                &c.nonce,
                &proof(&c, 1, Tamper::None),
                &at_ledger(c.expiration_ledger)
            )
            .unwrap(),
            Outcome::NeedsState(_)
        ));
        assert_eq!(
            reg.prove(
                &c.nonce,
                &proof(&c, 1, Tamper::None),
                &at_ledger(c.expiration_ledger + 1)
            ),
            Err(RegistryError::NotProven("the challenge expired".into()))
        );
        assert_eq!(
            reg.prove(&c.nonce, &proof(&c, 1, Tamper::None), &at_ledger(120)),
            Err(RegistryError::UnknownChallenge)
        );
    }

    #[test]
    fn a_refused_verdict_uses_the_challenge_up_and_needs_state_or_a_port_error_does_not() {
        let mut reg = registry("a");
        let c = challenged(&mut reg, 1);
        let p = proof(&c, 1, Tamper::None);
        let before = reg.store().bytes.clone();
        reg.verifier_mut().answer = Ok(Verdict::NeedsState(vec![vec![4, 2]]));
        assert_eq!(
            reg.prove(&c.nonce, &p, &at_ledger(120)).unwrap(),
            Outcome::NeedsState(vec![vec![4, 2]])
        );
        reg.verifier_mut().answer = Err("sim crashed".into());
        assert_eq!(
            reg.prove(&c.nonce, &p, &at_ledger(120)),
            Err(RegistryError::VerifierFailed("sim crashed".into()))
        );
        assert_eq!(reg.store().bytes, before);
        reg.verifier_mut().answer = Ok(Verdict::Refused("bad signature".into()));
        assert_eq!(
            reg.prove(&c.nonce, &p, &at_ledger(120)),
            Err(RegistryError::NotProven("bad signature".into()))
        );
        reg.verifier_mut().answer = Ok(Verdict::Accepted);
        assert_eq!(
            reg.prove(&c.nonce, &p, &at_ledger(120)),
            Err(RegistryError::UnknownChallenge)
        );
        assert!(reg.list(None).unwrap().is_empty());
    }

    #[test]
    fn at_most_a_fixed_number_of_challenges_are_kept() {
        let mut reg = registry("a");
        let first = reg.issue_challenge(&testnet(1), &[0; 8], 1).unwrap();
        for n in 1..=u8::try_from(MAX_CHALLENGES).unwrap() {
            reg.issue_challenge(&testnet(1), &[n; 8], 100).unwrap();
        }
        assert_eq!(
            reg.prove(&first.nonce, &proof(&first, 1, Tamper::None), &at_ledger(2)),
            Err(RegistryError::UnknownChallenge)
        );
    }

    #[test]
    fn a_new_challenge_is_kept_even_when_it_expires_first() {
        let mut reg = registry("a");
        for n in 1..=u8::try_from(MAX_CHALLENGES).unwrap() {
            reg.issue_challenge(&testnet(1), &[n; 8], 100).unwrap();
        }
        let lagging = reg.issue_challenge(&testnet(1), &[0; 8], 1).unwrap();
        let proven = reg.prove(
            &lagging.nonce,
            &proof(&lagging, 1, Tamper::None),
            &at_ledger(2),
        );
        assert_eq!(done(proven.unwrap()).state, State::OwnedHere);
    }
}

mod migrate {
    use super::*;

    #[test]
    fn follows_the_table() {
        let mut reg = registry("a");
        let added = reg
            .migrate(
                &[
                    LegacyEntry::Account(testnet(1)),
                    LegacyEntry::Account(testnet(2)),
                    LegacyEntry::Pending(testnet(3), PK.to_vec()),
                    LegacyEntry::Pending(testnet(4), vec![1, 2, 3]),
                    LegacyEntry::Unfinished(testnet(5)),
                ],
                &[testnet(1)],
            )
            .unwrap();
        let got: Vec<_> = added
            .iter()
            .map(|e| (e.key.address.clone(), e.state))
            .collect();
        assert_eq!(
            got,
            vec![
                (address(1), State::OwnedHere),
                (address(3), State::Pending),
                (address(4), State::Unfinished),
                (address(5), State::Unfinished),
            ]
        );
    }

    #[test]
    fn skips_bad_addresses_and_keys_that_have_a_record() {
        let mut reg = registry("a");
        known(&mut reg, 2);
        reg.remove(&testnet(2)).unwrap();
        known(&mut reg, 3);
        let bad = nido_registry::AccountKey {
            network: Network::Testnet,
            address: "not-an-address".into(),
        };
        let added = reg
            .migrate(
                &[
                    LegacyEntry::Account(bad.clone()),
                    LegacyEntry::Account(testnet(2)),
                    LegacyEntry::Account(testnet(3)),
                ],
                &[bad, testnet(2), testnet(3)],
            )
            .unwrap();
        assert!(added.is_empty());
        assert_eq!(state(&mut reg, 2), Some((State::Known, true)));
        assert_eq!(state(&mut reg, 3), Some((State::Known, false)));
    }

    #[test]
    fn an_account_listed_as_a_setup_too_migrates_as_an_account() {
        let mut reg = registry("a");
        reg.migrate(
            &[
                LegacyEntry::Pending(testnet(1), PK.to_vec()),
                LegacyEntry::Account(testnet(1)),
            ],
            &[testnet(1)],
        )
        .unwrap();
        assert_eq!(state(&mut reg, 1), Some((State::OwnedHere, false)));
    }

    #[test]
    fn an_account_that_is_not_held_is_dropped_with_its_setups() {
        let mut reg = registry("a");
        let added = reg
            .migrate(
                &[
                    LegacyEntry::Pending(testnet(1), PK.to_vec()),
                    LegacyEntry::Unfinished(testnet(1)),
                    LegacyEntry::Account(testnet(1)),
                    LegacyEntry::Unfinished(testnet(2)),
                ],
                &[],
            )
            .unwrap();
        let got: Vec<_> = added
            .iter()
            .map(|e| (e.key.address.clone(), e.state))
            .collect();
        assert_eq!(got, vec![(address(2), State::Unfinished)]);
        assert_eq!(state(&mut reg, 1), None);
    }

    #[test]
    fn running_it_again_adds_nothing() {
        let mut reg = registry("a");
        let legacy = [
            LegacyEntry::Account(testnet(1)),
            LegacyEntry::Unfinished(testnet(2)),
        ];
        reg.migrate(&legacy, &[testnet(1)]).unwrap();
        let before = reg.store().bytes.clone();
        assert!(reg.migrate(&legacy, &[testnet(1)]).unwrap().is_empty());
        assert_eq!(reg.store().bytes, before);
    }
}

mod format {
    use super::*;

    #[test]
    fn an_unknown_version_or_garbage_is_refused_and_never_overwritten() {
        for (bytes, want) in [
            (
                br#"{"version":2,"records":[]}"#.to_vec(),
                RegistryError::UnsupportedVersion(2),
            ),
            (
                b"[]".to_vec(),
                RegistryError::Malformed("no version".into()),
            ),
        ] {
            let mut reg = registry("a");
            reg.store_mut().bytes = Some(bytes.clone());
            assert_eq!(reg.list(None), Err(want.clone()));
            assert_eq!(reg.note(&testnet(1), &deployed(1)), Err(want.clone()));
            assert_eq!(reg.import(&bytes), Err(want));
            assert_eq!(reg.store().bytes, Some(bytes));
        }
        let mut reg = registry("a");
        assert!(matches!(reg.list(None), Ok(v) if v.is_empty()));
        reg.store_mut().bytes = Some(b"not json".to_vec());
        assert!(matches!(reg.list(None), Err(RegistryError::Malformed(_))));
    }

    #[test]
    fn the_export_carries_no_setup_key_or_challenge() {
        let mut reg = registry("a");
        reg.reserve(&testnet(1), &PK).unwrap();
        reg.issue_challenge(&testnet(2), &[5; 8], 1).unwrap();
        let stored = String::from_utf8(reg.store().bytes.clone().unwrap()).unwrap();
        assert!(stored.contains("setupPublicKey") && stored.contains("challenges"));
        let exported = String::from_utf8(reg.export().unwrap()).unwrap();
        assert!(!exported.contains("setupPublicKey"), "{exported}");
        assert!(!exported.contains("challenges"), "{exported}");
        assert!(!exported.contains(&"09".repeat(32)), "{exported}");
    }

    #[test]
    fn a_device_id_longer_than_64_bytes_is_refused() {
        let doc = |device: &str| {
            format!(
                r#"{{"version":1,"records":[{{"network":"testnet","address":"{}","state":"known","changed":{{"device":"{device}","counter":3}},"removed":false}}]}}"#,
                address(1)
            )
        };
        assert!(registry("a")
            .import(doc(&"d".repeat(64)).as_bytes())
            .is_ok());
        let mut reg = registry("a");
        assert!(matches!(
            reg.import(doc(&"d".repeat(65)).as_bytes()),
            Err(RegistryError::Malformed(_))
        ));
        assert!(reg.store().bytes.is_none());

        // A stamper that hands a longer one is refused before anything is written.
        let mut long = Registry::new(
            MemStore::default(),
            Counter::new(&"d".repeat(65)),
            StandIn::default(),
        );
        assert!(matches!(
            long.note(&testnet(1), &deployed(1)),
            Err(RegistryError::Malformed(_))
        ));
        assert!(long.store().bytes.is_none());
    }

    #[test]
    fn import_refuses_the_fields_only_the_stored_document_carries() {
        let record = format!(
            r#"{{"network":"testnet","address":"{}","state":"known","changed":{{"device":"b","counter":3}},"removed":false}}"#,
            address(1)
        );
        let pending = format!(
            r#"{{"network":"testnet","address":"{}","state":"pending","changed":{{"device":"b","counter":3}},"removed":false,"setupPublicKey":"{}"}}"#,
            address(2),
            "09".repeat(32)
        );
        for doc in [
            format!(r#"{{"version":1,"records":[{record}],"clock":3}}"#),
            format!(r#"{{"version":1,"records":[{record}],"challenges":[]}}"#),
            format!(r#"{{"version":1,"records":[{pending}]}}"#),
        ] {
            let mut reg = registry("a");
            assert!(
                matches!(reg.import(doc.as_bytes()), Err(RegistryError::Malformed(_))),
                "{doc}"
            );
            assert!(reg.store().bytes.is_none());
        }
        // A stored document is not an export.
        let mut stored = registry("b");
        stored.reserve(&testnet(3), &PK).unwrap();
        let bytes = stored.store().bytes.clone().unwrap();
        assert!(matches!(
            registry("a").import(&bytes),
            Err(RegistryError::Malformed(_))
        ));
        // An export is.
        assert!(registry("a").import(&stored.export().unwrap()).is_ok());
    }

    #[test]
    fn import_refuses_a_document_with_one_bad_record() {
        let mut reg = registry("a");
        let doc = format!(
            r#"{{"version":1,"records":[
                {{"network":"testnet","address":"{}","state":"known","changed":{{"device":"b","counter":3}},"removed":false}},
                {{"network":"testnet","address":"CBAD","state":"known","changed":{{"device":"b","counter":3}},"removed":false}}
            ]}}"#,
            address(1)
        );
        assert!(matches!(
            reg.import(doc.as_bytes()),
            Err(RegistryError::Malformed(_))
        ));
        assert!(reg.store().bytes.is_none());
    }

    #[test]
    fn a_counter_javascript_cannot_hold_exactly_makes_a_document_malformed() {
        let doc = |counter: u64, clock: u64| {
            format!(
                r#"{{"version":1,"records":[{{"network":"testnet","address":"{}","state":"known","changed":{{"device":"b","counter":{counter}}},"removed":false}}],"clock":{clock}}}"#,
                address(1)
            )
        };
        for bad in [
            doc(MAX_COUNTER + 1, 0),
            doc(u64::MAX, 0),
            doc(1, MAX_COUNTER + 1),
        ] {
            let mut reg = registry("a");
            assert!(matches!(
                reg.import(bad.as_bytes()),
                Err(RegistryError::Malformed(_))
            ));
            assert!(reg.store().bytes.is_none());
            reg.store_mut().bytes = Some(bad.clone().into_bytes());
            assert!(matches!(reg.list(None), Err(RegistryError::Malformed(_))));
        }

        let mut reg = registry("a");
        reg.store_mut().bytes = Some(doc(MAX_COUNTER, MAX_COUNTER).into_bytes());
        assert_eq!(reg.list(None).unwrap().len(), 1);
    }

    #[test]
    fn an_import_never_uses_up_the_counters_local_changes_take() {
        let doc = |counter: u64| {
            format!(
                r#"{{"version":1,"records":[{{"network":"testnet","address":"{}","state":"known","changed":{{"device":"b","counter":{counter}}},"removed":false}}]}}"#,
                address(1)
            )
        };
        for bad in [MAX_IMPORT_COUNTER + 1, MAX_COUNTER] {
            let mut reg = registry("a");
            assert!(matches!(
                reg.import(doc(bad).as_bytes()),
                Err(RegistryError::Malformed(_))
            ));
            assert!(reg.store().bytes.is_none());
        }

        let mut reg = registry("a");
        assert_eq!(
            reg.import(doc(MAX_IMPORT_COUNTER).as_bytes())
                .unwrap()
                .len(),
            1
        );
        assert_eq!(clock(&reg), MAX_IMPORT_COUNTER);
        reg.remove(&testnet(1)).unwrap();
        assert_eq!(state(&mut reg, 1), Some((State::Known, true)));
        done(reg.note(&testnet(2), &deployed(2)).unwrap());
        assert_eq!(clock(&reg), MAX_IMPORT_COUNTER + 2);
    }

    #[test]
    fn a_stamp_the_format_cannot_hold_is_never_written() {
        let stamper = Counter {
            device: "a".into(),
            counter: MAX_COUNTER,
        };
        let mut reg = Registry::new(MemStore::default(), stamper, StandIn::default());
        assert!(matches!(
            reg.note(&testnet(1), &deployed(1)),
            Err(RegistryError::StoreFailed(_))
        ));
        assert!(reg.store().bytes.is_none());
    }
}

mod store {
    use super::*;

    #[test]
    fn a_write_from_another_tab_is_kept_and_the_command_reruns_on_top_of_it() {
        let mut other = registry("tab2");
        known(&mut other, 2);
        let theirs = other.store().bytes.clone();

        let mut reg = registry("a");
        known(&mut reg, 1);
        reg.store_mut().interfere = theirs;
        known(&mut reg, 3);
        let addresses: Vec<_> = reg
            .list(None)
            .unwrap()
            .into_iter()
            .map(|e| e.key.address)
            .collect();
        assert_eq!(
            addresses,
            vec![address(2), address(3)],
            "the other tab's write was overwritten"
        );
    }

    #[test]
    fn a_storage_failure_is_reported() {
        struct Broken;
        impl nido_registry::Store for Broken {
            fn load(&mut self) -> Result<Option<Vec<u8>>, String> {
                Ok(None)
            }
            fn swap(&mut self, _: Option<&[u8]>, _: &[u8]) -> Result<bool, String> {
                Err("quota".into())
            }
        }
        let mut reg = Registry::new(Broken, Counter::new("a"), StandIn::default());
        assert_eq!(
            reg.note(&testnet(1), &deployed(1)),
            Err(RegistryError::StoreFailed("quota".into()))
        );
    }

    #[test]
    fn new_stamps_are_raised_above_every_counter_seen() {
        let mut reg = registry("a");
        let doc = format!(
            r#"{{"version":1,"records":[{{"network":"testnet","address":"{}","state":"owned-here","changed":{{"device":"b","counter":41}},"removed":false}}]}}"#,
            address(1)
        );
        owned(&mut reg, 1);
        // the incoming record is ignored (local owned-here stays), but its counter is seen
        assert!(reg.import(doc.as_bytes()).unwrap().is_empty());
        reg.remove(&testnet(1)).unwrap();
        assert!(records(&mut reg)[&("testnet".into(), address(1))].counter > 41);
        // so importing the same document again does not undo the removal
        assert_eq!(reg.import(doc.as_bytes()).unwrap(), vec![]);
        assert_eq!(state(&mut reg, 1), Some((State::OwnedHere, true)));
    }
}
