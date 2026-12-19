# Docket

Run commands from the repository root. Use Node 22.20, npm 10, stable Rust with `wasm32v1-none`, and Stellar CLI 30.0.1.

```sh
npm ci
cargo test --locked
stellar contract build --locked
npm test
npm run build
npm run web
```

The bundled testnet recording is at `/?replay=demo-session.json`. The synthetic fixture is available directly at `/?replay=demo-fixture.json`. The operator app reads `docket-store.json` written by `npm run index` or `npm run demo`.

Run the following only with your own funded testnet CLI identity. The setup script creates and funds the demo identity and submits a testnet trustline transaction. The demo submits testnet contract and payment transactions.

```sh
bash scripts/setup-testnet.sh
stellar contract build --locked
DOCKET_NETWORK=testnet DOCKET_SOURCE=docket-demo npm run demo
```

The setup script prints the G-address to use at the Circle faucet. Generated deployment state and the demo session stay local. Open `/?replay=demo-session.json` after the demo completes.
