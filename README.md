# Docket

Docket reconciles Stellar testnet USDC payments for merchants and payment-operations teams. A merchant uses one receiving contract and gives each invoice its own W-address. The operator sees which invoices are unpaid, paid exactly, partially paid, overpaid, or overdue, and which deposits need investigation.

A W-address combines the base C-address with an unsigned 64-bit invoice ID. A compatible sender puts that W-address directly in the Stellar Asset Contract (SAC) transfer destination. The ID appears in the committed SAC event, so reconciliation works without asking payers to copy a transaction memo. A passive transfer credits the base contract balance without invoking Docket. The SAC event is the payment source of truth. [CAP-84](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md)

**Testnet only, unaudited, not affiliated with or endorsed by SDF.**

## How to run

Use Node 22.20 and npm 10. For contract builds and tests, install Rust stable with `rustup target add wasm32v1-none` and Stellar CLI 30.0.1. [Stellar CLI release](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1)

Run the wallet-free local preview in one command.

```sh
npm ci && npm run web
```

Open the URL printed by Vite. Choose **Replay** to start with the sample fixture, then **Open recorded testnet replay** to switch to the bundled 14 December 2026 recording. The routes are `/?replay=demo-fixture.json` and `/?replay=demo-session.json`. Both use local assets and have no RPC or wallet dependency.

### Testnet demo

Run `bash scripts/setup-testnet.sh` yourself. It creates the local `docket-demo` Stellar CLI identity when needed, requests test XLM, and adds the exact Circle USDC trustline. Use the printed public G-address to request Circle testnet USDC through the faucet. The demo uses 3.50 testnet USDC plus XLM for network fees. [Circle testnet faucet](https://faucet.circle.com/) · [Official testnet USDC issuer](https://developers.circle.com/stablecoins/usdc-contract-addresses#testnet)

```sh
stellar contract build --locked && DOCKET_NETWORK=testnet DOCKET_SOURCE=docket-demo npm run demo
```

The demo uploads and deploys Docket on first use, checks the owner and asset on reuse, creates four invoices, and submits five USDC transfers. It demonstrates exact, partial, excess, unknown-ID, and overdue states. It replays the 0.40 USDC event through the same reconciler and then applies a distinct 0.60 USDC transfer to settle the partial invoice. The second read starts from the saved index checkpoint.

The script prints the reconciliation table and Stellar Expert testnet links and writes a local `demo-session.json`. It takes precedence over the bundled recording when you open `/?replay=demo-session.json`. The local journal at `deployments/testnet.json` records confirmed transactions and pending hashes so the same demo can resume. Keep that file and `docket-store.json` together when resuming. If RPC retention has passed a pending transaction, the script stops for explorer verification before it would repeat the payment.

### Operator view

Run `npm run index` to keep `docket-store.json` current, then open **Operator** in the web app. Use CSV or JSON to export the displayed reconciliation. The app flags known history gaps and includes the missing ledger ranges. Index from the deployment ledger or earlier to capture both invoice and payment events.

| Variable | Used by | Value |
| --- | --- | --- |
| `DOCKET_NETWORK` | Demo | `testnet` |
| `DOCKET_SOURCE` | Demo | Local Stellar CLI identity name, such as `docket-demo` |
| `DOCKET_CONTRACT_ID` | Indexer | Merchant C-address. Defaults to the cached demo deployment. |
| `DOCKET_START_LEDGER` | Indexer | First ledger to scan. Defaults to the cached deployment start. |

`npm run build` produces the static web app in `apps/web/dist/` with both replays. A local recorded replay, when present at build time, takes precedence over the bundled recording. `npm run preview` serves that build.

## Architecture

```mermaid
flowchart LR
    O[Merchant] -->|create_invoice| D[Docket Soroban contract]
    D -->|invoice_created| I[RPC event indexer]
    S[Compatible USDC sender] -->|transfer to W-address| U[Circle USDC SAC]
    U -->|credits base C-address| D
    U -->|transfer event with to_muxed_id| I
    I --> J[Atomic JSON store]
    J --> R[Reconciler]
    F[Recorded replay snapshot] --> R
    R --> V[Operator view and exports]
```

- The contract stores invoice amounts and due dates, and restricts invoice creation and sweeping to its owner. The constructor initializes ownership at deployment. The SDK exposes ledger close time in seconds, so creation times are stored in milliseconds at one-second precision. The manual sweep moves funds from the pooled asset balance at the owner's discretion and emits an event.
- The indexer filters committed `transfer` events by the pinned Circle testnet USDC SAC and base destination address. It reads u64 `to_muxed_id` values from event data and stores decimal strings end to end. Deposits without a u64 ID enter the missing-ID queue. Issuer `mint` events, zero-value transfers, and self-transfers are outside transfer reconciliation. [CAP-84](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md) · [Stellar RPC getEvents](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents)
- The indexer writes transfer rows, invoice records, and its cursor in one atomic JSON update. It resumes partial ledger pages and advances empty pages using the RPC scan cursor. The retention boundary comes from RPC health. A history gap persists in the store and requires an archival backfill to recover the missing data.
- The reconciler counts each event ID once. A distinct transfer adds its amount even when payer and invoice match a previous payment. Excess amounts remain visible in the full matched credit and exception queue. An invoice with an outstanding amount becomes overdue after its due timestamp.

Contract writes refresh the relevant ledger-entry TTLs. Ongoing automated TTL renewal and archival backfill are outside this MVP, and the web app is a read-only operator and replay view.

## Verification and provenance

Rust tests use local Soroban testutils and a real SAC implementation in the test host. TypeScript tests cover full-range W-addresses, unsigned XDR, reconciliation, atomic restart behavior, and RPC retention gaps. The event fixtures reproduce the Protocol 30 wire format. The browser's built-in sample uses synthetic addresses and events with no explorer proof. A successful run of the testnet demo records real RPC-derived events with real transaction hashes.

**Tested senders** · JS SDK and Stellar CLI. Both passed a read-only testnet simulation of a USDC SAC transfer to a W-address at the maximum u64 ID. Other senders and wallet interfaces are unverified.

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

The app derives the overdue status of invoice `4` from its due date and the recorded ledger time. It exercises deduplication locally by feeding the first partial payment’s event into reconciliation twice.

### Recorded app views

The dashboard after the second payment settled invoice `9007199254740993`.

![Recorded testnet dashboard showing 3.50 USDC received and four invoices](docs/screenshots/testnet-dashboard.png)

The exception queue before the second payment, with the partial, excess, unknown-ID and overdue cases.

![Exception queue with four reconciliation exceptions](docs/screenshots/testnet-exceptions.png)

The duplicate event replay still shows 0.40 USDC and one unique payment.

![Payment replay with the duplicate phase selected and the total unchanged](docs/screenshots/testnet-replay.png)

<!-- FILL: Demo video URL -->

```sh
cargo test --locked
stellar contract build --locked
npm test
npm run build
```

The code is MIT licensed. Docket uses the Stellar SDKs and CLI, TypeScript, Vite, Vitest, and fast-check. Dependencies are pinned through the npm and Cargo lockfiles.
