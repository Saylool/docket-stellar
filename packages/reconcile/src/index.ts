export interface Invoice {
  id: string;
  amount: string;
  dueMs: string;
  createdMs: string;
}

export interface Transfer {
  eventId: string;
  invoiceId: string | null;
  amount: string;
  ledger: number;
  closedMs: string;
  from: string;
  txHash: string;
}

export type InvoiceState = "unpaid" | "exact" | "partial" | "excess" | "overdue";

export interface InvoiceResult extends Invoice {
  state: InvoiceState;
  received: string;
  remaining: string;
  excess: string;
  transfers: Transfer[];
}

export type Exception =
  | { kind: "unknown-ID"; reason: "missing-ID" | "unregistered-ID"; transfer: Transfer }
  | { kind: "partial" | "excess" | "overdue"; invoiceId: string; amount: string };

export interface Report {
  invoices: InvoiceResult[];
  exceptions: Exception[];
  totals: { credited: string; unknown: string; transferred: string };
}

function unsigned(value: string): bigint {
  if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error("Expected a canonical unsigned decimal string.");
  return BigInt(value);
}

function stateFor(received: bigint, expected: bigint, dueMs: bigint, nowMs: bigint): InvoiceState {
  if (received === expected) return "exact";
  if (received > expected) return "excess";
  if (nowMs > dueMs) return "overdue";
  return received === 0n ? "unpaid" : "partial";
}

export function reconcile(
  invoices: readonly Invoice[],
  transfers: readonly Transfer[],
  nowMs: bigint,
): Report {
  const byInvoice = new Map<string, Transfer[]>();
  for (const invoice of invoices) {
    unsigned(invoice.id);
    if (byInvoice.has(invoice.id)) throw new Error("Duplicate invoice ID in reconciliation.");
    byInvoice.set(invoice.id, []);
  }

  const seen = new Set<string>();
  const exceptions: Exception[] = [];
  let credited = 0n;
  let unknown = 0n;
  for (const transfer of transfers) {
    if (seen.has(transfer.eventId)) continue;
    if (!transfer.eventId) throw new Error("Transfer event ID is required.");
    seen.add(transfer.eventId);
    const amount = unsigned(transfer.amount);
    if (amount === 0n) continue; // Older snapshots may already contain zero-value transfers.
    const matching = transfer.invoiceId === null ? undefined : byInvoice.get(transfer.invoiceId);
    if (matching) {
      matching.push(transfer);
      credited += amount;
    } else {
      unknown += amount;
      exceptions.push({
        kind: "unknown-ID",
        reason: transfer.invoiceId === null ? "missing-ID" : "unregistered-ID",
        transfer,
      });
    }
  }

  const results = invoices.map((invoice): InvoiceResult => {
    const matched = byInvoice.get(invoice.id)!;
    const received = matched.reduce((sum, transfer) => sum + BigInt(transfer.amount), 0n);
    const expected = unsigned(invoice.amount);
    if (expected === 0n) throw new Error("Invoice amount must be positive.");
    const state = stateFor(received, expected, unsigned(invoice.dueMs), nowMs);
    const remaining = received < expected ? expected - received : 0n;
    const excess = received > expected ? received - expected : 0n;
    if (state !== "exact" && state !== "unpaid") {
      exceptions.push({ kind: state, invoiceId: invoice.id, amount: (excess || remaining).toString() });
    }
    return {
      ...invoice,
      state,
      received: received.toString(),
      remaining: remaining.toString(),
      excess: excess.toString(),
      transfers: matched,
    };
  });

  return {
    invoices: results,
    exceptions,
    totals: { credited: credited.toString(), unknown: unknown.toString(), transferred: (credited + unknown).toString() },
  };
}

export function exportJson(report: Report): string {
  return JSON.stringify(report, null, 2) + "\n";
}

export function exportCsv(report: Report): string {
  const rows = [["invoice_id", "state", "expected_base_units", "received_base_units", "due_ms", "event_ids", "tx_hashes", "reason"]];
  for (const invoice of report.invoices) {
    rows.push([
      invoice.id, invoice.state, invoice.amount, invoice.received, invoice.dueMs,
      invoice.transfers.map((transfer) => transfer.eventId).join(" "),
      invoice.transfers.map((transfer) => transfer.txHash).join(" "), "",
    ]);
  }
  for (const exception of report.exceptions) {
    if (exception.kind === "unknown-ID") {
      const { transfer } = exception;
      rows.push([transfer.invoiceId ?? "", exception.kind, "", transfer.amount, "", transfer.eventId, transfer.txHash, exception.reason]);
    }
  }
  return rows.map((row) => row.map((value) => {
    const cell = /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
    return '"' + cell.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n") + "\r\n";
}
