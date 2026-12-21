//! One-step onboarding: the factory's `create_and_enroll` deploys a new
//! account, applies its first document, opens its fee-budget entry and
//! approves the budget's allowance in one invocation, which the account's
//! passkey authorizes with one assertion, and has the fee account grant the
//! account its allowance. Under ENFORCING authorization, against Perch's
//! account and `perch-fee-budget` 0.2.0 from their wasm.
//!
//! The account's single auth entry is rooted at the factory's call (the
//! factory requires it right after the deploy), so the assertion signs that
//! call and every argument, and the calls beneath it: `apply_doc`, the
//! budget's `open` and the native token's `approve`. The constructor's
//! any-contract admin rule (Perch account interface 5) checks it, once,
//! before the document lands.
//!
//! The fee account's single entry is rooted at the same call (the factory
//! requires it at the root too), with its own `approve(fee, account, ...)`
//! beneath it. The fee account is a [`FeeAccount`], a contract account
//! standing in for the wallet's G account, whose source-account credentials
//! need no signature.

use crate::fee_budget::{BudgetClient, Config, Status};
use nido_integration_tests::world::{
    world, Account, Enrollment, FactoryClient, FeeAccount, Grant, Passkey, SetupKey, World,
};
use nido_integration_tests::PERCH_FEE_BUDGET_WASM;
use soroban_sdk::testutils::Address as _;
use soroban_sdk::token::TokenClient;
use soroban_sdk::xdr::{SorobanAuthorizationEntry, SorobanAuthorizedInvocation};
use soroban_sdk::{Address, Bytes, BytesN};

const XLM: i128 = 10_000_000;

struct Setup {
    w: World,
    budget: Address,
    token: Address,
    fee: Address,
}

/// A world whose factory has `perch-fee-budget` pinned, the native token
/// deployed, and a fee account.
fn setup() -> Setup {
    let w = world();
    let budget = w.env.register(PERCH_FEE_BUDGET_WASM, ());
    w.env.mock_all_auths();
    let token = w
        .env
        .deployer()
        .with_stellar_asset(Bytes::from_array(&w.env, &[0, 0, 0, 0]))
        .deploy();
    FactoryClient::new(&w.env, &w.factory).pin_fee_budget(&budget);
    w.env.set_auths(&[]);
    let fee = w.env.register(FeeAccount, ());
    Setup {
        w,
        budget,
        token,
        fee,
    }
}

/// One setup attempt: the setup key, the passkey, and what the call takes.
struct Attempt {
    setup: SetupKey,
    owner: Passkey,
    doc: Option<Bytes>,
    terms: Enrollment,
    grant: Grant,
}

