#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
};

const TTL_TARGET: u32 = 518_400;
const TTL_THRESHOLD: u32 = 259_200;

fn ttl_bounds(env: &Env) -> (u32, u32) {
    let target = TTL_TARGET.min(env.storage().max_ttl());
    (TTL_THRESHOLD.min(target), target)
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    pub amount: i128,
    pub due_ms: u64,
    pub created_ms: u64,
}

#[contracttype]
enum Key {
    Owner,
    Asset,
    Invoice(u64),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    InvalidAmount = 2,
    DuplicateInvoice = 3,
}

#[contractevent]
pub struct InvoiceCreated {
    #[topic]
    pub id: u64,
    pub amount: i128,
    pub due_ms: u64,
    pub created_ms: u64,
}

#[contractevent]
pub struct Sweep {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contract]
pub struct Docket;

#[contractimpl]
impl Docket {
    // Initialize atomically with deployment so no one can claim an empty instance.
    pub fn __constructor(env: Env, owner: Address, asset: Address) -> Result<(), Error> {
        Self::init(env, owner, asset)
    }

    pub fn init(env: Env, owner: Address, asset: Address) -> Result<(), Error> {
        let storage = env.storage().instance();
        if storage.has(&Key::Owner) {
            return Err(Error::AlreadyInitialized);
        }
        owner.require_auth();
        storage.set(&Key::Owner, &owner);
        storage.set(&Key::Asset, &asset);
        let (threshold, target) = ttl_bounds(&env);
        storage.extend_ttl(threshold, target);
        Ok(())
    }

    pub fn create_invoice(env: Env, id: u64, amount: i128, due_ms: u64) -> Result<(), Error> {
        Self::owner(env.clone()).require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let storage = env.storage().persistent();
        let key = Key::Invoice(id);
        if storage.has(&key) {
            return Err(Error::DuplicateInvoice);
        }

        // SDK 30 provides ledger close time in seconds. Store it in milliseconds
        // alongside the user-supplied due time, with one-second precision.
        let created_ms = env.ledger().timestamp().saturating_mul(1_000);
        storage.set(
            &key,
            &Invoice {
                amount,
                due_ms,
                created_ms,
            },
        );
        let (threshold, target) = ttl_bounds(&env);
        storage.extend_ttl(&key, threshold, target);
        env.storage().instance().extend_ttl(threshold, target);
        InvoiceCreated {
            id,
            amount,
            due_ms,
            created_ms,
        }
        .publish(&env);
        Ok(())
    }

    pub fn invoice(env: Env, id: u64) -> Option<Invoice> {
        env.storage().persistent().get(&Key::Invoice(id))
    }

    pub fn owner(env: Env) -> Address {
        env.storage().instance().get(&Key::Owner).unwrap()
    }

    pub fn asset(env: Env) -> Address {
        env.storage().instance().get(&Key::Asset).unwrap()
    }

    /// The owner decides which funds to move. SAC balances pool all deposits.
    pub fn sweep(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        Self::owner(env.clone()).require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let asset = Self::asset(env.clone());
        token::TokenClient::new(&env, &asset).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        let (threshold, target) = ttl_bounds(&env);
        env.storage().instance().extend_ttl(threshold, target);
        Sweep { to, amount }.publish(&env);
        Ok(())
    }
}

#[cfg(test)]
mod tests;
