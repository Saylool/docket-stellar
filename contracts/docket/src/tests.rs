use super::*;
use soroban_sdk::{
    testutils::storage::{Instance as _, Persistent as _},
    testutils::{
        Address as _, EnvTestConfig, Events as _, Ledger as _, MockAuth, MockAuthInvoke,
        MuxedAddress as _,
    },
    xdr::{ContractEventBody, ScSymbol, ScVal},
    IntoVal, MuxedAddress, TryFromVal,
};

#[test]
fn extends_instance_and_invoice_ttl_on_writes() {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.ledger().set_sequence_number(1);
    env.ledger().set_min_persistent_entry_ttl(16);
    env.ledger().set_max_entry_ttl(TTL_TARGET + 1);
    let owner = Address::generate(&env);
    let asset = env
        .register_stellar_asset_contract_v2(owner.clone())
        .address();
    env.mock_all_auths();
    let contract = env.register(Docket, (&owner, &asset));
    let client = DocketClient::new(&env, &contract);
    let instance_ttl = || env.as_contract(&contract, || env.storage().instance().get_ttl());
    assert_eq!(instance_ttl(), TTL_TARGET);

    env.ledger()
        .set_sequence_number(TTL_TARGET - TTL_THRESHOLD + 2);
    assert!(instance_ttl() < TTL_THRESHOLD);
    client.create_invoice(&1, &100, &1_000);
    assert_eq!(instance_ttl(), TTL_TARGET);
    env.as_contract(&contract, || {
        assert_eq!(
            env.storage().persistent().get_ttl(&Key::Invoice(1)),
            TTL_TARGET
        );
    });

    env.ledger()
        .set_sequence_number(2 * (TTL_TARGET - TTL_THRESHOLD + 1) + 1);
    assert!(instance_ttl() < TTL_THRESHOLD);
    token::StellarAssetClient::new(&env, &asset).mint(&contract, &100);
    client.sweep(&owner, &25);
    assert_eq!(instance_ttl(), TTL_TARGET);
}

fn setup() -> (Env, Address, Address, Address) {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let owner = Address::generate(&env);
    let asset = env
        .register_stellar_asset_contract_v2(owner.clone())
        .address();
    env.mock_all_auths();
    let contract = env.register(Docket, (&owner, &asset));
    env.mock_auths(&[]);
    (env, contract, owner, asset)
}

#[test]
fn exposes_configuration_and_rejects_reinitialization() {
    let (env, contract, owner, asset) = setup();
    let client = DocketClient::new(&env, &contract);
    assert_eq!(client.owner(), owner);
    assert_eq!(client.asset(), asset);
    assert_eq!(
        client.try_init(&Address::generate(&env), &asset),
        Err(Ok(Error::AlreadyInitialized))
    );
}

#[test]
fn creating_an_invoice_requires_owner_auth() {
    let (env, contract, _, _) = setup();
    let client = DocketClient::new(&env, &contract);
    assert!(client.try_create_invoice(&1, &100, &1_000).is_err());
    assert_eq!(client.invoice(&1), None);
}

#[test]
fn non_owner_authorization_cannot_create_an_invoice_or_sweep() {
    let (env, contract, _, asset) = setup();
    let non_owner = Address::generate(&env);
    let client = DocketClient::new(&env, &contract);
    let token = token::StellarAssetClient::new(&env, &asset);
    env.mock_all_auths();
    token.mint(&contract, &100);

    let create = MockAuthInvoke {
        contract: &contract,
        fn_name: "create_invoice",
        args: (1_u64, 100_i128, 1_000_u64).into_val(&env),
        sub_invokes: &[],
    };
    let sweep = MockAuthInvoke {
        contract: &contract,
        fn_name: "sweep",
        args: (&non_owner, 25_i128).into_val(&env),
        sub_invokes: &[],
    };
    assert!(client
        .mock_auths(&[MockAuth {
            address: &non_owner,
            invoke: &create
        }])
        .try_create_invoice(&1, &100, &1_000)
        .is_err());
    assert!(client
        .mock_auths(&[MockAuth {
            address: &non_owner,
            invoke: &sweep
        }])
        .try_sweep(&non_owner, &25)
        .is_err());
    assert_eq!(client.invoice(&1), None);
    assert_eq!(token.balance(&contract), 100);
    assert_eq!(token.balance(&non_owner), 0);
}

