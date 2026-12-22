//! The registry-name policy on the real `do_check_auth` path: a Perch account
//! standing in for the `nido` subregistry's manager, with one rule scoped to
//! the subregistry, no signers, and the policy pointed at the real Nido name
//! registry. Every authorization below carries zero signatures.

use nido_integration_tests::{
    deploy_smart_account, install_rule_direct, REGISTRY_NAME_POLICY_WASM,
};
use nido_registry_name_policy::{RegistryNameError, RegistryNameParams};
use soroban_sdk::auth::{Context, ContractContext};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{vec, Address, Bytes, Env, IntoVal, Map, String, Symbol, Val};
use stellar_accounts::smart_account::{do_check_auth, AuthPayload, ContextRuleType};

const NAME_REGISTRY_WASM: &[u8] =
    include_bytes!("../../../../target/wasm32v1-none/contract/nido_name_registry.wasm");

#[allow(dead_code)]
#[soroban_sdk::contractclient(name = "NameRegistryClient")]
trait NameRegistryInterface {
    fn register(env: Env, owner: Address, name: String);
}

struct World {
    env: Env,
    manager: Address,
    subregistry: Address,
    alice: Address,
    rule_id: u32,
}

fn setup() -> World {
    let env = Env::default();
    env.mock_all_auths();
    let (_client, manager, _verifier, _passkey) = deploy_smart_account(&env);
    let subregistry = Address::generate(&env);

    let names = env.register(NAME_REGISTRY_WASM, (Address::generate(&env),));
    let (_c, alice, _v, _p) = deploy_smart_account(&env);
    NameRegistryClient::new(&env, &names).register(&alice, &String::from_str(&env, "alice"));

    let policy = env.register(REGISTRY_NAME_POLICY_WASM, ());
    let mut policies: Map<Address, Val> = Map::new(&env);
    policies.set(
        policy,
        RegistryNameParams {
            name_registry: names,
        }
        .into_val(&env),
    );
    // Test-only backdoor: on a network this rule comes from the manager's own setup.
    let rule = install_rule_direct(
        &env,
        &manager,
        &ContextRuleType::CallContract(subregistry.clone()),
        "nido-names",
        None,
        &vec![&env],
        &policies,
    );
    World {
        env,
        manager,
        subregistry,
        alice,
        rule_id: rule.id,
    }
}

fn register_account(
    w: &World,
    contract: &Address,
    name: &str,
    address: &Address,
    owner: &Address,
) -> Context {
    let env = &w.env;
    Context::Contract(ContractContext {
        contract: contract.clone(),
        fn_name: Symbol::new(env, "register_account"),
        args: vec![
            env,
            String::from_str(env, name).into_val(env),
            address.into_val(env),
            owner.into_val(env),
        ],
    })
}

/// `do_check_auth` on the manager with an empty `AuthPayload` selecting the rule.
fn check(w: &World, ctx: Context) -> std::thread::Result<()> {
    let env = &w.env;
    let hash = env.crypto().sha256(&Bytes::from_array(env, &[0x4E_u8; 32]));
    let auth = AuthPayload {
        signers: Map::new(env),
        context_rule_ids: vec![env, w.rule_id],
    };
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.as_contract(&w.manager, || {
            do_check_auth(env, &hash, &auth, &vec![env, ctx]).unwrap();
        });
    }))
}

fn message(result: std::thread::Result<()>, what: &str) -> std::string::String {
    let payload = result.expect_err(what);
    payload
        .downcast_ref::<std::string::String>()
        .cloned()
        .or_else(|| payload.downcast_ref::<&str>().map(|s| (*s).to_string()))
        .unwrap_or_default()
}

fn assert_policy_error(result: std::thread::Result<()>, err: RegistryNameError, what: &str) {
    let msg = message(result, what);
    let needle = std::format!("Error(Contract, #{})", err as u32);
    assert!(
        msg.contains(&needle),
        "expected {err:?} for [{what}], got: {msg}"
    );
}

#[test]
fn the_holder_registers_their_nido_name_with_no_manager_signature() {
    let w = setup();
    let ctx = register_account(&w, &w.subregistry, "alice", &w.alice, &w.alice);
    check(&w, ctx).expect("alice's own registration is approved");
}

#[test]
fn nobody_else_can_take_the_name() {
    let w = setup();
    let mallory = Address::generate(&w.env);
    let ctx = register_account(&w, &w.subregistry, "alice", &mallory, &mallory);
    assert_policy_error(
        check(&w, ctx),
        RegistryNameError::NameNotHeld,
        "mallory as alice",
    );
}

#[test]
fn the_holder_cannot_hand_the_name_to_another_owner() {
    let w = setup();
    let mallory = Address::generate(&w.env);
    let ctx = register_account(&w, &w.subregistry, "alice", &w.alice, &mallory);
    assert_policy_error(
        check(&w, ctx),
        RegistryNameError::OwnerNotAddress,
        "owner mallory",
    );
}

#[test]
fn the_rule_approves_nothing_outside_the_subregistry() {
    let w = setup();
    let elsewhere = Address::generate(&w.env);
    let ctx = register_account(&w, &elsewhere, "alice", &w.alice, &w.alice);
    let msg = message(check(&w, ctx), "another registry");
    assert!(
        msg.contains("Error(Contract"),
        "expected a contract error, got: {msg}"
    );
    for code in 1..=7 {
        assert!(
            !msg.contains(&std::format!("#{code})")),
            "should fail at the rule scope, got: {msg}"
        );
    }
}
