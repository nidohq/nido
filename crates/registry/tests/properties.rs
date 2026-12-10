//! Property tests: random command sequences against fake ports and a
//! stand-in verifier, asserting `STATE_MACHINE.md`'s invariants after every
//! step; and the merge rule's order independence and repeatability.

mod support;

use std::collections::BTreeSet;

use nido_registry::{parse_address, LegacyEntry, Network, Outcome, RegistryError, State, Verdict};
use proptest::prelude::*;
use support::*;

#[derive(Clone, Debug)]
enum Ledger {
    Deployed,
    Absent,
    Silent,
}

#[derive(Clone, Debug)]
enum Answer {
    Accept,
    Refuse,
    NeedsState,
    Fail,
}

#[derive(Clone, Debug)]
enum Action {
    Reserve(Network, u8, bool),
    FinishSetup(Network, u8, Ledger),
    Expire(Network, u8),
    IssueChallenge(Network, u8, u8, u32),
    Prove(usize, Answer, u8, u32),
    Note(Network, u8, Ledger),
    Remove(Network, u8),
    Import(Vec<Rec>),
    Migrate(Vec<(u8, Network, u8, bool)>, Vec<(Network, u8)>),
}

/// A record in a generated export.
#[derive(Clone, Debug)]
struct Rec {
    network: Network,
    account: u8,
    state: State,
    counter: u64,
    device: u8,
    removed: bool,
}

const ACCOUNTS: u8 = 4;

fn network() -> impl Strategy<Value = Network> {
    prop_oneof![
        Just(Network::Testnet),
        Just(Network::Mainnet),
        Just(Network::Local)
    ]
}

fn account() -> impl Strategy<Value = u8> {
    1..=ACCOUNTS
}

fn ledger() -> impl Strategy<Value = Ledger> {
    prop_oneof![
        Just(Ledger::Deployed),
        Just(Ledger::Absent),
        Just(Ledger::Silent)
    ]
}

fn state() -> impl Strategy<Value = State> {
    prop_oneof![
        Just(State::Pending),
        Just(State::Unfinished),
        Just(State::Known),
        Just(State::OwnedHere),
        Just(State::WatchOnly),
    ]
}

fn export() -> impl Strategy<Value = Vec<Rec>> {
    prop::collection::vec(
        (
            network(),
            account(),
            state(),
            0u64..60,
            0u8..3,
            any::<bool>(),
        )
            .prop_map(|(network, account, state, counter, device, removed)| Rec {
                network,
                account,
                state,
                counter,
                device,
                removed,
            }),
        0..8,
    )
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        (network(), account(), any::<bool>()).prop_map(|(n, a, k)| Action::Reserve(n, a, k)),
        (network(), account(), ledger()).prop_map(|(n, a, l)| Action::FinishSetup(n, a, l)),
        (network(), account()).prop_map(|(n, a)| Action::Expire(n, a)),
        (network(), account(), any::<u8>(), 0u32..100)
            .prop_map(|(n, a, e, l)| Action::IssueChallenge(n, a, e, l)),
        (
            0usize..8,
            prop_oneof![
                Just(Answer::Accept),
                Just(Answer::Refuse),
                Just(Answer::NeedsState),
                Just(Answer::Fail)
            ],
            0u8..8,
            0u32..200
        )
            .prop_map(|(i, v, t, s)| Action::Prove(i, v, t, s)),
        (network(), account(), ledger()).prop_map(|(n, a, l)| Action::Note(n, a, l)),
        (network(), account()).prop_map(|(n, a)| Action::Remove(n, a)),
        export().prop_map(Action::Import),
        (
            prop::collection::vec((0u8..3, network(), account(), any::<bool>()), 0..6),
            prop::collection::vec((network(), account()), 0..4)
        )
            .prop_map(|(l, h)| Action::Migrate(l, h)),
    ]
}

