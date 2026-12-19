import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { rpc } from "@stellar/stellar-sdk";
import { reconcile } from "@docket/reconcile";
import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "../fixtures/p30-events.json";
import { Indexer, decodeEvent, readStore } from "./index";

const { merchant, payer } = fixture;
const events = fixture.events.map((event): rpc.Api.EventResponse => ({
  ...event,
  type: "contract",
  contractId: new Contract(event.contractId),
  topic: event.topic.map((topic) => xdr.ScVal.fromXDR(topic, "base64")),
  value: xdr.ScVal.fromXDR(event.value, "base64"),
}));
const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function file() {
  const directory = await mkdtemp(join(tmpdir(), "docket-index-"));
  temporary.push(directory);
  return join(directory, "store.json");
}

function endCursor(ledger: number) {
  return (((BigInt(ledger) << 32n) | 0xffffffffn).toString().padStart(19, "0")) + "-4294967295";
}

function mockRpc(oldestLedger = 90, latestLedger = 110) {
  const retention = { oldestLedger, latestLedger, latestLedgerCloseTime: "1797264900", oldestLedgerCloseTime: "1797264800" };
  const getHealth = vi.fn(async () => ({ status: "healthy" as const, ledgerRetentionWindow: 200, ...retention }));
  const getEvents = vi.fn<rpc.Server["getEvents"]>();
  const page = (rows: rpc.Api.EventResponse[], cursor: string): rpc.Api.GetEventsResponse => ({
    ...retention, events: rows, cursor,
  });
  return { getHealth, getEvents, page };
}

describe("Protocol 30 synthetic XDR fixtures", () => {
  it("decodes invoice creation, full u64 and the distinct ID zero", () => {
    expect(decodeEvent(events[0]!, merchant)).toEqual({
      kind: "invoice", data: { id: "18446744073709551615", amount: "100", createdMs: "1797264900000", dueMs: "1797268500000" },
    });
    expect(decodeEvent(events[1]!, merchant)).toMatchObject({
      kind: "transfer", data: { invoiceId: "18446744073709551615", amount: "40", from: payer, ledger: 100 },
    });
    expect(decodeEvent(events[6]!, merchant)).toMatchObject({ kind: "transfer", data: { invoiceId: "0", amount: "9" } });
  });

  it("queues a plain deposit and ignores self-transfers, mint, failed calls and other destinations", () => {
    expect(decodeEvent(events[3]!, merchant)).toMatchObject({ kind: "transfer", data: { invoiceId: null, amount: "25" } });
    expect(decodeEvent(events[4]!, merchant)).toBeNull();
    expect(decodeEvent(events[5]!, merchant)).toBeNull();
    expect(decodeEvent({ ...events[1]!, inSuccessfulContractCall: false }, merchant)).toBeNull();
    expect(decodeEvent(events[1]!, events[1]!.contractId!.contractId())).toBeNull();
  });

  it.each([
    nativeToScVal("0", { type: "string" }),
    nativeToScVal("18446744073709551616".repeat(64), { type: "string" }),
    nativeToScVal(2n ** 64n, { type: "u128" }),
    nativeToScVal(-1n, { type: "i64" }),
    nativeToScVal(new Uint8Array(32)),
    undefined,
  ])("queues a transfer map without a u64 ID (%#)", (muxedId) => {
    const fields = [new xdr.ScMapEntry({
      key: nativeToScVal("amount", { type: "symbol" }), val: nativeToScVal(40n, { type: "i128" }),
    })];
    if (muxedId) fields.push(new xdr.ScMapEntry({
      key: nativeToScVal("to_muxed_id", { type: "symbol" }), val: muxedId,
    }));
    expect(decodeEvent({ ...events[1]!, value: xdr.ScVal.scvMap(fields) }, merchant))
      .toMatchObject({ kind: "transfer", data: { invoiceId: null, amount: "40" } });
  });

  it("ignores zero-value deposits with or without a muxed ID", () => {
    const zero = nativeToScVal(0n, { type: "i128" });
    const fields = [
      new xdr.ScMapEntry({ key: nativeToScVal("amount", { type: "symbol" }), val: zero }),
      new xdr.ScMapEntry({ key: nativeToScVal("to_muxed_id", { type: "symbol" }), val: nativeToScVal(0n, { type: "u64" }) }),
    ];
    expect(decodeEvent({ ...events[1]!, value: xdr.ScVal.scvMap(fields) }, merchant)).toBeNull();
    expect(decodeEvent({ ...events[3]!, value: zero }, merchant)).toBeNull();
  });

  it("ignores another asset even when its transfer is indistinguishable by topics and amount", () => {
    const usdcTransfer = events[1]!;
    const otherAsset = events[0]!.contractId;
    expect(decodeEvent({ ...usdcTransfer, contractId: otherAsset }, merchant)).toBeNull();
  });
});