#[test]
fn rejects_duplicate_ids_and_nonpositive_amounts() {
    let (env, contract, _, _) = setup();
    let client = DocketClient::new(&env, &contract);
    env.mock_all_auths();
    assert_eq!(
        client.try_create_invoice(&1, &0, &1_000),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        client.try_create_invoice(&1, &-1, &1_000),
        Err(Ok(Error::InvalidAmount))
    );
    client.create_invoice(&1, &100, &1_000);
    assert_eq!(
        client.try_create_invoice(&1, &200, &2_000),
        Err(Ok(Error::DuplicateInvoice))
    );
    assert_eq!(client.invoice(&1).unwrap().amount, 100);
}

#[test]
fn round_trips_u64_boundaries_and_emits_invoice_created() {
    let (env, contract, _, _) = setup();
    let client = DocketClient::new(&env, &contract);
    env.mock_all_auths();
    env.ledger().set_timestamp(42);
    for id in [0, (1_u64 << 53) + 1, u64::MAX] {
        client.create_invoice(&id, &100, &u64::MAX);
        let events = env.events().all().filter_by_contract(&contract);
        let ContractEventBody::V0(body) = &events.events().last().unwrap().body;
        assert_eq!(
            body.topics[0],
            ScVal::Symbol(ScSymbol("invoice_created".try_into().unwrap()))
        );
        assert_eq!(body.topics[1], ScVal::U64(id));
        assert_eq!(
            client.invoice(&id),
            Some(Invoice {
                amount: 100,
                due_ms: u64::MAX,
                created_ms: 42_000
            })
        );
    }
}

#[test]
fn muxed_sac_transfer_credits_base_contract_and_emits_the_invoice_id() {
    let (env, contract, _, asset) = setup();
    let payer = Address::generate(&env);
    let token = token::StellarAssetClient::new(&env, &asset);
    env.mock_all_auths();
    token.mint(&payer, &250);
    let muxed = MuxedAddress::new(&contract, u64::MAX);
    token.transfer(&payer, &muxed, &125);

    let events = env.events().all().filter_by_contract(&asset);
    let ContractEventBody::V0(body) = &events.events().last().unwrap().body;
    assert_eq!(body.topics.len(), 4);
    assert_eq!(
        body.topics[0],
        ScVal::Symbol(ScSymbol("transfer".try_into().unwrap()))
    );
    assert_eq!(
        Address::try_from_val(&env, &body.topics[2]).unwrap(),
        contract
    );
    let ScVal::Map(Some(map)) = &body.data else {
        panic!("expected muxed SAC data map")
    };
    assert_eq!(
        map[1].key,
        ScVal::Symbol(ScSymbol("to_muxed_id".try_into().unwrap()))
    );
    assert_eq!(map[1].val, ScVal::U64(u64::MAX));
    assert_eq!(token.balance(&contract), 125);
    assert_eq!(token.balance(&payer), 125);
    assert_eq!(DocketClient::new(&env, &contract).invoice(&u64::MAX), None);
}

#[test]
fn sweep_requires_owner_auth_and_transfers_from_contract() {
    let (env, contract, owner, asset) = setup();
    let client = DocketClient::new(&env, &contract);
    let token = token::StellarAssetClient::new(&env, &asset);
    env.mock_all_auths();
    token.mint(&contract, &100);
    env.mock_auths(&[]);
    assert!(client.try_sweep(&owner, &25).is_err());
    assert_eq!(token.balance(&contract), 100);
    env.mock_all_auths();
    assert_eq!(client.try_sweep(&owner, &0), Err(Ok(Error::InvalidAmount)));
    client.sweep(&owner, &25);
    let events = env.events().all().filter_by_contract(&contract);
    let ContractEventBody::V0(body) = &events.events().last().unwrap().body;
    assert_eq!(
        body.topics[0],
        ScVal::Symbol(ScSymbol("sweep".try_into().unwrap()))
    );
    assert_eq!(token.balance(&contract), 75);
    assert_eq!(token.balance(&owner), 25);
}
