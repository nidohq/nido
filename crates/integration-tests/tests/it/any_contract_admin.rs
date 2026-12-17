//! A new Nido account's admin rule is Perch's any-contract admin rule
//! (Perch account interface 5, stellar-registry/perch#235): the constructor
//! installs rule 0, `admin`, with context type `Default`, and the wallet's
//! first document keeps an any-contract `admin`, which `apply_doc` reconciles
//! onto that same rule 0.
//!
//! PENDING-PERCH-PIN: `vendor/perch` still pins the Perch release whose
//! constructor installs a self-admin rule 0, so these tests are ignored until
//! `scripts/repin-perch.sh` moves the pin to the `deploy(testnet)` merge that
//! ships interface 5. Un-ignore them in that repin.
//!
//! The account's own checks are the oracle: `apply_doc` refuses a document
//! with no admin rule (`AdminLockout`: rule-eval's `is_admin_rule` on the
//! document and `manages_account` on its lowered rules), and `__check_auth`
//! decides with rule-eval over the stored rule, so an `apply_doc` the owner
//! signs under rule 0 lands only if that rule manages the account.

use nido_integration_tests::world::{err, strkey, world, Account, Passkey, World};
use perch_account::PerchAccountError;
use perch_smart_account::ContextRuleType;
use soroban_sdk::Bytes;

fn minted(w: &World) -> Account {
    w.mint("alice", Passkey::new(1), std::vec![])
}

/// Nido's first document for a new account (`adminBaseline` with the
/// any-contract shape, plus the world's `app` rule): `w.doc`'s JSON with the
/// admin rule's scope moved to `any-contract`.
fn any_contract_doc(w: &World, alice: &Account) -> Bytes {
    let json = w.doc(alice, None).json(w).replace(
        r#""scope":{"type":"self-admin"}"#,
        r#""scope":{"type":"any-contract"}"#,
    );
    assert!(json.contains(r#""name":"admin","scope":{"type":"any-contract"}"#));
    Bytes::from_slice(&w.env, json.as_bytes())
}

/// Rule 0 as the constructor installed it: `admin`, OZ `Default`, the
/// owner's passkey alone, no expiry.
fn assert_rule_0_is_the_any_contract_admin(w: &World, alice: &Account) {
    let config = w.account(alice).configuration();
    let admin = config
        .rules
        .iter()
        .find(|r| !r.recovery && r.name == soroban_sdk::String::from_str(&w.env, "admin"))
        .expect("an admin rule");
    assert_eq!(admin.id, 0, "the admin rule is still rule 0");
    assert_eq!(admin.context_type, ContextRuleType::Default);
    assert_eq!(admin.valid_until, None);
    assert_eq!(
        admin.signers,
        soroban_sdk::vec![
            &w.env,
            nido_integration_tests::same_xdr::<_, perch_smart_account::Signer>(
                &w.env,
                &alice.key("owner").signer(&w.env, &w.verifier)
            )
        ]
    );
}

#[test]
#[ignore = "PENDING-PERCH-PIN: needs the any-contract account from the next testnet Perch deployment"]
fn the_constructor_installs_the_any_contract_admin_rule() {
    let w = world();
    let alice = minted(&w);
    assert_eq!(w.account(&alice).configuration().rules.len(), 1);
    assert_rule_0_is_the_any_contract_admin(&w, &alice);
}

/// The first document keeps `admin` any-contract: the account accepts it as
/// its admin rule (no `AdminLockout`), keeps it at id 0, and its signer still
/// manages the account through it (a second document applies under rule 0).
#[test]
#[ignore = "PENDING-PERCH-PIN: needs the any-contract account from the next testnet Perch deployment"]
fn the_first_document_keeps_rule_0_any_contract() {
    let w = world();
    let alice = minted(&w);
    let doc = any_contract_doc(&w, &alice);

    w.apply_bytes_as(&alice, "owner", &doc, 0)
        .expect("the owner applies the any-contract admin document under rule 0");
    assert_rule_0_is_the_any_contract_admin(&w, &alice);
    assert_ne!(w.rule_id(&alice.address, "app"), u32::MAX);

    // Still the account's admin rule: the same document again, under rule 0.
    w.apply_bytes_as(&alice, "owner", &doc, 0)
        .expect("rule 0 still manages the account");
    assert_rule_0_is_the_any_contract_admin(&w, &alice);
}

/// An any-contract rule is only ever the admin rule: the account refuses a
/// document whose any-contract rule asks for anything else, and one with no
/// admin rule at all, and keeps rule 0.
#[test]
#[ignore = "PENDING-PERCH-PIN: needs the any-contract account from the next testnet Perch deployment"]
fn an_any_contract_rule_that_is_not_the_admin_rule_is_refused() {
    let w = world();
    let alice = minted(&w);
    let json = String::from_utf8(any_contract_doc(&w, &alice).to_alloc_vec()).unwrap();

    let limited = json.replace(
        r#""scope":{"type":"any-contract"},"principals""#,
        r#""scope":{"type":"any-contract"},"functions":["transfer"],"principals""#,
    );
    assert_ne!(limited, json);
    let r = w.apply_bytes_as(
        &alice,
        "owner",
        &Bytes::from_slice(&w.env, limited.as_bytes()),
        0,
    );
    assert!(r.is_err(), "an any-contract rule with functions is refused");

    let no_admin = json.replace(
        r#""scope":{"type":"any-contract"}"#,
        &std::format!(
            r#""scope":{{"type":"contract","address":"{}"}}"#,
            strkey(&w.target)
        ),
    );
    let r = w.apply_bytes_as(
        &alice,
        "owner",
        &Bytes::from_slice(&w.env, no_admin.as_bytes()),
        0,
    );
    assert_eq!(err(r), PerchAccountError::AdminLockout);

    assert_eq!(w.account(&alice).applied_doc_hash(), None);
    assert_rule_0_is_the_any_contract_admin(&w, &alice);
}