fn snapshot(ledger: &Ledger, account: u8) -> nido_registry::LedgerSnapshot {
    match ledger {
        Ledger::Deployed => deployed(account),
        Ledger::Absent => absent(account),
        Ledger::Silent => empty(),
    }
}

fn state_name(state: State) -> &'static str {
    match state {
        State::Pending => "pending",
        State::Unfinished => "unfinished",
        State::Known => "known",
        State::OwnedHere => "owned-here",
        State::WatchOnly => "watch-only",
    }
}

fn net_name(network: Network) -> &'static str {
    match network {
        Network::Testnet => "testnet",
        Network::Mainnet => "mainnet",
        Network::Local => "local",
    }
}

/// The JSON of a generated export, one record per key (the first wins).
fn export_bytes(recs: &[Rec]) -> Vec<u8> {
    let mut seen = BTreeSet::new();
    let records: Vec<_> = recs
        .iter()
        .filter(|r| seen.insert((net_name(r.network), r.account)))
        .map(|r| {
            serde_json::json!({
                "network": net_name(r.network),
                "address": address(r.account),
                "state": state_name(r.state),
                "changed": { "device": format!("d{}", r.device), "counter": r.counter },
                "removed": r.removed,
            })
        })
        .collect();
    serde_json::to_vec(&serde_json::json!({ "version": 1, "records": records })).unwrap()
}

fn per_device(s: &Seen) -> bool {
    !s.removed && matches!(s.state.as_str(), "owned-here" | "pending" | "unfinished")
}

/// What one action was allowed to do.
struct Run {
    /// Keys this action may legitimately make owned here.
    may_own: BTreeSet<(String, String)>,
    /// Whether the command's answer forbids any write.
    must_not_write: bool,
}

/// A failure or a `needs-state` answer writes nothing.
fn settle(result: &Result<Option<Outcome>, RegistryError>, out: &mut Run) {
    out.must_not_write = matches!(result, Ok(Some(Outcome::NeedsState(_))) | Err(_));
}

fn run(
    reg: &mut TestRegistry,
    challenges: &mut Vec<(nido_registry::Challenge, u8)>,
    action: &Action,
) -> Run {
    let key_of = |n: Network, a: u8| (net_name(n).to_owned(), address(a));
    let mut out = Run {
        may_own: BTreeSet::new(),
        must_not_write: false,
    };
    match action {
        Action::Reserve(n, a, k) => {
            let r = reg.reserve(&key(*n, *a), &[u8::from(*k); 32]).map(|_| None);
            settle(&r, &mut out);
        }
        Action::FinishSetup(n, a, l) => {
            out.may_own.insert(key_of(*n, *a));
            let r = reg.finish_setup(&key(*n, *a), &snapshot(l, *a)).map(Some);
            settle(&r, &mut out);
        }
        Action::Expire(n, a) => {
            let r = reg.expire(&key(*n, *a)).map(|_| None);
            settle(&r, &mut out);
        }
        Action::IssueChallenge(network, account, entropy, latest) => {
            let challenge = reg
                .issue_challenge(
                    &key(*network, *account),
                    &[*entropy, *account, 0, 0, 0, 0, 0, 1],
                    *latest,
                )
                .unwrap();
            challenges.push((challenge, *account));
        }
        Action::Prove(i, answer, t, sequence) => {
            prove_step(reg, challenges, *i, answer, *t, *sequence, &mut out);
        }
        Action::Note(n, a, l) => {
            let r = reg.note(&key(*n, *a), &snapshot(l, *a)).map(Some);
            settle(&r, &mut out);
        }
        Action::Remove(n, a) => {
            let r = reg.remove(&key(*n, *a)).map(|()| None);
            settle(&r, &mut out);
        }
        Action::Import(recs) => {
            reg.import(&export_bytes(recs)).unwrap();
        }
        Action::Migrate(legacy, held) => {
            let legacy: Vec<_> = legacy
                .iter()
                .map(|(kind, n, a, good_key)| match kind {
                    0 => LegacyEntry::Account(key(*n, *a)),
                    1 => LegacyEntry::Pending(
                        key(*n, *a),
                        if *good_key { vec![3; 32] } else { vec![3; 5] },
                    ),
                    _ => LegacyEntry::Unfinished(key(*n, *a)),
                })
                .collect();
            let held: Vec<_> = held.iter().map(|(n, a)| key(*n, *a)).collect();
            for k in &held {
                out.may_own
                    .insert((net_name(k.network).to_owned(), k.address.clone()));
            }
            reg.migrate(&legacy, &held).unwrap();
        }
    }
    out
}

