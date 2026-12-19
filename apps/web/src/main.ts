/// <reference types="vite/client" />

import { encodeWAddress } from "@docket/sdk";
import { exportCsv, exportJson, reconcile } from "@docket/reconcile";
import type { Exception, Invoice, Report, Transfer } from "@docket/reconcile";
import "./style.css";

interface Snapshot {
  version: 1;
  source: "testnet-index" | "testnet-demo" | "fixture";
  contractId: string;
  asOfMs: string;
  nextLedger?: number;
  gap: boolean;
  missingRanges?: { from: number; through: number }[];
  invoices: Invoice[];
  transfers: Transfer[];
  proof?: { invoiceId: string; replayEventId: string; secondEventId: string };
  transactions?: { label: string; hash: string }[];
}

const app = document.querySelector<HTMLElement>("#app")!;
const sampleReplay = "demo-fixture.json";
const recordedReplay = "demo-session.json";
const replayParam = new URLSearchParams(window.location.search).get("replay");
const replay = replayParam === recordedReplay || replayParam === sampleReplay;
const dataFile = replay ? replayParam : "docket-store.json";
const activeLink = document.querySelector(replay ? "#replay-link" : "#operator-link");
activeLink?.setAttribute("aria-current", "page");
const replaySwitch = replayParam === sampleReplay
  ? anchor("Open recorded testnet replay", "?replay=" + recordedReplay)
  : anchor("Open sample replay", "?replay=" + sampleReplay);
replaySwitch.hidden = replayParam === sampleReplay;
let phase = 0;
let current: Snapshot | undefined;
let errorMessage = "";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function anchor(text: string, href: string, className = "", external = false): HTMLAnchorElement {
  const link = el("a", className, text);
  link.href = href;
  if (external) {
    link.rel = "noopener noreferrer";
    link.target = "_blank";
  }
  return link;
}

function button(text: string, className: string, action: () => void): HTMLButtonElement {
  const control = el("button", className, text);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}

function usdc(value: string): string {
  const amount = BigInt(value);
  const whole = (amount / 10_000_000n).toLocaleString("en-US");
  const fraction = (amount % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "").padEnd(2, "0");
  return whole + "." + fraction;
}

function date(value: string): string {
  const instant = new Date(Number(value));
  if (!Number.isFinite(instant.getTime())) return "Outside calendar range";
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium", timeStyle: "short", timeZone: "UTC",
  }).format(instant) + " UTC";
}

function txLink(hash: string): string {
  return "https://stellar.expert/explorer/testnet/tx/" + hash;
}

function download(report: Report, format: "csv" | "json"): void {
  const blob = new Blob([format === "csv" ? exportCsv(report) : exportJson(report)], {
    type: format === "csv" ? "text/csv;charset=utf-8" : "application/json",
  });
  const href = URL.createObjectURL(blob);
  const link = anchor("Download", href);
  link.download = "docket-reconciliation." + format;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1_000);
}

function phaseTransfers(data: Snapshot): Transfer[] {
  if (!data.proof || phase === 2) return data.transfers;
  const transfers = data.transfers.filter(({ eventId }) => eventId !== data.proof?.secondEventId);
  const repeated = transfers.find(({ eventId }) => eventId === data.proof?.replayEventId);
  if (phase === 1 && repeated) transfers.push(repeated);
  return transfers;
}

function summary(data: Snapshot, report: Report): HTMLElement {
  const cards = el("div", "metrics");
  for (const [label, value, hint] of [
    ["Received", usdc(report.totals.transferred), "USDC received in indexed transfers"],
    ["Matched", usdc(report.totals.credited), "USDC linked to invoices"],
    ["Unmatched", usdc(report.totals.unknown), "USDC awaiting review"],
    ["Invoices", String(data.invoices.length), `${report.invoices.filter(({ state }) => state === "exact").length} settled exactly`],
  ] as const) {
    const card = el("section", "metric");
    card.append(el("h2", "", label), el("strong", "", value), el("p", "muted", hint));
    cards.append(card);
  }
  return cards;
}

