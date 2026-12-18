//! # Registry name policy (permissionless)
//!
//! Lets the manager account of Stellar Registry's `nido` subregistry approve
//! `register_account(name, address, owner)` without a signature, but only
//! when Nido's name registry already gives `name` to `address`, and `address`
//! is also the owner. So `nido/alice` can only ever name the wallet that holds
//! Nido's `alice`, and nobody at Aha has to approve it.
//!
//! The rule carries no signers and this one policy, scoped to
//! `CallContract(<nido subregistry>)`. The registry still asks the named
//! address for its own consent, so the wallet signs the same transaction.
//!
//! `enforce` stores nothing, so like the preauth-sweep policy it doesn't call
//! `smart_account.require_auth()`: that would ask for the signature this rule
//! exists to avoid.

use soroban_sdk::auth::{Context, ContractContext};
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, Address,
    Env, String, Symbol, TryFromVal, Vec,
};
use stellar_accounts::policies::Policy;
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

/// Install parameters: the Nido name registry that decides who holds a name.
#[contracttype]
#[derive(Clone)]
pub struct RegistryNameParams {
    pub name_registry: Address,
}

#[contracttype]
pub enum RegistryNameStorageKey {
    /// `(smart_account, context_rule_id) -> name registry`
    AccountContext(Address, u32),
}

#[contracterror]
#[repr(u32)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum RegistryNameError {
    NotInstalled = 1,
    AlreadyInstalled = 2,
    /// The rule isn't `CallContract(_)`.
    OnlyCallContract = 3,
    /// The call isn't `register_account`.
    NotRegisterAccount = 4,
    /// A `register_account` argument is missing or the wrong type.
    MalformedArgs = 5,
    /// `owner` isn't the named address.
    OwnerNotAddress = 6,
    /// Nido's name registry doesn't give this name to this address.
    NameNotHeld = 7,
}

/// The one read this policy makes of Nido's name registry.
#[contractclient(name = "NameRegistryClient")]
pub trait NameRegistry {
    fn resolve(e: Env, name: String) -> Option<Address>;
}

#[contract]
pub struct RegistryNamePolicy;

#[contractimpl]
impl RegistryNamePolicy {
    #[must_use]
    #[allow(clippy::needless_pass_by_value)]
    pub fn get_name_registry(
        e: &Env,
        context_rule_id: u32,
        smart_account: Address,
    ) -> Option<Address> {
        e.storage()
            .persistent()
            .get(&RegistryNameStorageKey::AccountContext(
                smart_account,
                context_rule_id,
            ))
    }
}

#[contractimpl]
impl Policy for RegistryNamePolicy {
    type AccountParams = RegistryNameParams;

    #[allow(clippy::needless_pass_by_value)]
    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        let _ = authenticated_signers;
        let name_registry: Address = e
            .storage()
            .persistent()
            .get(&RegistryNameStorageKey::AccountContext(
                smart_account,
                context_rule.id,
            ))
            .unwrap_or_else(|| panic_with_error!(e, RegistryNameError::NotInstalled));

        let Context::Contract(ContractContext { fn_name, args, .. }) = context else {
            panic_with_error!(e, RegistryNameError::NotRegisterAccount)
        };
        if fn_name != Symbol::new(e, "register_account") {
            panic_with_error!(e, RegistryNameError::NotRegisterAccount);
        }
        // register_account(account_name, account_address, owner)
        let name = args
            .get(0)
            .and_then(|v| String::try_from_val(e, &v).ok())
            .unwrap_or_else(|| panic_with_error!(e, RegistryNameError::MalformedArgs));
        let address = args
            .get(1)
            .and_then(|v| Address::try_from_val(e, &v).ok())
            .unwrap_or_else(|| panic_with_error!(e, RegistryNameError::MalformedArgs));
        let owner = args
            .get(2)
            .and_then(|v| Address::try_from_val(e, &v).ok())
            .unwrap_or_else(|| panic_with_error!(e, RegistryNameError::MalformedArgs));

