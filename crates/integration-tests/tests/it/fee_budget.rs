//! Perch's shared fee-budget contract (stellar-registry/perch#225, merged in
//! perch#227), as the deployed testnet wasm, against a factory-minted Nido account under
//! ENFORCING authorization: the account opens an entry and approves the
//! allowance through `execute` with its passkey, the fee account refills
//! itself with its own authorization alone, and every refusal the wallet
//! relies on holds.
//!
//! The fee account here is a contract-type address standing in for the
//! wallet's G account: the contract treats `fee` and `executor` as plain
//! addresses, and the native asset contract and a G source account are
//! exercised on testnet.

use nido_integration_tests::world::{world, Account, Passkey, World};
use nido_integration_tests::{
    PERCH_FEE_BUDGET_SHA256, PERCH_FEE_BUDGET_TESTNET, PERCH_FEE_BUDGET_WASM,
};
use sha2::{Digest, Sha256};
use soroban_sdk::testutils::{Address as _, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{
    contractclient, contracterror, contracttype, vec, Address, Env, IntoVal, Symbol, TryFromVal,
    Val, Vec,
};

/// The entry config, as the deployed contract's spec declares it.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub cap: i128,
    pub executor: Address,
    pub expires: u32,
    pub fee: Address,
    pub low: i128,
    pub target: i128,
    pub token: Address,
    pub treasury: Address,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub config: Config,
    pub closed: bool,
    pub spent: i128,
}

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum BudgetError {
    InvalidConfig = 1,
    Closed = 2,
    NoRefill = 3,
    InvalidBalance = 4,
    NotFound = 5,
    InvalidAmount = 6,
}

#[allow(dead_code)]
#[contractclient(name = "BudgetClient")]
pub trait Budget {
    fn open(e: Env, config: Config) -> Result<u32, BudgetError>;
    fn count(e: Env, treasury: Address) -> u32;
    fn close(e: Env, treasury: Address, index: u32) -> Result<(), BudgetError>;
    fn refill(e: Env, treasury: Address, index: u32) -> Result<i128, BudgetError>;
    fn status(e: Env, treasury: Address, index: u32) -> Result<Status, BudgetError>;
}

const XLM: i128 = 10_000_000;

/// `n` XLM as a token amount.
fn xlm(n: i128) -> i128 {
    n * XLM
}

struct Setup {
    w: World,
    alice: Account,
    budgets: Address,
    token: Address,
    fee: Address,
}

impl Setup {
    fn budget(&self) -> BudgetClient<'_> {
        BudgetClient::new(&self.w.env, &self.budgets)
    }

    fn balance(&self, a: &Address) -> i128 {
        TokenClient::new(&self.w.env, &self.token).balance(a)
    }

    fn config(&self, expires: u32) -> Config {
        Config {
            cap: 50 * XLM,
            executor: self.fee.clone(),
            expires,
            fee: self.fee.clone(),
            low: 2 * XLM,
            target: 5 * XLM,
            token: self.token.clone(),
            treasury: self.alice.address.clone(),
        }
    }

    /// `fn_name(args)` on `target`, called through the account's `execute`
    /// and signed by its admin passkey.
    fn execute(&self, target: &Address, fn_name: &str, args: &Vec<Val>) -> Result<Val, String> {
        let w = &self.w;
        let root = w.invocation(
            &self.alice.address,
            "execute",
            std::vec![
                w.sc(target.clone()),
                w.sc(Symbol::new(&w.env, fn_name)),
                w.sc(args.clone()),
            ],
        );
        let entry = w.signed(&self.alice, "owner", "admin", root);
        w.with_auths(&[entry], || {
            w.account(&self.alice)
                .try_execute(target, &Symbol::new(&w.env, fn_name), args)
                .map(|r| r.unwrap())
                .map_err(|e| format!("{e:?}"))
        })
    }

    fn open(&self, config: &Config) -> Result<u32, String> {
        let args = vec![&self.w.env, config.into_val(&self.w.env)];
        self.execute(&self.budgets, "open", &args)
            .map(|v| u32::try_from_val(&self.w.env, &v).expect("a u32"))
    }

    fn approve(&self, amount: i128, expiration: u32) -> Result<Val, String> {
        let e = &self.w.env;
        let args = vec![
            e,
            self.alice.address.into_val(e),
            self.budgets.into_val(e),
            amount.into_val(e),
            expiration.into_val(e),
        ];
        self.execute(&self.token, "approve", &args)
    }

    fn close(&self, index: u32) -> Result<Val, String> {
        let e = &self.w.env;
        let args = vec![e, self.alice.address.into_val(e), index.into_val(e)];
        self.execute(&self.budgets, "close", &args)
    }

    /// `refill(C, index)` with exactly `who`'s authorization of that call,
    /// and nothing else: the amount moved, or the contract error (`None` for a
    /// failure that is not one, such as missing authorization).
    fn refill_as(&self, who: &Address, index: u32) -> Result<i128, Option<BudgetError>> {
        let e = &self.w.env;
        let args: Vec<Val> = vec![e, self.alice.address.into_val(e), index.into_val(e)];
        e.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &self.budgets,
                fn_name: "refill",
                args,
                sub_invokes: &[],
            },
        }]);
        let out = self.budget().try_refill(&self.alice.address, &index);
        e.set_auths(&[]);
        match out {
            Ok(Ok(amount)) => Ok(amount),
            Err(Ok(err)) => Err(Some(err)),
            _ => Err(None),
        }
    }

    /// Move `amount` out of the fee account, as fees would.
    fn spend_fees(&self, amount: i128) {
        let e = &self.w.env;
        let sink = Address::generate(e);
        e.mock_all_auths();
        TokenClient::new(e, &self.token).transfer(&self.fee, &sink, &amount);
        e.set_auths(&[]);
    }
}