/// Proves against the `i`th challenge issued so far (or an unknown nonce),
/// with the stand-in answering `answer` and the proof altered by `t`.
fn prove_step(
    reg: &mut TestRegistry,
    challenges: &[(nido_registry::Challenge, u8)],
    i: usize,
    answer: &Answer,
    t: u8,
    sequence: u32,
    out: &mut Run,
) {
    let (challenge, account, nonce) = if challenges.is_empty() {
        (None, 1, vec![0xee; 8])
    } else {
        let (c, a) = challenges[i % challenges.len()].clone();
        let nonce = c.nonce.clone();
        (Some(c), a, nonce)
    };
    reg.verifier_mut().answer = match answer {
        Answer::Accept => Ok(Verdict::Accepted),
        Answer::Refuse => Ok(Verdict::Refused("no".into())),
        Answer::NeedsState => Ok(Verdict::NeedsState(vec![vec![1]])),
        Answer::Fail => Err("port".into()),
    };
    let tamper = [
        Tamper::None,
        Tamper::None,
        Tamper::None,
        Tamper::OtherAccount,
        Tamper::OtherNonce,
        Tamper::OtherExpiry,
        Tamper::OtherCall,
        Tamper::NotXdr,
    ][usize::from(t)];
    let proof = match &challenge {
        Some(c) => proof(c, account, tamper),
        None => nido_registry::SignedAuthEntry { entry_xdr: vec![] },
    };
    if let Some(c) = &challenge {
        out.may_own
            .insert((net_name(c.key.network).to_owned(), c.key.address.clone()));
    }
    let result = reg.prove(&nonce, &proof, &at_ledger(sequence));
    let accepted = matches!(result, Ok(Outcome::Done(_)));
    assert!(
        !accepted || matches!((answer, tamper), (Answer::Accept, Tamper::None)),
        "prove accepted {tamper:?} with {answer:?}"
    );
    // `not-proven` uses the challenge up: the one write a failure makes.
    let used_up = matches!(result, Err(RegistryError::NotProven(_)));
    settle(&result.map(Some), out);
    out.must_not_write &= !used_up;
}

