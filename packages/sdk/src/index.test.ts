import { Account, Address, SorobanDataBuilder, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Transaction, rpc } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { DocketClient, USDC_SAC, decodeWAddress, encodeWAddress, pay } from "./index";

const merchant = StrKey.encodeContract(new Uint8Array(32).fill(1));
const account = () => new Account(StrKey.encodeEd25519PublicKey(new Uint8Array(32)), "1");

function invocation(transaction: Transaction) {
  const operation = transaction.operations[0];
  if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Expected invoke");
  return operation.func.invokeContract;
}

describe("W-addresses", () => {
  it.each([0n, 1n, 2n ** 53n + 1n, 2n ** 64n - 1n])("round trips %s exactly", (id) => {
    const encoded = encodeWAddress(merchant, id);
    expect(encoded.startsWith("W")).toBe(true);
    expect(decodeWAddress(encoded)).toEqual({ contractId: merchant, id: id.toString() });
    expect(encodeWAddress(merchant, id.toString())).toEqual(encoded);
  });

  it("rejects invalid contracts, IDs and checksums", () => {
    expect(() => encodeWAddress("invalid", "1")).toThrow();
    for (const id of [-1n, 2n ** 64n, "-1", "0x1", "1.2", " 1", ""]) {
      expect(() => encodeWAddress(merchant, id)).toThrow();
    }
    expect(() => decodeWAddress(merchant)).toThrow();
    const valid = encodeWAddress(merchant, 0n);
    expect(() => decodeWAddress(valid.slice(0, -1) + (valid.endsWith("A") ? "B" : "A"))).toThrow();
  });

  it("checks decimal IDs before encoding and preserves padded u64 values", () => {
    const maximum = "18446744073709551615";
    expect(encodeWAddress(merchant, "0".repeat(100) + maximum)).toBe(encodeWAddress(merchant, maximum));
    expect(encodeWAddress(merchant, "0".repeat(100))).toBe(encodeWAddress(merchant, 0n));
    expect(() => encodeWAddress(merchant, "18446744073709551616")).toThrow("outside u64");
    expect(() => encodeWAddress(merchant, "9".repeat(10_000))).toThrow("outside u64");
    expect(() => decodeWAddress(encodeWAddress(merchant, maximum) + "A".repeat(100))).toThrow("valid W-address");
  });

  it("builds an unsigned pinned-SAC transfer with a muxed ScAddress", () => {
    const from = account();
    const transaction = pay({ from, contractId: merchant, invoiceId: 2n ** 64n - 1n, amount: "123" });
    expect(transaction.signatures).toHaveLength(0);
    const call = invocation(transaction);
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(USDC_SAC);
    expect(call.functionName.toString()).toBe("transfer");
    const [payer, recipient, amount] = call.args;
    expect(Address.fromScVal(payer!).toString()).toBe(from.accountId());
    expect(Address.fromScVal(recipient!).toString()).toBe(encodeWAddress(merchant, 2n ** 64n - 1n));
    expect(scValToNative(amount!)).toBe(123n);
    expect(() => pay({ from, contractId: merchant, invoiceId: 0n, amount: "0" })).toThrow();
  });

  it("builds a typed create_invoice invocation", () => {
    const tx = new DocketClient(merchant).createInvoice(account(), 2n ** 53n + 1n, 123n, 99n);
    const call = invocation(tx);
    expect(call.functionName.toString()).toBe("create_invoice");
    expect(call.args.map(scValToNative)).toEqual([2n ** 53n + 1n, 123n, 99n]);
  });
});

describe("DocketClient", () => {
  function simulationResult(retval: xdr.ScVal): rpc.Api.SimulateTransactionSuccessResponse {
    return {
      _parsed: true, id: "1", latestLedger: 100, events: [],
      transactionData: new SorobanDataBuilder(), minResourceFee: "0", result: { auth: [], retval },
    };
  }

  it("reads a full-width invoice and returns null when it is absent", async () => {
    const client = new DocketClient(merchant);
    const source = account();
    const id = 2n ** 64n - 1n;
    const invoice = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: nativeToScVal("amount", { type: "symbol" }), val: nativeToScVal(123n, { type: "i128" }) }),
      new xdr.ScMapEntry({ key: nativeToScVal("created_ms", { type: "symbol" }), val: nativeToScVal(42n, { type: "u64" }) }),
      new xdr.ScMapEntry({ key: nativeToScVal("due_ms", { type: "symbol" }), val: nativeToScVal(id, { type: "u64" }) }),
    ]);
    const simulateTransaction = vi.fn<rpc.Server["simulateTransaction"]>()
      .mockResolvedValueOnce(simulationResult(invoice))
      .mockResolvedValueOnce(simulationResult(xdr.ScVal.scvVoid()));
    expect(await client.invoice({ simulateTransaction }, source, id)).toEqual({
      id: id.toString(), amount: "123", createdMs: "42", dueMs: id.toString(),
    });
    const tx = simulateTransaction.mock.calls[0]![0] as Transaction;
    const call = invocation(tx);
    expect(call.functionName.toString()).toBe("invoice");
    expect(call.args.map(scValToNative)).toEqual([id]);
    expect(tx.signatures).toHaveLength(0);
    expect(await client.invoice({ simulateTransaction }, source, 0n)).toBeNull();
    expect(source.sequenceNumber()).toBe("1");
  });

  it.each(["owner", "asset"] as const)("simulates the %s read against the Docket contract", async (method) => {
    const source = account();
    const address = method === "owner" ? source.accountId() : USDC_SAC;
    const simulateTransaction = vi.fn<rpc.Server["simulateTransaction"]>()
      .mockResolvedValue(simulationResult(Address.fromString(address).toScVal()));
    expect(await new DocketClient(merchant)[method]({ simulateTransaction }, source)).toBe(address);
    const call = invocation(simulateTransaction.mock.calls[0]![0] as Transaction);
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(merchant);
    expect(call.functionName.toString()).toBe(method);
    expect(call.args).toEqual([]);
  });

  it("builds an unsigned sweep with the destination and i128 amount", () => {
    const client = new DocketClient(merchant);
    const destination = account().accountId();
    const tx = client.sweep(account(), destination, 123n);
    const call = invocation(tx);
    expect(tx.signatures).toHaveLength(0);
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(merchant);
    expect(call.functionName.toString()).toBe("sweep");
    expect(Address.fromScVal(call.args[0]!).toString()).toBe(destination);
    expect(call.args[1]).toMatchObject({ type: "scvI128" });
    expect(scValToNative(call.args[1]!)).toBe(123n);
    expect(() => client.sweep(account(), destination, 0n)).toThrow("positive i128");
  });
});