/// A factory-minted account holding 100 XLM of a Stellar asset, the budget
/// contract from its deployed wasm, and a fee account holding 1 XLM.
fn setup() -> Setup {
    let w = world();
    let alice = w.mint(
        "fee-alice",
        Passkey::labelled("fee-alice/owner"),
        std::vec![],
    );
    let budgets = w.env.register(PERCH_FEE_BUDGET_WASM, ());
    let token = w
        .env
        .register_stellar_asset_contract_v2(Address::generate(&w.env))
        .address();
    let fee = Address::generate(&w.env);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &token).mint(&alice.address, &(xlm(100)));
    StellarAssetClient::new(&w.env, &token).mint(&fee, &xlm(1));
    w.env.set_auths(&[]);
    Setup {
        w,
        alice,
        budgets,
        token,
        fee,
    }
}

fn enrolled() -> (Setup, u32) {
    let s = setup();
    let expires = s.w.ledger() + 1_000;
    let index = s
        .open(&s.config(expires))
        .expect("the account opens its entry");
    s.approve(xlm(50), expires)
        .expect("the account approves the allowance");
    (s, index)
}

#[test]
fn the_committed_wasm_is_the_pinned_testnet_build() {
    let hash = hex::encode(Sha256::digest(PERCH_FEE_BUDGET_WASM));
    assert_eq!(hash, PERCH_FEE_BUDGET_SHA256);
    let instance = Address::from_str(&Env::default(), PERCH_FEE_BUDGET_TESTNET);
    assert!(matches!(
        instance.to_payload(),
        Some(soroban_sdk::address_payload::AddressPayload::ContractIdHash(_))
    ));
}

#[test]
fn the_account_opens_and_approves_through_execute() {
    let s = setup();
    let expires = s.w.ledger() + 1_000;
    let config = s.config(expires);
    assert_eq!(s.open(&config), Ok(0));
    assert_eq!(s.budget().count(&s.alice.address), 1);
    assert_eq!(
        s.budget().status(&s.alice.address, &0),
        Status {
            config: config.clone(),
            closed: false,
            spent: 0
        }
    );
    // A second entry takes the next index.
    assert_eq!(s.open(&config), Ok(1));
    assert_eq!(s.budget().count(&s.alice.address), 2);

    s.approve(xlm(50), expires).expect("approve");
    assert_eq!(
        TokenClient::new(&s.w.env, &s.token).allowance(&s.alice.address, &s.budgets),
        xlm(50)
    );
}

#[test]
fn the_fee_account_refills_itself_to_target_and_spent_grows() {
    let (s, index) = enrolled();
    let before = s.balance(&s.alice.address);

    // F holds 1 XLM, below low: the refill tops it up to target.
    assert_eq!(s.refill_as(&s.fee, index), Ok(4 * XLM));
    assert_eq!(s.balance(&s.fee), xlm(5));
    assert_eq!(s.balance(&s.alice.address), before - xlm(4));
    assert_eq!(s.budget().status(&s.alice.address, &index).spent, 4 * XLM);

    // At or above low there is nothing to refill.
    assert_eq!(s.refill_as(&s.fee, index), Err(Some(BudgetError::NoRefill)));

    // Fees spend it below low again: the next refill tops up and spent grows.
    s.spend_fees(xlm(4));
    assert_eq!(s.refill_as(&s.fee, index), Ok(4 * XLM));
    assert_eq!(s.budget().status(&s.alice.address, &index).spent, 8 * XLM);
}

#[test]
fn only_the_executor_can_refill() {
    let (s, index) = enrolled();
    let stranger = Address::generate(&s.w.env);
    assert!(s.refill_as(&stranger, index).is_err());
    // Nor does the treasury's own say-so stand in for the executor's.
    assert!(s.refill_as(&s.alice.address, index).is_err());
    assert_eq!(s.balance(&s.fee), xlm(1));
    assert_eq!(s.budget().status(&s.alice.address, &index).spent, 0);
}