fn check_invariants(
    reg: &mut TestRegistry,
    action: &Action,
    before: &Records,
    after: &Records,
    clock_before: u64,
    run: &Run,
    stored_before: Option<&Vec<u8>>,
) {
    let is_import = matches!(action, Action::Import(_));

    // 1. Network: one record per network and address (records_of asserts
    // uniqueness), and every record names its network.
    for (network, _) in after.keys() {
        assert!(["testnet", "mainnet", "local"].contains(&network.as_str()));
    }

    for (key, now) in after {
        let was = before.get(key);
        // 2. Owned here only through finish-setup, an accepted prove, or migrate with the key held.
        if !now.removed
            && now.state == "owned-here"
            && !was.is_some_and(|w| !w.removed && w.state == "owned-here")
        {
            assert!(
                run.may_own.contains(key),
                "{action:?} made {key:?} owned here"
            );
        }
        // 3. Import never produces or changes a live per-device record.
        if is_import {
            if per_device(now) {
                assert_eq!(was, Some(now), "{action:?} produced {key:?} as {now:?}");
            }
            if let Some(w) = was.filter(|w| per_device(w)) {
                assert_eq!(w, now, "{action:?} changed {key:?}");
            }
        }
        // 5. A marker is overridden only by a newer change. (Two markers with
        // one stamp, which only a broken stamper makes, merge by content.)
        if let Some(w) = was.filter(|w| w.removed) {
            if w != now && !(now.removed && (now.counter, &now.device) == (w.counter, &w.device)) {
                assert!(
                    (now.counter, &now.device) > (w.counter, &w.device),
                    "{action:?} overrode marker {w:?} with older {now:?}"
                );
            }
        }
        // 7. Every stored address is canonical.
        assert_eq!(parse_address(&key.1).unwrap().strkey, key.1);
        // 8. Stamps rise for every command but import.
        if !is_import && was != Some(now) {
            assert!(
                now.counter > clock_before,
                "{action:?} wrote {now:?} at or below clock {clock_before}"
            );
        }
    }
    for key in before.keys() {
        assert!(
            after.contains_key(key),
            "{action:?} dropped the record for {key:?}"
        );
    }

    // 4. The chooser's query returns live owned-here entries only, all of them.
    let chooser: BTreeSet<_> = reg
        .list(Some(State::OwnedHere))
        .unwrap()
        .into_iter()
        .map(|e| {
            assert!(e.state == State::OwnedHere && !e.removed);
            (net_name(e.key.network).to_owned(), e.key.address)
        })
        .collect();
    let owned: BTreeSet<_> = after
        .iter()
        .filter(|(_, s)| !s.removed && s.state == "owned-here")
        .map(|(k, _)| k.clone())
        .collect();
    assert_eq!(chooser, owned);

    // 6. No secrets: the export holds records only, without setup keys.
    let exported = String::from_utf8(reg.export().unwrap()).unwrap();
    for field in ["setupPublicKey", "challenges", "clock"] {
        assert!(
            !exported.contains(field),
            "export holds {field}: {exported}"
        );
    }

    // 9. No partial writes.
    if run.must_not_write {
        assert_eq!(
            reg.store().bytes.as_ref(),
            stored_before,
            "{action:?} failed or needed state, but wrote"
        );
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn every_command_sequence_keeps_the_invariants(actions in prop::collection::vec(action(), 1..40)) {
        let mut reg = registry("here");
        let mut challenges = Vec::new();
        for action in &actions {
            let before = records(&mut reg);
            let clock_before = clock(&reg);
            let stored_before = reg.store().bytes.clone();
            let run = run(&mut reg, &mut challenges, action);
            let after = records(&mut reg);
            check_invariants(&mut reg, action, &before, &after, clock_before, &run, stored_before.as_ref());
        }
    }

    #[test]
    fn merging_is_independent_of_order_and_repeatable(
        local in prop::collection::vec(action(), 0..20),
        a in export(),
        b in export(),
    ) {
        let mut base = registry("here");
        let mut challenges = Vec::new();
        for action in &local {
            run(&mut base, &mut challenges, action);
        }
        let start = base.store().bytes.clone();
        let (a, b) = (export_bytes(&a), export_bytes(&b));

        let merged = |first: &[u8], second: &[u8]| {
            let mut reg = registry("here");
            reg.store_mut().bytes = start.clone();
            reg.import(first).unwrap();
            reg.import(second).unwrap();
            records(&mut reg)
        };
        prop_assert_eq!(merged(&a, &b), merged(&b, &a));

        let mut reg = registry("here");
        reg.store_mut().bytes = start.clone();
        let first = reg.import(&a).unwrap();
        let once = reg.store().bytes.clone();
        prop_assert!(reg.import(&a).unwrap().is_empty(), "a repeated import changed records");
        prop_assert_eq!(&reg.store().bytes, &once);

        // Never owned here: no record the merge changed is a live per-device one.
        for entry in first {
            prop_assert!(entry.removed || !entry.state.is_per_device(), "import produced {:?}", entry);
        }
    }
}