describe("persistent indexer", () => {
  it("waits for a slightly behind replica without changing the checkpoint", async () => {
    const storeFile = await file();
    const server = mockRpc();
    server.getEvents.mockResolvedValueOnce(server.page([], endCursor(110)));
    const { store } = await new Indexer(server, storeFile, merchant, 95).poll();
    const behind = mockRpc(90, 109);
    expect(await new Indexer(behind, storeFile, merchant, 95).poll()).toEqual({
      store, caughtUp: false, waitingForLedger: true,
    });
    expect(behind.getEvents).not.toHaveBeenCalled();
    expect(await readStore(storeFile)).toEqual(store);
    await expect(new Indexer(mockRpc(90, 105), storeFile, merchant, 95).poll()).rejects.toThrow("testnet reset");
  });

  it("restarts mid-ledger, ignores a replay, and counts the second payment once", async () => {
    const storeFile = await file();
    const server = mockRpc();
    server.getEvents.mockResolvedValueOnce(server.page([events[0]!, events[1]!], events[1]!.id));
    const { store: first } = await new Indexer(server, storeFile, merchant, 95).poll();
    expect(first.nextLedger).toBe(100);
    expect(first.cursor).toBe(events[1]!.id);
    const filters = server.getEvents.mock.calls[0]?.[0].filters;
    expect(filters?.[0]?.topics?.[0]?.slice(1)).toEqual(["*", fixture.events[1]?.topic[2], "**"]);
    expect(reconcile(first.invoices, first.transfers, 0n).invoices[0]?.state).toBe("partial");

    server.getEvents.mockResolvedValueOnce(server.page(events.slice(0, 4), endCursor(110)));
    const { store: second, caughtUp } = await new Indexer(server, storeFile, merchant, 95).poll();
    expect(caughtUp).toBe(true);
    expect(server.getEvents.mock.lastCall?.[0]).toMatchObject({ cursor: events[1]!.id });
    expect(second.nextLedger).toBe(111);
    expect(second.invoices).toEqual(first.invoices);
    expect(second.transfers).toHaveLength(3);
    expect(reconcile(second.invoices, second.transfers, 0n)).toMatchObject({
      invoices: [{ state: "exact", received: "100" }], totals: { unknown: "25" },
    });
    expect(await readStore(storeFile)).toEqual(second);
  });

  it("advances empty pages only through the cursor's scan window", async () => {
    const storeFile = await file();
    const server = mockRpc();
    server.getEvents.mockResolvedValueOnce(server.page([], endCursor(100)));
    const first = await new Indexer(server, storeFile, merchant, 95).poll();
    expect(first).toMatchObject({ caughtUp: false, store: { nextLedger: 101, cursor: null, gap: false } });
    server.getEvents.mockResolvedValueOnce(server.page([], endCursor(110)));
    expect((await new Indexer(server, storeFile, merchant, 95).poll()).caughtUp).toBe(true);
    expect(server.getEvents.mock.lastCall?.[0]).toMatchObject({ startLedger: 101 });
  });

  it.each([endCursor(110).replace(/5$/, "4"), "opaque-tip-cursor"])(
    "finishes an empty page at the tip with a different cursor format (%s)", async (cursor) => {
      const storeFile = await file();
      const server = mockRpc();
      server.getEvents.mockResolvedValueOnce(server.page([], cursor));
      expect(await new Indexer(server, storeFile, merchant, 110).poll()).toMatchObject({
        caughtUp: true, store: { nextLedger: 111, cursor: null, asOfMs: "1797264900000" },
      });
    },
  );

  it("bounds an opaque empty page to the RPC scan window", async () => {
    const server = mockRpc(90, 20_000);
    server.getEvents.mockResolvedValueOnce(server.page([], "opaque-scan-window"));
    expect(await new Indexer(server, await file(), merchant, 95).poll()).toMatchObject({
      caughtUp: false, store: { nextLedger: 10_095, cursor: null },
    });
  });

  it("flags a durable retention gap from a stale persisted cursor", async () => {
    const storeFile = await file();
    const before = mockRpc();
    before.getEvents.mockResolvedValueOnce(before.page(events.slice(0, 2), events[1]!.id));
    const { store: checkpoint } = await new Indexer(before, storeFile, merchant, 95).poll();
    const after = mockRpc(105, 120);
    before.getEvents.mockResolvedValueOnce(after.page([], endCursor(120)));
    await expect(new Indexer(before, storeFile, merchant, 95).poll()).rejects.toThrow("expected range");
    expect(await readStore(storeFile)).toEqual(checkpoint);

    after.getEvents.mockResolvedValueOnce(after.page([], endCursor(120)));
    const { store } = await new Indexer(after, storeFile, merchant, 95).poll();
    expect(store).toMatchObject({ gap: true, missingRanges: [{ from: 100, through: 104 }], nextLedger: 121 });
    expect(store.transfers).toHaveLength(1);
    expect(after.getEvents.mock.lastCall?.[0]).toMatchObject({ startLedger: 105 });
    expect(await readStore(storeFile)).toEqual(store);

    const next = mockRpc(106, 122);
    const retainedTransfer = { ...events[2]!, ledger: 122 };
    next.getEvents.mockResolvedValueOnce(next.page([retainedTransfer], endCursor(122)));
    const recovered = await new Indexer(next, storeFile, merchant, 95).poll();
    expect(next.getEvents.mock.lastCall?.[0]).toMatchObject({ startLedger: 121 });
    expect(recovered).toMatchObject({
      caughtUp: true,
      store: { nextLedger: 123, cursor: null, gap: true, missingRanges: [{ from: 100, through: 104 }] },
    });
    expect(recovered.store.transfers.map(({ eventId }) => eventId)).toEqual([events[1]!.id, retainedTransfer.id]);
    expect(await readStore(storeFile)).toEqual(recovered.store);
  });

  it("keeps the old cursor and rows if a matching event cannot be decoded", async () => {
    const storeFile = await file();
    const server = mockRpc();
    server.getEvents.mockResolvedValueOnce(server.page(events.slice(0, 2), events[1]!.id));
    const { store } = await new Indexer(server, storeFile, merchant, 95).poll();
    const bad = { ...events[2]!, value: nativeToScVal("wrong", { type: "string" }) };
    server.getEvents.mockResolvedValueOnce(server.page([bad], endCursor(110)));
    await expect(new Indexer(server, storeFile, merchant, 95).poll()).rejects.toThrow("SCV_I128");
    expect(await readStore(storeFile)).toEqual(store);
  });
});
