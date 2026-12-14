import { Address, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import type { rpc, xdr } from "@stellar/stellar-sdk";
import { USDC_SAC } from "@docket/sdk";
import type { Invoice, Transfer } from "@docket/reconcile";

function symbol(value: string): string {
  return nativeToScVal(value, { type: "symbol" }).toXDR("base64");
}

export function docketFilters(merchant: string): rpc.Api.EventFilter[] {
  const recipient = Address.fromString(merchant).toScVal().toXDR("base64");
  return [
    { type: "contract", contractIds: [USDC_SAC], topics: [[symbol("transfer"), "*", recipient, "**"]] },
    { type: "contract", contractIds: [merchant], topics: [[symbol("invoice_created"), "*"]] },
  ];
}

function symbolValue(value: xdr.ScVal | undefined): string | undefined {
  return value?.type === "scvSymbol" ? value.sym.toString() : undefined;
}

function symbolMap(data: xdr.ScVal): Map<string, xdr.ScVal> {
  if (data.type !== "scvMap" || !data.map) throw new Error("Expected an event data map.");
  const map = new Map<string, xdr.ScVal>();
  for (const { key, val } of data.map) {
    const name = symbolValue(key);
    if (!name || map.has(name)) throw new Error("Malformed event data map.");
    map.set(name, val);
  }
  return map;
}

function amountValue(value: xdr.ScVal | undefined): bigint {
  if (value?.type !== "scvI128") throw new Error("Expected SCV_I128 amount.");
  const amount = scValToNative(value) as bigint;
  if (amount < 0n) throw new Error("Unexpected negative transfer amount.");
  return amount;
}

function u64Value(value: xdr.ScVal | undefined): string {
  if (value?.type !== "scvU64") throw new Error("Expected SCV_U64 field.");
  return value.u64.toString();
}

function addressValue(value: xdr.ScVal | undefined): string {
  if (value?.type !== "scvAddress") throw new Error("Expected SCV_ADDRESS topic.");
  return Address.fromScVal(value).toString();
}

type DocketEvent = { kind: "transfer"; data: Transfer } | { kind: "invoice"; data: Invoice };

export function decodeEvent(event: rpc.Api.EventResponse, merchant: string): DocketEvent | null {
  if (event.type !== "contract" || event.inSuccessfulContractCall === false) return null;
  const emitter = event.contractId?.contractId();
  const [name, first, second] = event.topic;
  if (emitter === merchant && symbolValue(name) === "invoice_created") {
    const fields = symbolMap(event.value);
    return { kind: "invoice", data: {
      id: u64Value(first),
      amount: amountValue(fields.get("amount")).toString(),
      dueMs: u64Value(fields.get("due_ms")),
      createdMs: u64Value(fields.get("created_ms")),
    } };
  }
  if (emitter !== USDC_SAC || symbolValue(name) !== "transfer" || addressValue(second) !== merchant) return null;

  const from = addressValue(first);
  if (from === merchant) return null; // A self-transfer adds no funds to the pooled balance.

  // CAP-84 builds on CAP-67: [transfer, base_from, base_to, asset_name].
  // The deployed SAC appends asset_name, which CAP-84 elides in its example.
  // Only a u64 to_muxed_id identifies a W deposit. Bare amounts and
  // CAP-67 map forms without a u64 ID belong in the missing-ID queue.
  // https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md
  const fields = event.value.type === "scvMap" ? symbolMap(event.value) : undefined;
  const amount = amountValue(fields ? fields.get("amount") : event.value);
  if (amount === 0n) return null;
  const muxedId = fields?.get("to_muxed_id");
  const invoiceId = muxedId?.type === "scvU64" ? muxedId.u64.toString() : null;
  const closedMs = Date.parse(event.ledgerClosedAt);
  if (!Number.isSafeInteger(closedMs) || closedMs < 0 || !event.id || !/^[0-9a-f]{64}$/.test(event.txHash)) {
    throw new Error("Malformed transfer event metadata.");
  }
  return { kind: "transfer", data: {
    eventId: event.id, invoiceId, amount: amount.toString(), ledger: event.ledger,
    closedMs: String(closedMs), from, txHash: event.txHash,
  } };
}
