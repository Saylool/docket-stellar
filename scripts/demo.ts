import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Address, Contract, Operation, hash, rpc, scValToNative } from "@stellar/stellar-sdk";
import { DocketClient, TESTNET_RPC, USDC_SAC, pay, readCall, unsignedTestnetCall } from "@docket/sdk";
import { exportJson, reconcile } from "@docket/reconcile";
import { Indexer, writeJsonAtomic } from "@docket/indexer";
import type { Store } from "@docket/indexer";
import { Journal, readDeployment, withDeployment } from "./journal";
import type { Deployment } from "./journal";
import { cliSigner, deploymentFile, identity, storeFile, txLink, wasmFile } from "./stellar";

const invoices = ["0", "9007199254740993", "18446744073709551615", "4"] as const;
const expected = 10_000_000n;
const payments = [
  { name: "exact", id: invoices[0], amount: 10_000_000n },
  { name: "partial", id: invoices[1], amount: 4_000_000n },
  { name: "excess", id: invoices[2], amount: 12_500_000n },
  { name: "unknown", id: "999", amount: 2_500_000n },
  { name: "second", id: invoices[1], amount: 6_000_000n },
] as const;

function isTransientRpcError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message, name, response } = error as {
    code?: string | number; message?: string; name?: string; response?: { status?: number };
  };
  if (response?.status !== undefined) {
    return response.status === 408 || response.status === 429 || response.status >= 500;
  }
  return code === -32603 ||
    (code === -32600 && /^startLedger must be within the ledger range:/.test(message ?? "")) ||
    ["ECONNABORTED", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ERR_NETWORK"].includes(String(code)) ||
    name === "TimeoutError" || /^(fetch failed|terminated|timeout of \d+ms exceeded)$/.test(message ?? "");
}

async function indexed(indexer: Indexer, hashes: string[]): Promise<Store> {
  const deadline = Date.now() + 90_000;
  let failures = 0;
  while (Date.now() < deadline) {
    const result = await indexer.poll().catch(async (error: unknown) => {
      if (!isTransientRpcError(error) || failures === 4 || Date.now() >= deadline) throw error;
      const backoff = 500 * 2 ** failures;
      failures++;
      await delay(Math.min(backoff, deadline - Date.now()));
      return undefined;
    });
    if (!result) continue;
    failures = 0;
    const { store, caughtUp, waitingForLedger } = result;
    if (store.gap) throw new Error("The demo index has a retention gap. Its totals may be incomplete.");
    if (caughtUp && hashes.every((hash) => store.transfers.some((transfer) => transfer.txHash === hash))) return store;
    if (caughtUp || waitingForLedger) await delay(2_000);
  }
  throw new Error("Timed out waiting for the confirmed USDC transfer events. Rerun to resume.");
}