        if owner != address {
            panic_with_error!(e, RegistryNameError::OwnerNotAddress);
        }
        // The registry lowercases names; Nido's are already lowercase, so a
        // mixed-case name resolves to nothing here and is refused.
        if NameRegistryClient::new(e, &name_registry).resolve(&name) != Some(address) {
            panic_with_error!(e, RegistryNameError::NameNotHeld);
        }
    }

    fn install(
        e: &Env,
        install_params: Self::AccountParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        if !matches!(context_rule.context_type, ContextRuleType::CallContract(_)) {
            panic_with_error!(e, RegistryNameError::OnlyCallContract);
        }
        let key = RegistryNameStorageKey::AccountContext(smart_account, context_rule.id);
        if e.storage().persistent().has(&key) {
            panic_with_error!(e, RegistryNameError::AlreadyInstalled);
        }
        e.storage()
            .persistent()
            .set(&key, &install_params.name_registry);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = RegistryNameStorageKey::AccountContext(smart_account, context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(e, RegistryNameError::NotInstalled);
        }
        e.storage().persistent().remove(&key);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::{vec, Env, IntoVal};

    /// A stand-in for Nido's name registry: one name, one holder.
    #[contract]
    struct FakeNames;

    #[contractimpl]
    impl FakeNames {
        pub fn __constructor(e: Env, name: String, holder: Address) {
            e.storage().instance().set(&name, &holder);
        }
        pub fn resolve(e: Env, name: String) -> Option<Address> {
            e.storage().instance().get(&name)
        }
    }

    struct World {
        env: Env,
        policy: Address,
        manager: Address,
        subregistry: Address,
        alice: Address,
        rule: ContextRule,
    }

    fn rule(env: &Env, context_type: ContextRuleType) -> ContextRule {
        ContextRule {
            id: 1,
            context_type,
            name: String::from_str(env, "nido-names"),
            signers: Vec::new(env),
            signer_ids: Vec::new(env),
            policies: Vec::new(env),
            policy_ids: Vec::new(env),
            valid_until: None,
        }
    }

    fn setup() -> World {
        let env = Env::default();
        env.mock_all_auths();
        let alice = Address::generate(&env);
        let names = env.register(FakeNames, (String::from_str(&env, "alice"), alice.clone()));
        let policy = env.register(RegistryNamePolicy, ());
        let manager = Address::generate(&env);
        let subregistry = Address::generate(&env);
        let rule = rule(&env, ContextRuleType::CallContract(subregistry.clone()));
        env.as_contract(&policy, || {
            RegistryNamePolicy::install(
                &env,
                RegistryNameParams {
                    name_registry: names,
                },
                rule.clone(),
                manager.clone(),
            );
        });
        World {
            env,
            policy,
            manager,
            subregistry,
            alice,
            rule,
        }
    }

    fn call(w: &World, f: &str, name: &str, address: &Address, owner: &Address) -> Context {
        let env = &w.env;
        Context::Contract(ContractContext {
            contract: w.subregistry.clone(),
            fn_name: Symbol::new(env, f),
            args: vec![
                env,
                String::from_str(env, name).into_val(env),
                address.into_val(env),
                owner.into_val(env),
            ],
        })
    }

    fn enforce(w: &World, ctx: Context) {
        w.env.as_contract(&w.policy, || {
            RegistryNamePolicy::enforce(
                &w.env,
                ctx,
                Vec::new(&w.env),
                w.rule.clone(),
                w.manager.clone(),
            );
        });
    }

    #[test]
    fn allows_the_holder_registering_their_own_name() {
        let w = setup();
        enforce(
            &w,
            call(&w, "register_account", "alice", &w.alice, &w.alice),
        );
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #7)")]
    fn refuses_someone_else_taking_the_name() {
        let w = setup();
        let mallory = Address::generate(&w.env);
        enforce(
            &w,
            call(&w, "register_account", "alice", &mallory, &mallory),
        );
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #7)")]
    fn refuses_a_name_nido_has_not_given_out() {
        let w = setup();
        enforce(&w, call(&w, "register_account", "bob", &w.alice, &w.alice));
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #7)")]
    fn refuses_another_spelling_of_the_name() {
        let w = setup();
        enforce(
            &w,
            call(&w, "register_account", "Alice", &w.alice, &w.alice),
        );
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #6)")]
    fn refuses_a_different_owner() {
        let w = setup();
        let mallory = Address::generate(&w.env);
        enforce(
            &w,
            call(&w, "register_account", "alice", &w.alice, &mallory),
        );
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #4)")]
    fn refuses_other_registry_calls() {
        let w = setup();
        enforce(&w, call(&w, "rename_account", "alice", &w.alice, &w.alice));
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #5)")]
    fn refuses_malformed_args() {
        let w = setup();
        let env = &w.env;
        let ctx = Context::Contract(ContractContext {
            contract: w.subregistry.clone(),
            fn_name: Symbol::new(env, "register_account"),
            args: vec![env, String::from_str(env, "alice").into_val(env)],
        });
        enforce(&w, ctx);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #1)")]
    fn refuses_a_rule_it_was_not_installed_on() {
        let w = setup();
        let mut other = w.rule.clone();
        other.id = 2;
        w.env.as_contract(&w.policy, || {
            RegistryNamePolicy::enforce(
                &w.env,
                call(&w, "register_account", "alice", &w.alice, &w.alice),
                Vec::new(&w.env),
                other,
                w.manager.clone(),
            );
        });
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3)")]
    fn install_refuses_an_unscoped_rule() {
        let w = setup();
        let names = Address::generate(&w.env);
        w.env.as_contract(&w.policy, || {
            RegistryNamePolicy::install(
                &w.env,
                RegistryNameParams {
                    name_registry: names,
                },
                rule(&w.env, ContextRuleType::Default),
                Address::generate(&w.env),
            );
        });
    }

    #[test]
    fn uninstall_forgets_the_name_registry() {
        let w = setup();
        w.env.as_contract(&w.policy, || {
            RegistryNamePolicy::uninstall(&w.env, w.rule.clone(), w.manager.clone());
            assert_eq!(
                RegistryNamePolicy::get_name_registry(&w.env, 1, w.manager.clone()),
                None
            );
        });
    }
}
