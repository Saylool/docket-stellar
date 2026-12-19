import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { exportCsv, exportJson, reconcile } from "./index";
import type { Transfer } from "./index";

const invoice = (id: string, dueMs = "200") => ({ id, amount: "100", dueMs, createdMs: "0" });
const transfer = (eventId: string, invoiceId: string | null, amount: string): Transfer => ({
  eventId, invoiceId, amount, ledger: 1, closedMs: "0", from: "payer", txHash: `hash-${eventId}`,
});

describe("reconciliation", () => {
  it("classifies exact, partial, excess, overdue and both unknown-ID cases", () => {
    const report = reconcile(
      [invoice("0"), invoice("1"), invoice("2"), invoice("3", "99")],
      [transfer("a", "0", "100"), transfer("b", "1", "40"), transfer("c", "2", "123"),
        transfer("d", "99", "11"), transfer("e", null, "25")],
      100n,
    );
    expect(report.invoices.map(({ state }) => state)).toEqual(["exact", "partial", "excess", "overdue"]);
    expect(report.exceptions.map(({ kind }) => kind)).toEqual(["unknown-ID", "unknown-ID", "partial", "excess", "overdue"]);
    expect(report.totals).toEqual({ credited: "263", unknown: "36", transferred: "299" });
    const csv = exportCsv(report);
    expect(csv).toContain('"event_ids","tx_hashes","reason"');
    expect(csv).toContain('"1","partial","100","40","200","b","hash-b",""');
    expect(csv).toContain('"99","unknown-ID","","11","","d","hash-d","unregistered-ID"');
    expect(JSON.parse(exportJson(report))).toEqual(report);
  });

  it.each(["=", "+", "-", "@"])("prefixes formula-like CSV cells starting with %s with an apostrophe", (prefix) => {
    const matched = { ...transfer(prefix + "1+1", "1", "100"), txHash: prefix + "2+2" };
    const unmatched = { ...transfer(prefix + "3+3", "99", "10"), txHash: prefix + "4+4" };
    const rows = exportCsv(reconcile([invoice("1")], [matched, unmatched], 100n)).split("\r\n");

    expect(rows).toContain(`"1","exact","100","100","200","'${prefix}1+1","'${prefix}2+2",""`);
    expect(rows).toContain(`"99","unknown-ID","","10","","'${prefix}3+3","'${prefix}4+4","unregistered-ID"`);
  });

  it("keeps the due boundary inclusive and omits unpaid current invoices from the queue", () => {
    const current = reconcile([invoice("1")], [], 200n);
    expect(current).toMatchObject({
      invoices: [{ state: "unpaid", remaining: "100" }], exceptions: [],
    });
    expect(exportCsv(current)).toContain('"1","unpaid","100","0","200","","",""');
    expect(reconcile([invoice("1")], [], 201n).exceptions).toEqual([
      { kind: "overdue", invoiceId: "1", amount: "100" },
    ]);
  });

  it("keeps a partially paid invoice current through the exact due time", () => {
    const invoices = [invoice("1")];
    const payments = [transfer("first", "1", "40")];
    expect(reconcile(invoices, payments, 200n).exceptions).toEqual([
      { kind: "partial", invoiceId: "1", amount: "60" },
    ]);
    expect(reconcile(invoices, payments, 201n).exceptions).toEqual([
      { kind: "overdue", invoiceId: "1", amount: "60" },
    ]);
  });

  it("replaces the partial exception with excess when another payment overfills the same invoice", () => {
    const id = "18446744073709551615";
    const first = transfer("first", id, "40");
    const second = transfer("second", id, "80");
    expect(reconcile([invoice(id)], [first], 0n).exceptions).toEqual([
      { kind: "partial", invoiceId: id, amount: "60" },
    ]);
    const report = reconcile([invoice(id)], [first, second, first], 0n);
    expect(report.invoices).toMatchObject([
      { id, state: "excess", received: "120", remaining: "0", excess: "20", transfers: [first, second] },
    ]);
    expect(report.exceptions).toEqual([{ kind: "excess", invoiceId: id, amount: "20" }]);
    expect(report.totals).toEqual({ credited: "120", unknown: "0", transferred: "120" });
  });

  it("exports an empty reconciliation as CSV headers and a JSON report with zero totals", () => {
    const report = reconcile([], [], 200n);
    expect(exportCsv(report)).toBe(
      '"invoice_id","state","expected_base_units","received_base_units","due_ms","event_ids","tx_hashes","reason"\r\n',
    );
    expect(JSON.parse(exportJson(report))).toEqual({
      invoices: [], exceptions: [], totals: { credited: "0", unknown: "0", transferred: "0" },
    });
  });

  it("ignores zero-value events from existing snapshots", () => {
    const invoices = [invoice("1")];
    expect(reconcile(invoices, [transfer("a", "1", "0"), transfer("b", null, "0")], 0n))
      .toEqual(reconcile(invoices, [], 0n));
  });

  it("ignores replay but a second genuine event moves partial to exact", () => {
    const first = transfer("event-1", "0", "40");
    const second = transfer("event-2", "0", "60");
    expect(reconcile([invoice("0")], [first, first], 0n).invoices[0]?.received).toBe("40");
    expect(reconcile([invoice("0")], [first, first, second], 0n).invoices[0]).toMatchObject({
      received: "100", state: "exact", transfers: [first, second],
    });
  });

  const ledger = fc.array(fc.record({
    target: fc.constantFrom("0", "1", "18446744073709551615", null),
    amount: fc.bigInt({ min: 0n, max: (1n << 127n) - 1n }),
  }), { maxLength: 100 });
  const invoices = [invoice("0"), invoice("1")];

  it("is invariant under replay of any prefix of distinct events", () => {
    fc.assert(fc.property(ledger, fc.nat(100), (rows, length) => {
      const events = rows.map((row, index) => transfer(String(index), row.target, String(row.amount)));
      expect(reconcile(invoices, [...events, ...events.slice(0, length)], 0n))
        .toEqual(reconcile(invoices, events, 0n));
    }), { numRuns: 200 });
  });

  it("conserves base units across matched and unmatched events", () => {
    fc.assert(fc.property(ledger, (rows) => {
      const events = rows.map((row, index) => transfer(String(index), row.target, String(row.amount)));
      const result = reconcile(invoices, events, 0n);
      const received = result.invoices.reduce((sum, entry) => sum + BigInt(entry.received), 0n);
      const unmatched = result.exceptions.reduce((sum, entry) => {
        return entry.kind === "unknown-ID" ? sum + BigInt(entry.transfer.amount) : sum;
      }, 0n);
      expect(received + unmatched).toBe(rows.reduce((sum, row) => sum + row.amount, 0n));
    }), { numRuns: 200 });
  });
});
