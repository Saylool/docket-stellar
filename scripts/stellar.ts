import { execFileSync } from "node:child_process";
import { Keypair, Networks, StrKey, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { TESTNET_RPC } from "@docket/sdk";
import type { Signer } from "@docket/sdk";

export const deploymentFile = "deployments/testnet.json";
export const storeFile = "docket-store.json";
export const wasmFile = "target/wasm32v1-none/release/docket.wasm";

function stellar(args: string[], input?: string): string {
  return execFileSync("stellar", ["--no-cache", "--quiet", ...args], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000,
  }).trim();
}

export function identity(): { name: string; publicKey: string } {
  const name = process.env.DOCKET_SOURCE;
  if (!name || !/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(name)) {
    throw new Error("Set DOCKET_SOURCE to a Stellar CLI identity name (for example docket-demo). Run bash scripts/setup-testnet.sh to set it up.");
  }
  if (process.env.DOCKET_NETWORK !== "testnet") throw new Error("Set DOCKET_NETWORK=testnet to run the demo.");
  let publicKey: string;
  try {
    publicKey = stellar(["keys", "address", name]);
  } catch {
    throw new Error("Stellar CLI identity unavailable. Check stellar is on PATH and run bash scripts/setup-testnet.sh.");
  }
  if (!StrKey.isValidEd25519PublicKey(publicKey)) throw new Error("Stellar CLI did not return a public G-address.");
  return { name, publicKey };
}

export function cliSigner(name: string, publicKey: string): Signer {
  return async (transaction) => {
    let envelope: string;
    try {
      envelope = stellar([
        "tx", "sign", "--sign-with-key", name,
        "--rpc-url", TESTNET_RPC, "--network-passphrase", Networks.TESTNET,
      ], transaction.toXDR() + "\n");
    } catch {
      throw new Error("Stellar CLI signing failed. Check the local identity and retry.");
    }
    const signed = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
    const hash = transaction.hash();
    const key = Keypair.fromPublicKey(publicKey);
    if (!(signed instanceof Transaction) || !Buffer.from(hash).equals(signed.hash()) ||
        !signed.signatures.some((signature) => key.verify(hash, signature.signature))) {
      throw new Error("Stellar CLI did not sign the expected testnet transaction.");
    }
    return signed;
  };
}

export function txLink(hash: string): string {
  return "https://stellar.expert/explorer/testnet/tx/" + hash;
}