#[test]
fn a_refill_is_refused_once_the_cap_is_spent() {
    let (s, index) = enrolled();
    // F's starting 1 XLM is spent first, so each round moves 5 XLM (F drained
    // to zero, topped up to 5): ten rounds reach the 50 XLM cap.
    s.spend_fees(xlm(1));
    for _ in 0..10 {
        assert_eq!(s.refill_as(&s.fee, index), Ok(5 * XLM));
        s.spend_fees(xlm(5));
    }
    assert_eq!(s.budget().status(&s.alice.address, &index).spent, 50 * XLM);
    assert_eq!(s.refill_as(&s.fee, index), Err(Some(BudgetError::NoRefill)));
}

#[test]
fn a_refill_is_refused_after_expiry() {
    let (s, index) = enrolled();
    let expires = s.budget().status(&s.alice.address, &index).config.expires;
    s.w.advance(expires - s.w.ledger() + 1);
    assert_eq!(s.refill_as(&s.fee, index), Err(Some(BudgetError::NoRefill)));
}

#[test]
fn a_closed_entry_never_refills_again() {
    let (s, index) = enrolled();
    s.close(index).expect("the account closes its entry");
    assert!(s.budget().status(&s.alice.address, &index).closed);
    assert_eq!(s.refill_as(&s.fee, index), Err(Some(BudgetError::Closed)));
    // Closing is for good: a second close leaves it closed, and F stays
    // refused even when it is below low.
    s.close(index).expect("a second close is accepted");
    assert!(s.budget().status(&s.alice.address, &index).closed);
    s.spend_fees(xlm(1));
    assert_eq!(s.refill_as(&s.fee, index), Err(Some(BudgetError::Closed)));
}

#[test]
fn a_second_party_cannot_open_or_close_an_entry_for_the_account() {
    let (s, index) = enrolled();
    let e = &s.w.env;
    let mallory = Address::generate(e);
    let mut config = s.config(s.w.ledger() + 1_000);
    config.fee = mallory.clone();
    config.executor = mallory.clone();

    // Mallory authorizes her own call; the account's authorization is absent.
    e.mock_auths(&[MockAuth {
        address: &mallory,
        invoke: &MockAuthInvoke {
            contract: &s.budgets,
            fn_name: "open",
            args: vec![e, config.into_val(e)],
            sub_invokes: &[],
        },
    }]);
    assert!(s.budget().try_open(&config).is_err());
    e.set_auths(&[]);
    assert_eq!(s.budget().count(&s.alice.address), 1);

    e.mock_auths(&[MockAuth {
        address: &mallory,
        invoke: &MockAuthInvoke {
            contract: &s.budgets,
            fn_name: "close",
            args: vec![e, s.alice.address.into_val(e), index.into_val(e)],
            sub_invokes: &[],
        },
    }]);
    assert!(s.budget().try_close(&s.alice.address, &index).is_err());
    e.set_auths(&[]);
    assert!(!s.budget().status(&s.alice.address, &index).closed);
}

#[test]
fn open_refuses_a_config_the_wallet_must_not_build() {
    let s = setup();
    let ok = s.config(s.w.ledger() + 1_000);
    let mut low_zero = ok.clone();
    low_zero.low = 0;
    let mut low_over_target = ok.clone();
    low_over_target.low = 6 * XLM;
    let mut no_cap = ok.clone();
    no_cap.cap = 0;
    let mut past = ok.clone();
    past.expires = s.w.ledger();
    let mut fee_is_treasury = ok.clone();
    fee_is_treasury.fee = s.alice.address.clone();
    // Amounts are i128 on the wire; the contract refuses any that is not
    // positive.
    let mut cap_negative = ok.clone();
    cap_negative.cap = -XLM;
    let mut low_negative = ok.clone();
    low_negative.low = -XLM;
    // An allowance cannot outlive the network's maximum entry lifetime, so
    // neither can the entry.
    let mut beyond_max_ttl = ok.clone();
    beyond_max_ttl.expires = s.w.env.ledger().max_live_until_ledger() + 1;
    for bad in [
        low_zero,
        low_over_target,
        no_cap,
        past,
        fee_is_treasury,
        cap_negative,
        low_negative,
        beyond_max_ttl,
    ] {
        assert!(s.open(&bad).is_err(), "{bad:?} was accepted");
    }
    assert_eq!(s.budget().count(&s.alice.address), 0);
}

#[test]
fn a_missing_entry_is_not_found() {
    let s = setup();
    assert_eq!(
        s.budget().try_status(&s.alice.address, &0),
        Err(Ok(BudgetError::NotFound))
    );
    assert_eq!(s.refill_as(&s.fee, 0), Err(Some(BudgetError::NotFound)));
}
