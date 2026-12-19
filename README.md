# Docket

Docket reconciles Stellar testnet USDC payments for merchants and payment-operations teams. The operator view shows which invoices are unpaid, exact, partial, excess, or overdue, and which deposits need investigation. [Reconciliation rules](packages/reconcile/src/index.ts)

**Testnet only · Unaudited · Independent project, not affiliated with or endorsed by the Stellar Development Foundation.**

## How to run

### Wallet-free judge quick-start

[Watch the 84-second demo video](https://youtu.be/nKIWfYALkVY)

From the repository root, use Node 22.20.0 and npm 10. Run:

```sh
npm ci && npm run web
```

1. Open [the recorded testnet replay](http://localhost:5173/?replay=demo-session.json). If Vite reports another port, use that port with `/?replay=demo-session.json`.
2. Select **Initial payments**, then **Replay one event**. Invoice `9007199254740993` stays at **0.40 of 1.00 USDC** with **one unique payment**. Select **Second genuine payment** to see it reach **1.00 USDC** with **two unique payments**.
3. Check the **Exception queue**, open **Demo transactions** for Stellar Expert links, or export the current view with **CSV** or **JSON**.

The [bundled recording](apps/web/public/demo-session.json) uses events from the testnet run below. The browser fetches the recording from the local web server and runs reconciliation with no wallet or RPC requests. The development [synthetic fixture](apps/web/public/demo-fixture.json) is available at `/?replay=demo-fixture.json`. [Replay and export implementation](apps/web/src/main.ts)

### Operator view

A fresh clone has no `deployments/testnet.json`. Running `npm run demo` creates that file locally, and the [indexer](scripts/index.ts) can reuse the contract ID and start ledger saved there. To index the recorded deployment from a fresh clone, run:

```sh
DOCKET_CONTRACT_ID=CDE3MZ54FQ7MZOYEY5KBB3H7U7YZBCOSNVCCG3F3QPPO26XR2M343NI2 \
DOCKET_START_LEDGER=6249000 npm run index
```

The indexer writes `docket-store.json`, which the development web app shows under **Operator**. Start at the deployment ledger or earlier to capture both invoice and payment events. Stellar testnet RPC keeps 120,960 ledgers of event history (about seven days at typical ledger cadence). If the scan starts before the oldest available ledger, **Operator** shows an **RPC history gap** banner with the missing ranges. Use **Demo transactions** in the recorded replay or the [verification links below](#recorded-testnet-run--14-december-2026) to check older transactions on Stellar Expert. [Stellar RPC getEvents](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents)

| Variable | Used by | Value |
| --- | --- | --- |
| `DOCKET_CONTRACT_ID` | Indexer | Merchant C-address. Required unless the local demo journal provides it. |
| `DOCKET_START_LEDGER` | Indexer | First ledger to scan. Required unless the local demo journal provides it. |
| `DOCKET_NETWORK` | Demo | `testnet` |
| `DOCKET_SOURCE` | Demo | Local Stellar CLI identity name, such as `docket-demo`. |

### Run your own testnet demo

Follow the [funded testnet demo instructions](AGENTS.md#docket) for setup and the transaction run. The setup requests test XLM and adds the Circle USDC trustline. The demo uses 3.50 testnet USDC plus XLM for network fees. Use the public G-address printed by the setup at the [Circle testnet faucet](https://faucet.circle.com/). [Official testnet USDC issuer](https://developers.circle.com/stablecoins/usdc-contract-addresses#testnet) · [Setup script](scripts/setup-testnet.sh)

The [demo script](scripts/demo.ts) deploys Docket on first use, checks its owner and asset on reuse, creates four invoices, and submits five payments. It prints an explorer-linked reconciliation and writes `demo-session.json`, which takes precedence over the bundled replay when present at startup or build time. The [demo journal](scripts/journal.ts) checkpoints confirmed receipts and pending transaction hashes in `deployments/testnet.json`. Keep that file and `docket-store.json` together when resuming. If a pending transaction is beyond RPC retention, the journal stops for explorer verification before it can repeat the transaction. [Snapshot loading](apps/web/vite.config.ts)

## How it works

- **One receiving contract, one W-address per invoice.** A W-address combines the merchant’s C-address with an unsigned 64-bit invoice ID. A compatible sender passes it as the destination to the Circle USDC Stellar Asset Contract (SAC). The transfer credits the base contract balance without invoking Docket. The committed SAC transfer event supplies the ID used for reconciliation. [CAP-84](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md) · [Contract test with the SAC](contracts/docket/src/tests.rs) · [SDK transfer builder](packages/sdk/src/index.ts)
- **Owner-controlled invoices and pooled funds.** The [contract](contracts/docket/src/lib.rs) initializes its owner at deployment, requires owner authorization for invoice creation and manual sweeps, and emits events for both operations. It records invoice creation time in milliseconds at one-second precision and refreshes relevant entry TTLs on writes.
- **Event indexing.** The [decoder](packages/indexer/src/events.ts) filters committed transfers to the merchant from the pinned Circle testnet USDC SAC. It stores u64 IDs as decimal strings and queues deposits without a u64 `to_muxed_id`. It skips mints, zero amounts and self-transfers. The [indexer](packages/indexer/src/index.ts) checkpoints event rows and the cursor in a single atomic store update, resumes partial pages, and continues from the oldest retained ledger after a gap. Missing ranges stay flagged. [Atomic store](packages/indexer/src/store.ts) · [Stellar RPC getEvents](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents)
- **Reconciliation.** Each event ID contributes at most once. A second distinct payment to the same invoice adds its amount. Excess remains in the matched total and appears in the exception queue. An outstanding invoice becomes overdue after its due timestamp. [Reconciler](packages/reconcile/src/index.ts) · [Reconciliation tests](packages/reconcile/src/index.test.ts)

The web app is read-only. The MVP relies on manual sweeps and leaves automated TTL renewal and archival backfill outside its scope. The demonstrated sender builds transactions with the Stellar JS SDK and signs through the Stellar CLI. [Web app](apps/web/src/main.ts) · [Testnet signing adapter](scripts/stellar.ts)

## Verification and provenance

### Recorded testnet run · 14 December 2026

Stellar testnet RPC reported success for the [Wasm upload](https://stellar.expert/explorer/testnet/tx/3e3648d751b31387db9f5aef6c6aed204ad33714a4efbd85b0e937e0b830c4de), [deployment](https://stellar.expert/explorer/testnet/tx/1668af5512c21d5dea5f5872dba4ac2475cd38146ef5925e7150a33f3da95300), all four invoice creations, and all five payments. The deployment created [`CDE3MZ54FQ7MZOYEY5KBB3H7U7YZBCOSNVCCG3F3QPPO26XR2M343NI2`](https://stellar.expert/explorer/testnet/contract/CDE3MZ54FQ7MZOYEY5KBB3H7U7YZBCOSNVCCG3F3QPPO26XR2M343NI2).

| Invoice created | Expected USDC | Stellar Expert |
| --- | ---: | --- |
| `0` | 1.00 | [Create invoice 0](https://stellar.expert/explorer/testnet/tx/8d0268bc7a608b9b4f93903d4cfb91debee8f559a01870db4cee84ab9ae98974) |
| `9007199254740993` | 1.00 | [Create invoice 9007199254740993](https://stellar.expert/explorer/testnet/tx/47b18c6480ed6dd71ad6ab49ddb7ae1b1846092a475e69a1a96fa1484006b6f3) |
| `18446744073709551615` | 1.00 | [Create invoice 18446744073709551615](https://stellar.expert/explorer/testnet/tx/4f28388c1e2e94119307ab8bb8ec595383e0a8a4abdbfe81a8dd1040e3dc970a) |
| `4` | 1.00 | [Create invoice 4](https://stellar.expert/explorer/testnet/tx/4f1312601df992820b51113e0b46d0535d7ff088f971e00fee9bb132bcf4af23) |

Each payment called the Circle testnet USDC SAC’s `transfer` with a W-address of the deployed contract. The committed events contain the amounts and `to_muxed_id` values shown here.

| Reconciliation case | W-address ID | USDC transferred | Stellar Expert |
| --- | --- | ---: | --- |
| Exact | `0` | 1.00 | [Exact payment](https://stellar.expert/explorer/testnet/tx/b76a909ccd5d71f903361ed7b0ad3b99d2abcc63223795d05bba502b6d6720db) |
| Partial | `9007199254740993` | 0.40 | [Partial payment](https://stellar.expert/explorer/testnet/tx/38a1262b5033d26aa2aae5f8214cdf11155ea6402f99a753e9d98a4523b62c7e) |
| Excess | `18446744073709551615` | 1.25 | [Excess payment](https://stellar.expert/explorer/testnet/tx/7b8d79ac54032b1ac588ba33d7841ae83442ecab79b7602284a1ee5c712218f5) |
| Unknown ID | `999` | 0.25 | [Unknown-ID payment](https://stellar.expert/explorer/testnet/tx/b21a4cd7cf15c4264182430888de424d1c0ac8bc45bc8820c9a0ecb7dfb513bb) |
| Second payment settles the partial invoice | `9007199254740993` | 0.60 | [Second payment](https://stellar.expert/explorer/testnet/tx/957c100ae12807f18778e24770411b5972551388f8a1e3e18ed87e9cd5b8eea1) |

The app derives the overdue status of invoice `4` from its due date and the recorded ledger time. It exercises deduplication locally by feeding the first partial payment’s event into reconciliation twice. [Bundled replay data](apps/web/public/demo-session.json) · [Replay controls](apps/web/src/main.ts)

### Recorded app views

Screenshots from the built web app displaying the bundled testnet recording.

The dashboard after the second payment settled invoice `9007199254740993`.

![Recorded testnet dashboard showing 3.50 USDC received and four invoices](docs/screenshots/testnet-dashboard.png)

The exception queue before the second payment, with the partial, excess, unknown-ID and overdue cases.

![Exception queue with four reconciliation exceptions](docs/screenshots/testnet-exceptions.png)

The duplicate event replay still shows 0.40 USDC and one unique payment.

![Payment replay with the duplicate phase selected and the total unchanged](docs/screenshots/testnet-replay.png)

### Tests and build

Install Rust stable with the `wasm32v1-none` target and [Stellar CLI 30.0.1](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1). From a checkout with npm dependencies installed, run:

```sh
cargo test --locked
stellar contract build --locked
npm test
npm run build
npm run preview
```

The Rust suite runs contract tests with Soroban testutils and the host SAC. The TypeScript suite covers W-addresses, unsigned transactions, RPC event decoding, restart and retention handling, and reconciliation. `npm test` runs both suites. `npm run build` type-checks the code and produces the static app in `apps/web/dist/` with both replays. `npm run preview` serves that app.

[CI configuration](.github/workflows/ci.yml) · [SDK tests](packages/sdk/src/index.test.ts) · [Indexer tests](packages/indexer/src/index.test.ts) · [MIT license](LICENSE)
