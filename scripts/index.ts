import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { rpc } from "@stellar/stellar-sdk";
import { TESTNET_RPC } from "@docket/sdk";
import { Indexer } from "@docket/indexer";
import { readDeployment } from "./journal";
import { storeFile } from "./stellar";

export async function runIndexer(): Promise<void> {
  const deployment = await readDeployment();
  const contractId = process.env.DOCKET_CONTRACT_ID ?? deployment?.contractId;
  const startLedger = Number(process.env.DOCKET_START_LEDGER ?? deployment?.startLedger);
  if (!contractId || !Number.isInteger(startLedger)) {
    throw new Error("Set DOCKET_CONTRACT_ID and DOCKET_START_LEDGER, or run the testnet demo first.");
  }
  const indexer = new Indexer(new rpc.Server(TESTNET_RPC, { timeout: 15_000 }), storeFile, contractId, startLedger);
  for (;;) {
    try {
      const { store, caughtUp, waitingForLedger } = await indexer.poll();
      console.log(`Next ledger ${store.nextLedger}${store.cursor ? " (partial)" : ""} · ${store.transfers.length} transfers${store.gap ? " · HISTORY GAP" : ""}`);
      if (caughtUp || waitingForLedger) await delay(5_000);
    } catch (error) {
      console.error("Index poll failed:", error instanceof Error ? error.message : "Unexpected failure.");
      await delay(5_000);
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runIndexer().catch((error: unknown) => {
    console.error("Docket index:", error instanceof Error ? error.message : "Unexpected failure.");
    process.exitCode = 1;
  });
}