export async function runDemo(): Promise<void> {
  const { name, publicKey } = identity();
  const server = new rpc.Server(TESTNET_RPC, { timeout: 15_000 });
  const account = () => server.getAccount(publicKey);
  const owner = Address.fromString(publicKey);
  await withDeployment(async () => {
    let deployment = await readDeployment();
    if (!deployment) {
      const tip = await server.getLatestLedger();
      const ledgerMs = BigInt(tip.closeTime) * 1_000n;
      deployment = {
        version: 1, owner: publicKey, startLedger: tip.sequence,
        dueMs: (ledgerMs + 604_800_000n).toString(),
        overdueMs: (ledgerMs - 60_000n).toString(), receipts: {},
      } satisfies Deployment;
    }
    if (deployment.owner !== publicKey) throw new Error("The local deployment belongs to another DOCKET_SOURCE.");
    const journal = new Journal(server, deployment, cliSigner(name, publicKey));
    await journal.recover();

    const source = await account().catch(() => {
      throw new Error("Testnet account unavailable. Check the network and fund test XLM with scripts/setup-testnet.sh.");
    });
    const needed = payments.reduce((sum, payment) => deployment.receipts[payment.name] ? sum : sum + payment.amount, 0n);
    if (needed > 0n) {
      const operation = new Contract(USDC_SAC).call("balance", owner.toScVal());
      const balance = await readCall(server, source, operation).catch(() => {
        throw new Error("Could not read the Circle testnet USDC balance. Check the testnet connection and the USDC trustline from scripts/setup-testnet.sh.");
      });
      if ((scValToNative(balance) as bigint) < needed) {
        throw new Error(`Insufficient Circle testnet USDC. Add USDC at https://faucet.circle.com/ for ${publicKey} and rerun.`);
      }
    }

    if (!deployment.contractId) {
      const wasm = await readFile(wasmFile).catch(() => {
        throw new Error("Docket WASM missing. Run stellar contract build --locked first.");
      });
      const wasmHash = hash(wasm);
      const hex = Buffer.from(wasmHash).toString("hex");
      if (deployment.wasmHash && deployment.wasmHash !== hex) throw new Error("Restore the WASM used by the pending deployment.");
      deployment.wasmHash = hex;
      await writeJsonAtomic(deploymentFile, deployment);
      await journal.submit("upload", async () => unsignedTestnetCall(await account(), Operation.uploadContractWasm({ wasm })));
      await journal.submit("deploy", async () => unsignedTestnetCall(await account(), Operation.createCustomContract({
        address: owner, wasmHash,
        salt: hash(Buffer.from(`docket:${deployment.startLedger}:${hex}`)),
        constructorArgs: [owner.toScVal(), Address.fromString(USDC_SAC).toScVal()],
      })));
    }

    const contractId = deployment.contractId;
    if (!contractId) throw new Error("Docket deployment did not produce a contract ID.");
    const client = new DocketClient(contractId);
    if (await client.owner(server, await account()) !== publicKey || await client.asset(server, await account()) !== USDC_SAC) {
      throw new Error("Cached testnet Docket contract has unexpected configuration.");
    }
    for (const id of invoices) {
      const dueMs = id === "4" ? deployment.overdueMs : deployment.dueMs;
      await journal.submit(`invoice-${id}`, async () => client.createInvoice(await account(), id, expected, dueMs));
    }

    const startLedger = deployment.startLedger;
    const indexer = () => new Indexer(server, storeFile, contractId, startLedger);
    const sendPayment = async (payment: typeof payments[number]) => journal.submit(payment.name, async () => pay({
      from: await account(), contractId, invoiceId: payment.id, amount: payment.amount,
    }));
    const earlier: Awaited<ReturnType<typeof sendPayment>>[] = [];
    for (const payment of payments.slice(0, 4)) earlier.push(await sendPayment(payment));
    const before = await indexed(indexer(), earlier.map((receipt) => receipt.hash));
    const demoInvoices = before.invoices.filter((invoice) => invoices.some((id) => id === invoice.id));
    const earlierTransfers = before.transfers.filter((transfer) => earlier.some((receipt) => receipt.hash === transfer.txHash));
    if (demoInvoices.length !== invoices.length) throw new Error("The index did not find all four invoice events.");
    const partial = earlierTransfers.find((transfer) => transfer.txHash === deployment.receipts.partial?.hash);
    if (!partial) throw new Error("Partial transfer event is missing.");
    const atMs = BigInt(before.asOfMs);
    const initial = reconcile(demoInvoices, earlierTransfers, atMs);
    const replayed = reconcile(demoInvoices, [...earlierTransfers, partial], atMs);
    if (exportJson(initial) !== exportJson(replayed) ||
        initial.invoices.find((invoice) => invoice.id === invoices[1])?.state !== "partial") {
      throw new Error("Partial payment replay proof failed.");
    }

    const second = await sendPayment(payments[4]);
    const after = await indexed(indexer(), [...earlier.map((receipt) => receipt.hash), second.hash]);
    const proofTransfers = [...earlierTransfers, ...after.transfers.filter((transfer) => transfer.txHash === second.hash)];
    const report = reconcile(demoInvoices, proofTransfers, BigInt(after.asOfMs));
    const settled = report.invoices.find((invoice) => invoice.id === invoices[1]);
    if (settled?.state !== "exact" || settled.transfers.length !== 2) {
      throw new Error("The second genuine payment failed to settle the partial invoice.");
    }
    await writeJsonAtomic("demo-session.json", {
      version: 1, source: "testnet-demo", contractId, asOfMs: after.asOfMs, gap: false,
      invoices: demoInvoices, transfers: proofTransfers,
      proof: { invoiceId: invoices[1], replayEventId: partial.eventId, secondEventId: settled.transfers[1]!.eventId },
      transactions: Object.entries(deployment.receipts).map(([label, receipt]) => ({ label, hash: receipt.hash })),
    });
    console.table(report.invoices.map(({ id, state, amount, received }) => ({ id, state, amount, received })));
    console.table(report.exceptions.map((exception) => exception.kind === "unknown-ID"
      ? { state: exception.kind, id: exception.transfer.invoiceId, amount: exception.transfer.amount }
      : { state: exception.kind, id: exception.invoiceId, amount: exception.amount }));
    console.log("Replay preserved 0.40 USDC. A second genuine transfer settled the invoice at 1.00 USDC.");
    console.log("Contract: https://stellar.expert/explorer/testnet/contract/" + contractId);
    for (const [label, receipt] of Object.entries(deployment.receipts)) console.log(label, txLink(receipt.hash));
    console.log("Replay saved to demo-session.json.");
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runDemo().catch((error: unknown) => {
    console.error("Docket demo:", error instanceof Error ? error.message : "Unexpected failure.");
    process.exitCode = 1;
  });
}
