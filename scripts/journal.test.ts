import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Account, Address, BASE_FEE, Contract, Networks, StrKey, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { writeJsonAtomic } from "@docket/indexer";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Journal, readDeployment } from "./journal";
import type { Deployment } from "./journal";
import { deploymentFile } from "./stellar";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => {}) }));

vi.mock("./stellar", async (importOriginal) => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return {
    ...await importOriginal<typeof import("./stellar")>(),
    deploymentFile: join(await mkdtemp(join(tmpdir(), "docket-journal-")), "testnet.json"),
  };
});

afterEach(() => {
  vi.mocked(delay).mockClear();
  return rm(deploymentFile, { force: true });
});
afterAll(() => rm(dirname(deploymentFile), { recursive: true, force: true }));

const owner = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
const contractId = StrKey.encodeContract(new Uint8Array(32).fill(1));
const expiresAt = 1_797_265_000;
const tip = { oldestLedger: 90, oldestLedgerCloseTime: expiresAt - 100, latestLedger: 100, latestLedgerCloseTime: expiresAt - 10 };
const tx = new TransactionBuilder(new Account(owner, "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(new Contract(contractId).call("owner"))
  .setTimebounds(0, expiresAt)
  .build();
const hash = Buffer.from(tx.hash()).toString("hex");
const pending = { step: "payment", hash, earliestLedger: tip.latestLedger, expiresAt };

function deployment(): Deployment {
  return { version: 1, owner, startLedger: 90, dueMs: "200", overdueMs: "0", receipts: {} };
}

function responseResult(result: xdr.TransactionResultResult) {
  return new xdr.TransactionResult({ feeCharged: 100n, result, ext: xdr.TransactionResultExt.v0() });
}

function success(returnValue?: xdr.ScVal): rpc.Api.GetSuccessfulTransactionResponse {
  return {
    ...tip, status: rpc.Api.GetTransactionStatus.SUCCESS, txHash: hash, ledger: 101,
    applicationOrder: 1, createdAt: expiresAt - 5, feeBump: false,
    envelopeXdr: tx.toEnvelope(), resultXdr: responseResult(xdr.TransactionResultResult.txSuccess([])),
    resultMetaXdr: xdr.TransactionMeta.operations([]), events: { transactionEventsXdr: [], contractEventsXdr: [] },
    ...(returnValue && { returnValue }),
  };
}

function mockServer() {
  return {
    getHealth: vi.fn<rpc.Server["getHealth"]>().mockResolvedValue({
      status: "healthy", ledgerRetentionWindow: 200, ...tip,
    }),
    prepareTransaction: vi.fn<rpc.Server["prepareTransaction"]>().mockResolvedValue(tx),
    sendTransaction: vi.fn<rpc.Server["sendTransaction"]>(),
    getTransaction: vi.fn<rpc.Server["getTransaction"]>(),
  };
}

async function savePending(step = pending.step): Promise<Deployment> {
  const before = { ...deployment(), pending: { ...pending, step } };
  await writeJsonAtomic(deploymentFile, before);
  return before;
}

describe("deployment journal", () => {
  it("records pending before broadcast and recovers a landed transaction without resubmitting", async () => {
    const server = mockServer();
    server.sendTransaction.mockImplementationOnce(async (envelope) => {
      expect(envelope.signatures).toHaveLength(0);
      expect((await readDeployment())?.pending).toEqual(pending);
      throw new Error("Connection lost after broadcast");
    });
    const sign = vi.fn(async () => tx);
    const build = vi.fn(async () => tx);
    await expect(new Journal(server, deployment(), sign).submit("payment", build))
      .rejects.toThrow("Connection lost after broadcast");

    const restarted = (await readDeployment())!;
    server.getTransaction.mockResolvedValueOnce(success());
    const journal = new Journal(server, restarted, sign);
    await journal.recover();
    const receipt = { hash, ledger: 101 };
    expect(await readDeployment()).toEqual({ ...deployment(), receipts: { payment: receipt } });
    expect(await journal.submit("payment", build)).toEqual(receipt);
    expect(server.getTransaction).toHaveBeenCalledWith(hash);
    expect(server.sendTransaction).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("clears an expired pending transaction when RPC history still covers it", async () => {
    const server = mockServer();
    const expired = JSON.parse(JSON.stringify({
      ...tip, status: rpc.Api.GetTransactionStatus.NOT_FOUND, txHash: hash,
      latestLedgerCloseTime: String(expiresAt + 1),
    })) as rpc.Api.GetMissingTransactionResponse;
    server.getTransaction.mockResolvedValueOnce(expired);
    await new Journal(server, await savePending(), vi.fn()).recover();
    expect(await readDeployment()).toEqual(deployment());
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it("backs off after transient confirmation failures and recovers the same transaction", async () => {
    const server = mockServer();
    server.getTransaction
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce({ response: { status: 503 } })
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockResolvedValueOnce(success());

    await new Journal(server, await savePending(), vi.fn()).recover();
    expect(vi.mocked(delay).mock.calls).toEqual([[500], [1_000], [2_000]]);
    expect(server.getTransaction.mock.calls).toEqual([[hash], [hash], [hash], [hash]]);
    expect(await readDeployment()).toEqual({ ...deployment(), receipts: { payment: { hash, ledger: 101 } } });
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it.each([
    { status: 503, backoff: [[500], [1_000], [2_000], [4_000]] },
    { status: 400, backoff: [] },
  ])("keeps the pending hash when confirmation stops after HTTP $status", async ({ status, backoff }) => {
    const server = mockServer();
    const before = await savePending();
    const error = { response: { status } };
    server.getTransaction.mockRejectedValue(error);

    await expect(new Journal(server, before, vi.fn()).recover()).rejects.toBe(error);
    expect(vi.mocked(delay).mock.calls).toEqual(backoff);
    expect(server.getTransaction).toHaveBeenCalledTimes(backoff.length + 1);
    expect(await readDeployment()).toEqual(before);
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it("retains pending when the RPC retention window has passed the submission ledger", async () => {
    const server = mockServer();
    const before = await savePending();
    server.getTransaction.mockResolvedValueOnce({
      ...tip, status: rpc.Api.GetTransactionStatus.NOT_FOUND, txHash: hash,
      oldestLedger: tip.latestLedger + 1, latestLedger: tip.latestLedger + 10, latestLedgerCloseTime: expiresAt + 1,
    });
    await expect(new Journal(server, before, vi.fn()).recover()).rejects.toThrow("RPC history cannot establish");
    expect(await readDeployment()).toEqual(before);
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it("extracts the deployed contract address from the confirmed return value", async () => {
    const server = mockServer();
    server.getTransaction.mockResolvedValueOnce(success(Address.fromString(contractId).toScVal()));
    await new Journal(server, await savePending("deploy"), vi.fn()).recover();
    expect(await readDeployment()).toEqual({
      ...deployment(), contractId, receipts: { deploy: { hash, ledger: 101 } },
    });
  });

  it("surfaces rejected submission details and preserves the pending hash for recovery", async () => {
    const server = mockServer();
    const errorResult = responseResult(xdr.TransactionResultResult.txBadSeq());
    server.sendTransaction.mockResolvedValueOnce({ ...tip, status: "ERROR", hash, errorResult });
    await expect(new Journal(server, deployment(), async () => tx).submit("payment", async () => tx))
      .rejects.toThrow(`txBadSeq; result XDR ${errorResult.toXDR("base64")}`);
    expect((await readDeployment())?.pending).toEqual(pending);
    expect(server.getTransaction).not.toHaveBeenCalled();
  });
});
