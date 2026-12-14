//! Reading the ledger entries the host passes in, and the XDR an ownership
//! proof is built from. The core never reaches the network: it only looks at
//! the snapshot it is given and names the keys it still needs.

use sha2::{Digest, Sha256};
use stellar_xdr::{
    ContractDataDurability, ContractId, Hash, HashIdPreimage, HashIdPreimageSorobanAuthorization,
    HostFunction, InvokeContractArgs, InvokeHostFunctionOp, LedgerEntry, LedgerEntryData,
    LedgerKey, LedgerKeyContractData, Limits, Memo, MuxedAccount, Operation, OperationBody,
    Preconditions, ReadXdr, ScAddress, ScSymbol, ScVal, ScVec, SequenceNumber,
    SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
    SorobanCredentials, Transaction, TransactionEnvelope, TransactionExt, TransactionV1Envelope,
    Uint256, VecM, WriteXdr,
};

use crate::types::{LedgerSnapshot, Network, RegistryError};

/// How long a challenge lives: 60 ledgers, about five minutes.
pub const CHALLENGE_LEDGERS: u32 = 60;

/// How deep host-supplied XDR may nest: the Soroban host's own default.
const XDR_DEPTH: u32 = 500;

/// Decodes XDR the host passed in, bounded in depth and by its own length.
fn from_xdr<T: ReadXdr>(bytes: &[u8]) -> Result<T, stellar_xdr::Error> {
    T::from_xdr(
        bytes,
        Limits {
            depth: XDR_DEPTH,
            len: bytes.len(),
        },
    )
}

/// The contract an ownership proof's `execute` names. Its id is a plain
/// SHA-256 of a domain string, not of a `HashIdPreimage::ContractId`, so no
/// deploy on any network can produce it: the call does nothing anywhere.
const PROOF_TARGET_DOMAIN: &[u8] = b"nido/registry/prove-ownership/v1";
const PROOF_TARGET_FN: &str = "prove_ownership";

fn malformed(why: impl Into<String>) -> RegistryError {
    RegistryError::Malformed(why.into())
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn contract(hash: [u8; 32]) -> ScAddress {
    ScAddress::Contract(ContractId(Hash(hash)))
}

fn to_xdr<T: WriteXdr>(value: &T) -> Vec<u8> {
    value
        .to_xdr(Limits::none())
        .expect("XDR built here always encodes")
}

/// The `LedgerKey` of the contract instance at `hash`: what "deployed" means.
#[must_use]
pub fn instance_key(hash: [u8; 32]) -> Vec<u8> {
    to_xdr(&LedgerKey::ContractData(LedgerKeyContractData {
        contract: contract(hash),
        key: ScVal::LedgerKeyContractInstance,
        durability: ContractDataDurability::Persistent,
    }))
}

/// What the snapshot says about a contract instance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Deployment {
    Deployed,
    NotDeployed,
    /// The snapshot says neither; the caller answers `needs-state`.
    Unknown,
}

pub fn deployment(snapshot: &LedgerSnapshot, hash: [u8; 32]) -> Result<Deployment, RegistryError> {
    let wanted = contract(hash);
    let mut present = false;
    for (i, entry) in snapshot.entries.iter().enumerate() {
        let entry: LedgerEntry = from_xdr(&entry.entry_xdr)
            .map_err(|_| malformed(format!("ledger entry {i} is not a LedgerEntry")))?;
        if let LedgerEntryData::ContractData(data) = entry.data {
            present |= data.contract == wanted
                && data.key == ScVal::LedgerKeyContractInstance
                && data.durability == ContractDataDurability::Persistent;
        }
    }
    let absent = snapshot.absent_keys.contains(&instance_key(hash));
    match (present, absent) {
        (true, true) => Err(malformed(
            "the snapshot lists the instance as both present and absent",
        )),
        (true, false) => Ok(Deployment::Deployed),
        (false, true) => Ok(Deployment::NotDeployed),
        (false, false) => Ok(Deployment::Unknown),
    }
}

/// The call an ownership proof authorizes: the account calling its own
/// `execute` on a contract that exists on no network.
#[must_use]
pub fn proof_invocation(account: [u8; 32]) -> SorobanAuthorizedInvocation {
    let target_fn = ScSymbol(PROOF_TARGET_FN.try_into().expect("a short symbol"));
    let args: VecM<ScVal> = vec![
        ScVal::Address(contract(sha256(PROOF_TARGET_DOMAIN))),
        ScVal::Symbol(target_fn),
        ScVal::Vec(Some(ScVec(VecM::default()))),
    ]
    .try_into()
    .expect("three arguments");
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract(account),
            function_name: ScSymbol("execute".try_into().expect("a short symbol")),
            args,
        }),
        sub_invocations: VecM::default(),
    }
}

/// The payload the account's signers sign for a challenge.
#[must_use]
pub fn proof_preimage(
    network: Network,
    account: [u8; 32],
    nonce: i64,
    expiration_ledger: u32,
) -> Vec<u8> {
    to_xdr(&HashIdPreimage::SorobanAuthorization(
        HashIdPreimageSorobanAuthorization {
            network_id: Hash(sha256(network.passphrase().as_bytes())),
            nonce,
            signature_expiration_ledger: expiration_ledger,
            invocation: proof_invocation(account),
        },
    ))
}

/// Checks that `entry_xdr` is the challenge's own authorization entry: the
/// account's address credentials, with the challenge's nonce and expiry,
/// authorizing exactly the proof invocation. Says why when it is not. The
/// signature itself is the verifier's to judge.
pub fn check_proof(
    entry_xdr: &[u8],
    account: [u8; 32],
    nonce: i64,
    expiration_ledger: u32,
) -> Result<SorobanAuthorizationEntry, String> {
    let entry: SorobanAuthorizationEntry =
        from_xdr(entry_xdr).map_err(|_| "the proof is not an authorization entry".to_string())?;
    let SorobanCredentials::Address(credentials) = &entry.credentials else {
        return Err("the proof does not carry the account's address credentials".into());
    };
    if credentials.address != contract(account) {
        return Err("the proof is for another account".into());
    }
    if credentials.nonce != nonce {
        return Err("the proof is for another challenge".into());
    }
    if credentials.signature_expiration_ledger != expiration_ledger {
        return Err("the proof's expiry is not the challenge's".into());
    }
    if entry.root_invocation != proof_invocation(account) {
        return Err("the proof authorizes another call".into());
    }
    Ok(entry)
}

/// The transaction the verifier runs: one call of the proof invocation,
/// carrying the signed entry. It is never submitted, so its source, fee and
/// sequence are placeholders.
#[must_use]
pub fn proof_envelope(account: [u8; 32], entry: SorobanAuthorizationEntry) -> Vec<u8> {
    let SorobanAuthorizedFunction::ContractFn(call) = proof_invocation(account).function else {
        unreachable!("the proof invocation is a contract call")
    };
    let operation = Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::InvokeContract(call),
            auth: vec![entry].try_into().expect("one entry"),
        }),
    };
    to_xdr(&TransactionEnvelope::Tx(TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256([0; 32])),
            fee: 0,
            seq_num: SequenceNumber(0),
            cond: Preconditions::None,
            memo: Memo::None,
            operations: vec![operation].try_into().expect("one operation"),
            ext: TransactionExt::V0,
        },
        signatures: VecM::default(),
    }))
}