function replayControls(data: Snapshot, report: Report): HTMLElement {
  const section = el("section", "panel replay-control");
  const proof = data.proof;
  if (!proof) return section;
  const tabs = el("div", "steps");
  for (const [index, label] of ["Initial payments", "Replay one event", "Second genuine payment"].entries()) {
    const step = button(label, "step", () => {
      phase = index;
      render();
      document.querySelector<HTMLButtonElement>('.step[aria-pressed="true"]')?.focus();
    });
    step.setAttribute("aria-pressed", String(index === phase));
    tabs.append(step);
  }
  const invoice = report.invoices.find(({ id }) => id === proof.invoiceId);
  const explanation = [
    "The first transfer leaves this invoice partially paid.",
    "The replay feeds the same event ID to reconciliation again. The amount and transfer count stay the same.",
    "A distinct event ID brings the same invoice to the expected amount.",
  ][phase]!;
  section.append(el("h2", "", "Payment replay"), tabs, el("p", "", explanation));
  if (invoice) {
    const result = el("p", "proof", `${usdc(invoice.received)} of ${usdc(invoice.amount)} USDC · ${invoice.transfers.length} unique payment${invoice.transfers.length === 1 ? "" : "s"}`);
    result.setAttribute("aria-live", "polite");
    section.append(result);
  }
  return section;
}

function invoiceTable(data: Snapshot, report: Report): HTMLElement {
  const panel = el("section", "panel");
  const heading = el("div", "panel-heading");
  heading.append(el("h2", "", "Invoices"), el("span", "count", String(report.invoices.length)));
  panel.append(heading);
  if (!report.invoices.length) {
    panel.append(el("p", "panel-empty muted", "No invoice events indexed yet."));
    return panel;
  }

  const table = el("table");
  const caption = el("caption", "sr-only", "Invoice reconciliation in USDC");
  const titles = el("tr");
  for (const title of ["Invoice ID", "State", "Expected", "Received", "Due (UTC)", "Payment events"]) {
    const column = el("th", "", title);
    column.scope = "col";
    titles.append(column);
  }
  const head = el("thead");
  head.append(titles);
  const body = el("tbody");
  for (const invoice of report.invoices) {
    const row = el("tr");
    const id = el("th");
    id.scope = "row";
    id.append(el("span", "mono", "#" + invoice.id));
    const address = encodeWAddress(data.contractId, invoice.id);
    const preview = el("code", "invoice-address", `${address.slice(0, 10)}…${address.slice(-6)}`);
    preview.title = address;
    const copy = button("Copy W-address", "link-button", async () => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(address);
          copy.textContent = "Copied";
          return;
        }
      } catch {
        // The browser may deny clipboard access even when it exposes the API.
      }
      preview.className = "copy-fallback";
      preview.textContent = address;
      copy.remove();
    });
    id.append(preview, copy);
    const status = el("td");
    status.append(el("span", "state " + invoice.state, invoice.state));
    const events = el("td", "payment-links");
    if (!invoice.transfers.length) events.textContent = "—";
    for (const [index, transfer] of invoice.transfers.entries()) {
      const label = "Payment " + (index + 1);
      events.append(data.source === "fixture" ? el("span", "muted", label) : anchor(label, txLink(transfer.txHash), "", true));
    }
    row.append(id, status, el("td", "amount", usdc(invoice.amount)), el("td", "amount", usdc(invoice.received)),
      el("td", "due", date(invoice.dueMs).replace(/ UTC$/, "")), events);
    body.append(row);
  }
  table.append(caption, head, body);
  const scroll = el("div", "table-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", "Scrollable invoice table");
  scroll.append(table);
  panel.append(scroll);
  return panel;
}

function exceptionItem(exception: Exception, data: Snapshot): HTMLElement {
  const item = el("li", "exception");
  if (exception.kind === "unknown-ID") {
    const { transfer } = exception;
    const label = exception.reason === "missing-ID" ? "Missing invoice ID" : "Unknown invoice ID";
    item.append(el("strong", "", label), el("p", "muted", `${usdc(transfer.amount)} USDC · ${transfer.invoiceId === null ? "No W-address invoice ID" : "#" + transfer.invoiceId}`));
    if (data.source !== "fixture") item.append(anchor("View transfer ↗", txLink(transfer.txHash), "", true));
  } else {
    const title = { overdue: "Overdue", partial: "Partial payment", excess: "Excess payment" }[exception.kind];
    item.append(el("strong", "", title), el("p", "muted",
      `#${exception.invoiceId} · ${usdc(exception.amount)} USDC ${exception.kind === "excess" ? "over" : "due"}`));
  }
  return item;
}

function exceptionQueue(data: Snapshot, report: Report): HTMLElement {
  const panel = el("section", "panel");
  const heading = el("div", "panel-heading");
  heading.append(el("h2", "", "Exception queue"), el("span", "count", String(report.exceptions.length)));
  panel.append(heading);
  if (!report.exceptions.length) panel.append(el("p", "panel-empty muted", "No exceptions in this snapshot."));
  else {
    const list = el("ul", "exceptions");
    for (const exception of report.exceptions) list.append(exceptionItem(exception, data));
    panel.append(list);
  }
  return panel;
}

