import { Account, Address, StrKey, scValToNative } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { DocketClient, USDC_SAC, decodeWAddress, encodeWAddress, pay } from "./index";

const merchant = StrKey.encodeContract(new Uint8Array(32).fill(1));
const account = () => new Account(StrKey.encodeEd25519PublicKey(new Uint8Array(32)), "1");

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

  it("builds an unsigned pinned-SAC transfer with a muxed ScAddress", () => {
    const from = account();
    const transaction = pay({ from, contractId: merchant, invoiceId: 2n ** 64n - 1n, amount: "123" });
    expect(transaction.signatures).toHaveLength(0);
    const operation = transaction.operations[0];
    if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Expected invoke");
    const call = operation.func.invokeContract;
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
    const operation = tx.operations[0];
    if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Expected invoke");
    const call = operation.func.invokeContract;
    expect(call.functionName.toString()).toBe("create_invoice");
    expect(call.args.map(scValToNative)).toEqual([2n ** 53n + 1n, 123n, 99n]);
  });
});
