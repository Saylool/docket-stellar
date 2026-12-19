import {
  Address,
  Account,
  BASE_FEE,
  Contract,
  Networks,
  StrKey,
  TransactionBuilder,
  encodeMuxedContractAddress,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import type { Transaction, xdr } from "@stellar/stellar-sdk";

export const TESTNET_RPC = "https://soroban-testnet.stellar.org";
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const U64_MAX = (1n << 64n) - 1n;
const U64_DECIMAL_DIGITS = U64_MAX.toString().length;
const I128_MAX = (1n << 127n) - 1n;

export type Decimal = string | bigint;
export type Invoice = { id: string; amount: string; dueMs: string; createdMs: string };
export type Signer = (transaction: Transaction) => Promise<Transaction>;

export function asU64(value: Decimal): bigint {
  let id: bigint;
  if (typeof value === "bigint") {
    id = value;
  } else {
    if (typeof value !== "string" || !/^\d+$/.test(value)) {
      throw new RangeError("Expected a decimal u64 string or bigint.");
    }
    const digits = value.replace(/^0+/, "");
    if (digits.length > U64_DECIMAL_DIGITS) throw new RangeError("Value is outside u64.");
    id = BigInt(digits || "0");
  }
  if (id < 0n || id > U64_MAX) throw new RangeError("Value is outside u64.");
  return id;
}

function asAmount(value: Decimal): bigint {
  if (typeof value !== "bigint" && (typeof value !== "string" || !/^\d+$/.test(value))) {
    throw new RangeError("Expected a base-unit decimal amount or bigint.");
  }
  const amount = BigInt(value);
  if (amount <= 0n || amount > I128_MAX) throw new RangeError("Amount must be a positive i128.");
  return amount;
}

export function encodeWAddress(contractId: string, id: Decimal): string {
  if (!StrKey.isValidContract(contractId)) throw new Error("Expected a C-address.");
  return encodeMuxedContractAddress(contractId, asU64(id).toString());
}

export function decodeWAddress(address: string): { contractId: string; id: string } {
  if (!StrKey.isValidMuxedContract(address)) throw new Error("Expected a valid W-address.");
  const bytes = StrKey.decodeMuxedContract(address);
  const id = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(32);
  return { contractId: StrKey.encodeContract(bytes.subarray(0, 32)), id: id.toString() };
}

export function unsignedTestnetCall(from: Account, operation: xdr.Operation): Transaction {
  return new TransactionBuilder(from, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(90)
    .build();
}

export async function readCall(
  server: Pick<rpc.Server, "simulateTransaction">,
  from: Account,
  operation: xdr.Operation,
): Promise<xdr.ScVal> {
  // TransactionBuilder advances its source Account locally. Simulations preserve
  // the caller's Account so it remains usable to build a real transaction.
  const source = new Account(from.accountId(), from.sequenceNumber());
  const result = await server.simulateTransaction(unsignedTestnetCall(source, operation));
  if (!rpc.Api.isSimulationSuccess(result) || !result.result) {
    throw new Error(rpc.Api.isSimulationError(result) ? result.error : "Missing simulation result.");
  }
  return result.result.retval;
}

export class DocketClient {
  readonly contract: Contract;

  constructor(readonly contractId: string) {
    this.contract = new Contract(contractId);
  }

  createInvoice(from: Account, invoiceId: Decimal, amount: Decimal, dueMs: Decimal): Transaction {
    return unsignedTestnetCall(from, this.contract.call(
      "create_invoice",
      nativeToScVal(asU64(invoiceId), { type: "u64" }),
      nativeToScVal(asAmount(amount), { type: "i128" }),
      nativeToScVal(asU64(dueMs), { type: "u64" }),
    ));
  }

  async invoice(server: Pick<rpc.Server, "simulateTransaction">, from: Account, invoiceId: Decimal): Promise<Invoice | null> {
    const id = asU64(invoiceId);
    const result = await readCall(server, from, this.contract.call("invoice", nativeToScVal(id, { type: "u64" })));
    if (result.type === "scvVoid") return null;
    const value = scValToNative(result) as { amount: bigint; due_ms: bigint; created_ms: bigint };
    return { id: id.toString(), amount: value.amount.toString(), dueMs: value.due_ms.toString(), createdMs: value.created_ms.toString() };
  }

  async owner(server: Pick<rpc.Server, "simulateTransaction">, from: Account): Promise<string> {
    return Address.fromScVal(await readCall(server, from, this.contract.call("owner"))).toString();
  }

  async asset(server: Pick<rpc.Server, "simulateTransaction">, from: Account): Promise<string> {
    return Address.fromScVal(await readCall(server, from, this.contract.call("asset"))).toString();
  }

  sweep(from: Account, to: string, amount: Decimal): Transaction {
    return unsignedTestnetCall(from, this.contract.call(
      "sweep", Address.fromString(to).toScVal(), nativeToScVal(asAmount(amount), { type: "i128" }),
    ));
  }
}

export function pay({ from, contractId, invoiceId, amount }: {
  from: Account;
  contractId: string;
  invoiceId: Decimal;
  amount: Decimal;
}): Transaction {
  const destination = Address.fromString(encodeWAddress(contractId, invoiceId));
  return unsignedTestnetCall(from, new Contract(USDC_SAC).call(
    "transfer",
    Address.fromString(from.accountId()).toScVal(),
    destination.toScVal(),
    nativeToScVal(asAmount(amount), { type: "i128" }),
  ));
}
