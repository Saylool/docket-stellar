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
const RPC_SCAN_LIMIT = 10_000;

type PollResult = { store: Store; caughtUp: boolean; waitingForLedger?: true };

function completedWindow(page: rpc.Api.GetEventsResponse, startLedger: number): number | undefined {
  const lastEvent = page.events.at(-1);
  // RPC returns the last event's ID when an event/byte limit cuts the scan short.
  if (lastEvent && (page.cursor === lastEvent.id || page.events.length >= PAGE_LIMIT)) return undefined;

  // Older RPC cursor formats include the scan window's final ledger in a TOID.
  // The exact sentinel event index does not affect how far the scan reached.
  const toid = /^(\d{19})-\d+$/.exec(page.cursor)?.[1];
  if (toid) return Number(BigInt(toid) >> 32n);

  // An empty page has no event/byte limit to resume from. Respect the RPC's
  // maximum scan window because the server tip may be far beyond this page.
  if (!lastEvent) return Math.min(page.latestLedger, startLedger + RPC_SCAN_LIMIT - 1);
  return undefined;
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
    const end = completedWindow(page, store.nextLedger);
    const ledger = end ?? page.events.at(-1)?.ledger ?? store.nextLedger;
    if (page.oldestLedger > store.nextLedger || ledger < store.nextLedger ||
        ledger > page.latestLedger || (end === undefined && (!page.cursor || page.cursor === store.cursor))) {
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
    store.cursor = end === undefined ? page.cursor : null;
    store.nextLedger = end === undefined ? ledger : end + 1;
    const caughtUp = end === page.latestLedger;
    if (caughtUp) store.asOfMs = (BigInt(page.latestLedgerCloseTime) * 1_000n).toString();
    // Commit event rows and the cursor together. A crash leaves either page
    // intact. Dedupe by event ID on any repeat page after a restart.
    await writeJsonAtomic(this.file, store);
    return { store, caughtUp };
  }
}