impl Setup {
    fn factory(&self) -> FactoryClient<'_> {
        FactoryClient::new(&self.w.env, &self.w.factory)
    }

    fn attempt(&self, label: &str, doc: bool) -> Attempt {
        let owner = Passkey::labelled(&std::format!("{label}/owner"));
        let doc = doc
            .then(|| self.first_doc(&owner, &Passkey::labelled(&std::format!("{label}/device"))));
        Attempt {
            setup: SetupKey::labelled(label),
            owner,
            doc,
            terms: self.terms(&self.fee),
            grant: self.grant(),
        }
    }

    /// The wallet's grant: more than the fee account will hold, until the
    /// latest ledger an allowance may live to.
    fn grant(&self) -> Grant {
        Grant {
            amount: 1 << 62,
            expires: self.w.env.ledger().max_live_until_ledger(),
        }
    }

    fn terms(&self, fee: &Address) -> Enrollment {
        Enrollment {
            fee: fee.clone(),
            cap: 50 * XLM,
            low: 2 * XLM,
            target: 7 * XLM,
            expires: self.w.ledger() + 3_000_000,
        }
    }

    /// A first document in the hybrid shape: the admin rule stays
    /// any-contract and needs the owner's passkey and a second key together,
    /// `all[owner, device]`, as a hybrid account's `all[admin, pq]` does.
    fn first_doc(&self, owner: &Passkey, device: &Passkey) -> Bytes {
        let w = &self.w;
        let account = Account {
            address: Address::generate(&w.env),
            keys: std::vec![("owner", owner.clone()), ("device", device.clone())],
        };
        let json = w
            .doc(&account, None)
            .json(w)
            .replace(
                r#""name":"admin","scope":{"type":"self-admin"},"principals":{"type":"all","signers":["owner"]}"#,
                r#""name":"admin","scope":{"type":"any-contract"},"principals":{"type":"all","signers":["owner","device"]}"#,
            );
        assert!(json.contains(r#""signers":["owner","device"]"#));
        Bytes::from_slice(&w.env, json.as_bytes())
    }

    fn key(&self, a: &Attempt) -> BytesN<65> {
        BytesN::from_array(&self.w.env, &a.owner.pubkey())
    }

    fn address(&self, a: &Attempt) -> Address {
        self.factory().get_c_address(&a.setup.public(&self.w.env))
    }

    fn config(&self, account: &Address, terms: &Enrollment) -> Config {
        Config {
            cap: terms.cap,
            executor: terms.fee.clone(),
            expires: terms.expires,
            fee: terms.fee.clone(),
            low: terms.low,
            target: terms.target,
            token: self.token.clone(),
            treasury: account.clone(),
        }
    }

    /// The factory's `create_and_enroll` call with `doc`, `terms` and
    /// `grant`, with nothing beneath it.
    fn call(
        &self,
        a: &Attempt,
        doc: &Option<Bytes>,
        terms: &Enrollment,
        grant: &Grant,
    ) -> SorobanAuthorizedInvocation {
        let w = &self.w;
        let key = self.key(a);
        w.invocation(
            &w.factory,
            "create_and_enroll",
            std::vec![
                w.sc(a.setup.public(&w.env)),
                w.sc(key.clone()),
                w.sc(a.setup.bind_enroll(&w.env, &w.factory, &key)),
                w.sc(doc.clone()),
                w.sc(terms.clone()),
                w.sc(grant.clone()),
            ],
        )
    }

    /// The account's authorization tree for `create_and_enroll` with `doc`
    /// and `terms` (and the attempt's grant): the factory's call, and
    /// beneath it the calls that require the account (`apply_doc` when there
    /// is a document, the budget's `open`, the token's `approve`).
    fn tree(
        &self,
        a: &Attempt,
        doc: &Option<Bytes>,
        terms: &Enrollment,
    ) -> SorobanAuthorizedInvocation {
        let w = &self.w;
        let account = self.address(a);
        let mut root = self.call(a, doc, terms, &a.grant);
        let mut subs = std::vec::Vec::new();
        if let Some(doc) = doc {
            subs.push(w.invocation(
                &account,
                "apply_doc",
                std::vec![w.sc(doc.clone()), w.sc(0u32), w.sc(Some(0u64))],
            ));
        }
        subs.push(w.invocation(
            &self.budget,
            "open",
            std::vec![w.sc(self.config(&account, terms))],
        ));
        subs.push(w.invocation(
            &self.token,
            "approve",
            std::vec![
                w.sc(account.clone()),
                w.sc(self.budget.clone()),
                w.sc(terms.cap),
                w.sc(terms.expires),
            ],
        ));
        root.sub_invocations = subs.try_into().unwrap();
        root
    }

    /// `owner`'s one assertion over `tree`, through the constructor's admin
    /// rule (id 0) for every one of the account's contexts in it.
    fn signed(
        &self,
        a: &Attempt,
        by: &Passkey,
        tree: SorobanAuthorizedInvocation,
    ) -> SorobanAuthorizationEntry {
        let contexts = 1 + tree.sub_invocations.len();
        self.w
            .passkey_entry_rules(&self.address(a), &[by], &std::vec![0; contexts], tree)
    }

    /// The owner's assertion over exactly this attempt's call.
    fn assertion(&self, a: &Attempt) -> SorobanAuthorizationEntry {
        self.signed(a, &a.owner, self.tree(a, &a.doc, &a.terms))
    }

    /// The fee account's authorization tree for the attempt's call with
    /// `grant`: the factory's call, and beneath it only its own `approve`
    /// of the account for `grant`.
    fn fee_tree(&self, a: &Attempt, grant: &Grant) -> SorobanAuthorizedInvocation {
        let w = &self.w;
        let mut root = self.call(a, &a.doc, &a.terms, grant);
        root.sub_invocations = std::vec![w.invocation(
            &self.token,
            "approve",
            std::vec![
                w.sc(self.fee.clone()),
                w.sc(self.address(a)),
                w.sc(grant.amount),
                w.sc(grant.expires),
            ],
        )]
        .try_into()
        .unwrap();
        root
    }

    /// The fee account's authorization of exactly this attempt's call.
    fn fee_approval(&self, a: &Attempt) -> SorobanAuthorizationEntry {
        self.w.fee_entry(&self.fee, self.fee_tree(a, &a.grant))
    }

    /// Both authorizations the attempt's call needs.
    fn both(&self, a: &Attempt) -> [SorobanAuthorizationEntry; 2] {
        [self.assertion(a), self.fee_approval(a)]
    }

    /// `create_and_enroll` for `a` with exactly `entries` authorized.
    fn run(&self, a: &Attempt, entries: &[SorobanAuthorizationEntry]) -> Result<Address, String> {
        let w = &self.w;
        let key = self.key(a);
        let sig = a.setup.bind_enroll(&w.env, &w.factory, &key);
        w.with_auths(entries, || {
            self.factory()
                .try_create_and_enroll(
                    &a.setup.public(&w.env),
                    &key,
                    &sig,
                    &a.doc,
                    &a.terms,
                    &a.grant,
                )
                .map(|r| r.unwrap())
                .map_err(|e| std::format!("{e:?}"))
        })
    }

    /// Nothing of `a`'s setup is on chain: no account, no entry, no
    /// allowance.
    fn assert_nothing(&self, a: &Attempt) {
        let account = self.address(a);
        assert!(account.executable().is_none(), "no account");
        assert_eq!(
            BudgetClient::new(&self.w.env, &self.budget).count(&account),
            0,
            "no entry"
        );
        let token = TokenClient::new(&self.w.env, &self.token);
        assert_eq!(token.allowance(&account, &self.budget), 0, "no allowance");
        assert_eq!(token.allowance(&self.fee, &account), 0, "no grant");
    }

    /// `account` holds exactly one live entry on `terms`, allows the budget
    /// its cap until it expires, and holds the fee account's grant.
    fn assert_enrolled(&self, account: &Address, terms: &Enrollment) {
        let budget = BudgetClient::new(&self.w.env, &self.budget);
        assert_eq!(budget.count(account), 1);
        assert_eq!(
            budget.status(account, &0),
            Status {
                config: self.config(account, terms),
                closed: false,
                spent: 0
            }
        );
        let token = TokenClient::new(&self.w.env, &self.token);
        assert_eq!(token.allowance(account, &self.budget), terms.cap);
        assert_eq!(token.allowance(&self.fee, account), self.grant().amount);
    }
}

/// With a first document: one assertion deploys the account, applies the
/// document, opens the entry and approves the allowance. Four of the
/// account's contexts, one signature. The document landed (the admin rule
/// now needs both keys), and the entry and allowance are the terms signed.
#[test]
fn with_a_first_document_one_assertion_sets_up_the_whole_account() {
    let s = setup();
    let a = s.attempt("onestep-hybrid", true);
    let account = s
        .run(&a, &s.both(&a))
        .expect("one assertion sets up the account");
    assert_eq!(account, s.address(&a));

    let config = s.w.account(&Account {
        address: account.clone(),
        keys: std::vec![],
    });
    assert!(config.applied_doc_hash().is_some(), "the document landed");
    let admin = config
        .configuration()
        .rules
        .iter()
        .find(|r| !r.recovery && r.name == soroban_sdk::String::from_str(&s.w.env, "admin"))
        .expect("an admin rule");
    assert_eq!(admin.signers.len(), 2, "the admin rule needs both keys now");
    s.assert_enrolled(&account, &a.terms);
}

/// Without a document (a passkey-only account): three contexts, one
/// assertion; the account keeps the constructor's admin rule alone.
#[test]
fn without_a_document_one_assertion_creates_and_enrolls_the_account() {
    let s = setup();
    let a = s.attempt("onestep-passkey", false);
    let account = s
        .run(&a, &s.both(&a))
        .expect("one assertion creates and enrolls");
    let reads = s.w.account(&Account {
        address: account.clone(),
        keys: std::vec![],
    });
    assert_eq!(reads.applied_doc_hash(), None);
    assert_eq!(reads.configuration().rules.len(), 1);
    s.assert_enrolled(&account, &a.terms);
}

/// All or nothing: a call whose last step fails, the fee account's grant
/// (here it expires before the current ledger, which the token refuses),
/// after the document applied, the entry opened and the allowance was
/// approved, leaves no account, no document, no entry, no allowance and no
/// grant. The same setup key then sets the account up.
#[test]
fn a_failure_at_the_last_step_leaves_nothing() {
    let s = setup();
    let mut a = s.attempt("onestep-rollback", true);
    a.grant.expires = s.w.ledger() - 1;
    assert!(s.run(&a, &s.both(&a)).is_err());
    s.assert_nothing(&a);

    a.grant = s.grant();
    let account = s
        .run(&a, &s.both(&a))
        .expect("the retry sets the account up");
    s.assert_enrolled(&account, &a.terms);
}

/// The fee account must authorize the call: without its authorization
/// nothing is created, and its authorization binds the grant, so one for
/// another amount or expiry is refused, as is an account assertion over
/// another grant. The grant goes only to the account the call creates.
#[test]
fn the_fee_account_authorizes_its_grant() {
    let s = setup();
    let a = s.attempt("onestep-grant", false);
    assert!(
        s.run(&a, &[s.assertion(&a)]).is_err(),
        "without the fee account"
    );

    let mut more = a.grant.clone();
    more.amount += 1;
    let mut shorter = a.grant.clone();
    shorter.expires -= 1;
    for other in [more, shorter] {
        let fee = s.w.fee_entry(&s.fee, s.fee_tree(&a, &other));
        assert!(
            s.run(&a, &[s.assertion(&a), fee]).is_err(),
            "a fee-account authorization of another grant"
        );
        let mut tree = s.tree(&a, &a.doc, &a.terms);
        tree.function = s.call(&a, &a.doc, &a.terms, &other).function;
        let entry = s.signed(&a, &a.owner, tree);
        assert!(
            s.run(&a, &[entry, s.fee_approval(&a)]).is_err(),
            "an account assertion over another grant"
        );
    }
    s.assert_nothing(&a);

    let account = s.run(&a, &s.both(&a)).expect("both authorizations");
    assert_eq!(account, s.address(&a));
    s.assert_enrolled(&account, &a.terms);
    assert_eq!(s.factory().create_and_enroll_version(), 2);
}

/// The assertion signs every argument: one made for another fee account,
/// other terms or another document is refused, and so is one by any passkey
/// but the one the call installs. Nothing is created.
#[test]
fn the_assertion_binds_every_argument_and_the_passkey() {
    let s = setup();
    let a = s.attempt("onestep-bound", true);

    let other_fee = s.terms(&Address::generate(&s.w.env));
    let mut bigger = a.terms.clone();
    bigger.cap = 5_000 * XLM;
    let other_doc = Some(s.first_doc(&a.owner, &Passkey::labelled("onestep-bound/other")));
    for (doc, terms) in [
        (a.doc.clone(), other_fee),
        (a.doc.clone(), bigger),
        (other_doc, a.terms.clone()),
    ] {
        let entry = s.signed(&a, &a.owner, s.tree(&a, &doc, &terms));
        assert!(
            s.run(&a, &[entry, s.fee_approval(&a)]).is_err(),
            "an assertion over other arguments"
        );
    }
    let stranger = Passkey::labelled("onestep-bound/stranger");
    let entry = s.signed(&a, &stranger, s.tree(&a, &a.doc, &a.terms));
    assert!(
        s.run(&a, &[entry, s.fee_approval(&a)]).is_err(),
        "another passkey's assertion"
    );
    assert!(s.run(&a, &[]).is_err(), "no assertion");
    s.assert_nothing(&a);
}

/// The assertion covers the whole setup or none of it: a tree that leaves
/// out the document, the entry or the allowance is refused, so a signature
/// over a smaller setup can't be used for this one.
#[test]
fn an_assertion_over_part_of_the_setup_is_refused() {
    let s = setup();
    let a = s.attempt("onestep-partial", true);
    let full = s.tree(&a, &a.doc, &a.terms);
    for drop in 0..full.sub_invocations.len() {
        let mut partial = full.clone();
        let mut subs: std::vec::Vec<_> = partial.sub_invocations.to_vec();
        subs.remove(drop);
        partial.sub_invocations = subs.try_into().unwrap();
        let entry = s.signed(&a, &a.owner, partial);
        assert!(
            s.run(&a, &[entry, s.fee_approval(&a)]).is_err(),
            "a tree without sub-call {drop}"
        );
    }
    s.assert_nothing(&a);
}

/// With a manager set, the account's assertion is not enough: the manager
/// must authorize the call too, as for `create_account`. The manager here
/// is a Nido account approving with its own passkey.
#[test]
fn with_a_manager_its_authorization_is_needed_too() {
    let s = setup();
    let manager = s.w.mint(
        "onestep-manager",
        Passkey::labelled("onestep-manager/owner"),
        std::vec![],
    );
    s.w.env.mock_all_auths();
    s.factory().set_manager(&Some(manager.address.clone()));
    s.w.env.set_auths(&[]);

    let a = s.attempt("onestep-managed", false);
    assert!(s.run(&a, &s.both(&a)).is_err(), "without the manager");
    s.assert_nothing(&a);

    let mut call = s.tree(&a, &a.doc, &a.terms);
    call.sub_invocations = std::vec::Vec::new().try_into().unwrap();
    let approval =
        s.w.passkey_entry(&manager.address, &[manager.key("owner")], 0, call);
    let account = s
        .run(&a, &[s.assertion(&a), s.fee_approval(&a), approval])
        .expect("the manager's approval and the account's assertion");
    s.assert_enrolled(&account, &a.terms);
}

/// `create_account` still creates an account from its own setup signature,
/// unenrolled, and a `create_and_enroll` signature does not work there.
#[test]
fn create_account_is_unchanged() {
    let s = setup();
    let a = s.attempt("onestep-plain", false);
    let key = s.key(&a);
    let pk = a.setup.public(&s.w.env);
    let enroll_sig = a.setup.bind_enroll(&s.w.env, &s.w.factory, &key);
    assert!(s
        .factory()
        .try_create_account(&pk, &key, &enroll_sig)
        .is_err());
    let account =
        s.factory()
            .create_account(&pk, &key, &a.setup.bind(&s.w.env, &s.w.factory, &key));
    assert_eq!(account, s.address(&a));
    assert_eq!(BudgetClient::new(&s.w.env, &s.budget).count(&account), 0);
}

/// The combined call, with and without a first document, against the
/// per-transaction network limits `costs.rs` gates recovery at (75% of each).
/// The real hybrid document is larger (an ML-DSA rule) and measured on
/// testnet; this pins the shape. `-- --nocapture` prints one row each.
#[test]
fn the_combined_call_fits_the_network_limits() {
    const TX_MAX_INSTRUCTIONS: i64 = 400_000_000;
    const TX_MEMORY_LIMIT: i64 = 41_943_040;
    const TX_MAX_WRITE_BYTES: u32 = 132_096;
    const TX_MAX_WRITE_ENTRIES: u32 = 200;
    let s = setup();
    for (label, doc) in [("costs/doc", true), ("costs/bare", false)] {
        let a = s.attempt(label, doc);
        s.run(&a, &s.both(&a)).unwrap();
        let r = s.w.env.cost_estimate().resources();
        std::println!(
            "{{\"case\":\"{label}\",\"instructions\":{},\"mem_bytes\":{},\"read_entries\":{},\"write_entries\":{},\"write_bytes\":{}}}",
            r.instructions,
            r.mem_bytes,
            r.memory_read_entries + r.disk_read_entries,
            r.write_entries,
            r.write_bytes,
        );
        assert!(
            r.instructions * 4 <= TX_MAX_INSTRUCTIONS * 3,
            "{label}: instructions"
        );
        assert!(r.mem_bytes * 4 <= TX_MEMORY_LIMIT * 3, "{label}: memory");
        assert!(
            r.write_bytes * 4 <= TX_MAX_WRITE_BYTES * 3,
            "{label}: write bytes"
        );
        assert!(
            r.write_entries * 4 <= TX_MAX_WRITE_ENTRIES * 3,
            "{label}: write entries"
        );
    }
}