function transactionList(data: Snapshot): HTMLElement {
  const details = el("details", "panel transactions");
  details.append(el("summary", "", "Demo transactions"));
  const links = el("div", "transaction-links");
  for (const tx of data.transactions ?? []) links.append(anchor(tx.label, txLink(tx.hash), "", true));
  details.append(links);
  return details;
}

function render(): void {
  app.setAttribute("aria-busy", String(!current && !errorMessage));
  const header = el("div", "page-heading");
  const title = el("div");
  title.append(el("h1", "", "USDC reconciliation"));
  const mode = current?.source === "fixture" ? "Sample data" : replay ? "Testnet replay" : "Stellar testnet";
  const contract = el("div", "context");
  contract.append(el("span", "mode", mode));
  if (current && current.source !== "fixture") {
    const c = current.contractId;
    contract.append(anchor(c.slice(0, 6) + "…" + c.slice(-6), "https://stellar.expert/explorer/testnet/contract/" + c, "mono", true));
  }
  if (current && replay) contract.append(replaySwitch);
  title.append(contract);
  title.append(el("p", "disclosure muted", "Testnet only · Unaudited · Independent project, not affiliated with or endorsed by the Stellar Development Foundation."));
  header.append(title);
  app.replaceChildren(header);

  if (!current) {
    const empty = el("section", "panel empty");
    empty.append(el("h2", "", errorMessage || "Loading records"));
    if (errorMessage) {
      empty.append(
        el("p", "muted", replay ? "A recorded session becomes available after the testnet demo completes." : "Start the indexer or run the testnet demo to load this workspace."),
        anchor("Open sample replay", "?replay=" + sampleReplay, "action primary"),
      );
    }
    app.append(empty);
    return;
  }

  const data = current;
  const report = reconcile(data.invoices, phaseTransfers(data), BigInt(data.asOfMs));
  const actions = el("div", "actions");
  actions.append(button("CSV", "action", () => download(report, "csv")), button("JSON", "action", () => download(report, "json")));
  header.append(actions);
  if (data.gap) {
    const ranges = data.missingRanges?.map(({ from, through }) => `${from}–${through}`).join(", ");
    const warning = el("p", "banner", `RPC history gap${ranges ? " · ledgers " + ranges : ""}. Invoice and transfer totals may be incomplete.`);
    warning.setAttribute("role", "status");
    app.append(warning);
  }
  if (errorMessage) app.append(el("p", "banner", errorMessage + " Showing the last loaded snapshot."));
  if (data.asOfMs === "0") app.append(el("p", "banner", "Index catching up. Totals reflect the pages loaded so far."));
  app.append(summary(data, report));
  if (replay && data.proof) app.append(replayControls(data, report));
  const columns = el("div", "columns");
  columns.append(invoiceTable(data, report), exceptionQueue(data, report));
  app.append(columns);
  if (data.transactions?.length) app.append(transactionList(data));
  const note = data.asOfMs === "0" ? "" : "Ledger time " + date(data.asOfMs);
  if (note) app.append(el("p", "timestamp muted", note));
}

async function update(): Promise<void> {
  const previous = current;
  try {
    if (replayParam && !replay) throw new Error("Replay file unavailable");
    const response = await fetch(new URL(dataFile, window.location.href), {
      cache: "no-store", headers: { Accept: "application/json" },
    });
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
      throw new Error(replay ? "Recorded replay unavailable" : "No index snapshot yet");
    }
    const data = await response.json() as Snapshot;
    if (data.version !== 1 || !Array.isArray(data.invoices) || !Array.isArray(data.transfers)) {
      throw new Error("Snapshot format unavailable");
    }
    const unchanged = !errorMessage && JSON.stringify(data) === JSON.stringify(current);
    current = data;
    errorMessage = "";
    if (!unchanged) render();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Snapshot unavailable";
    if (message !== errorMessage) {
      errorMessage = message;
      current = previous;
      render();
    }
  } finally {
    if (!replayParam && import.meta.env.DEV) setTimeout(() => void update(), 5_000);
  }
}

render();
void update();
if (replayParam === sampleReplay) {
  void fetch(new URL(recordedReplay, window.location.href), {
    method: "HEAD", cache: "no-store", headers: { Accept: "application/json" },
  }).then((response) => {
    if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
      replaySwitch.hidden = false;
    }
  }).catch(() => {
    // The sample is usable when the optional recording is unavailable.
  });
}
