import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import type { rpc } from "@stellar/stellar-sdk";
import lockfile from "proper-lockfile";
import { decodeEvent, docketFilters } from "./events";
import { readStore, writeJsonAtomic } from "./store";
import type { Store } from "./store";

export { decodeEvent } from "./events";
export { readStore, writeJsonAtomic } from "./store";
export type { Store } from "./store";

const PAGE_LIMIT = 100;
const MAX_REPLICA_LAG = 5;

type PollResult = { store: Store; caughtUp: boolean; waitingForLedger?: true };

function cursorPosition(cursor: string): { ledger: number; endOfLedger: boolean } {
  // Stellar RPC uses an event ID (TOID + event index) for a partial page.
  // A completed scan window uses a synthetic max cursor for its last ledger,
  // even when the next scan window starts well before latestLedger.
  const match = /^(\d{19})-(\d{10})$/.exec(cursor);
  if (!match?.[1]) throw new Error("Unexpected Stellar RPC cursor.");
  const toid = BigInt(match[1]);
  const endOfLedger = (toid & 0xffffffffn) === 0xffffffffn && match[2] === "4294967295";
  return { ledger: Number(toid >> 32n), endOfLedger };
}

export class Indexer {
  constructor(
    readonly server: Pick<rpc.Server, "getHealth" | "getEvents">,
    readonly file: string,
    readonly contractId: string,
    readonly startLedger: number,
  ) {
    if (!StrKey.isValidContract(contractId)) throw new Error("Expected a merchant C-address.");
    if (!Number.isInteger(startLedger) || startLedger < 1) throw new Error("Expected a positive start ledger.");
  }

  async poll(): Promise<PollResult> {
    await mkdir(dirname(this.file), { recursive: true });
    const release = await lockfile.lock(this.file, { realpath: false, retries: 0 });
    try {
      return await this.pollLocked();
    } finally {
      await release();
    }
  }

  private async pollLocked(): Promise<PollResult> {
    const store = await readStore(this.file) ?? {
      version: 1, source: "testnet-index", contractId: this.contractId,
      startLedger: this.startLedger, nextLedger: this.startLedger, cursor: null,
      gap: false, missingRanges: [], asOfMs: "0", invoices: [], transfers: [],
    };
    if (store.contractId !== this.contractId || store.startLedger !== this.startLedger) {
      throw new Error("Index store belongs to another deployment or start ledger.");
    }

    const health = await this.server.getHealth();
    if (store.nextLedger < health.oldestLedger) {
      store.gap = true;
      store.missingRanges.push({ from: store.nextLedger, through: health.oldestLedger - 1 });
      store.nextLedger = health.oldestLedger;
      store.cursor = null;
    }
    if (store.nextLedger > health.latestLedger + 1) {
      if (store.nextLedger <= health.latestLedger + MAX_REPLICA_LAG) {
        return { store, caughtUp: false, waitingForLedger: true };
      }
      throw new Error("RPC ledger is behind the index checkpoint. Check for a testnet reset.");
    }
    if (store.nextLedger === health.latestLedger + 1) return { store, caughtUp: true };

    const filters = docketFilters(this.contractId);
    const page = await this.server.getEvents(store.cursor
      ? { filters, cursor: store.cursor, limit: PAGE_LIMIT }
      : { filters, startLedger: store.nextLedger, limit: PAGE_LIMIT });
    const { ledger, endOfLedger } = cursorPosition(page.cursor);
    if (page.oldestLedger > store.nextLedger || ledger < store.nextLedger ||
        ledger > page.latestLedger || page.cursor === store.cursor) {
      throw new Error("RPC scan did not cover the expected range. Retry from the saved checkpoint.");
    }

    const invoices = new Map(store.invoices.map((invoice) => [invoice.id, invoice]));
    const transfers = new Map(store.transfers.map((transfer) => [transfer.eventId, transfer]));
    for (const event of page.events) {
      const decoded = decodeEvent(event, this.contractId);
      if (decoded?.kind === "invoice" && !invoices.has(decoded.data.id)) invoices.set(decoded.data.id, decoded.data);
      if (decoded?.kind === "transfer" && !transfers.has(decoded.data.eventId)) transfers.set(decoded.data.eventId, decoded.data);
    }
    store.invoices = [...invoices.values()];
    store.transfers = [...transfers.values()];
    store.cursor = endOfLedger ? null : page.cursor;
    store.nextLedger = endOfLedger ? ledger + 1 : ledger;
    const caughtUp = endOfLedger && ledger === page.latestLedger;
    if (caughtUp) store.asOfMs = (BigInt(page.latestLedgerCloseTime) * 1_000n).toString();
    // Commit event rows and the cursor together. A crash leaves either page
    // intact. Dedupe by event ID on any repeat page after a restart.
    await writeJsonAtomic(this.file, store);
    return { store, caughtUp };
  }
}
