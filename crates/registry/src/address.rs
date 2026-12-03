use stellar_strkey::Contract;

use crate::types::{AccountKey, ContractAddress, Network, RegistryError};

/// Parses `text` as a contract address in its canonical upper-case form.
/// Pure. Proves the text is a well-formed contract address, not that an
/// account is deployed there.
pub fn parse_address(text: &str) -> Result<ContractAddress, RegistryError> {
    let contract = Contract::from_string(text).map_err(|_| RegistryError::InvalidAddress)?;
    Ok(ContractAddress {
        strkey: contract.to_string().as_str().to_owned(),
        hash: contract.0,
    })
}

/// A key with its address parsed: what records are stored under.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Key {
    pub network: Network,
    pub address: String,
}

impl Key {
    pub fn parse(key: &AccountKey) -> Result<(Key, [u8; 32]), RegistryError> {
        let parsed = parse_address(&key.address)?;
        Ok((
            Key {
                network: key.network,
                address: parsed.strkey,
            },
            parsed.hash,
        ))
    }

    pub fn account_key(&self) -> AccountKey {
        AccountKey {
            network: self.network,
            address: self.address.clone(),
        }
    }
}
