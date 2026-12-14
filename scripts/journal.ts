import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Address, rpc } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
import { writeJsonAtomic } from "@docket/indexer";
import type { Signer } from "@docket/sdk";
import lockfile from "proper-lockfile";
import { retryRpcRead } from "./rpc-retry";
import { deploymentFile, txLink } from "./stellar";

interface Receipt {
  hash: string;
  ledger: number;
}

interface Pending {
  step: string;
  hash: string;
  earliestLedger: number;
  expiresAt: number;
}

export interface Deployment {
  version: 1;
  owner: string;
  contractId?: string;
  wasmHash?: string;
  startLedger: number;
  dueMs: string;
  overdueMs: string;
  receipts: Record<string, Receipt>;
  pending?: Pending;
}

export async function readDeployment(): Promise<Deployment | undefined> {
  try {
    const value = JSON.parse(await readFile(deploymentFile, "utf8")) as Deployment;
    if (value.version !== 1) throw new Error("Unrecognized deployment journal.");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function withDeployment<T>(action: () => Promise<T>): Promise<T> {
  await mkdir(dirname(deploymentFile), { recursive: true });
  const release = await lockfile.lock(deploymentFile, { realpath: false, retries: 0 });
  try {
    return await action();
  } finally {
    await release();
  }
}

export class Journal {
  constructor(
    readonly server: Pick<rpc.Server, "getHealth" | "prepareTransaction" | "sendTransaction" | "getTransaction">,
    readonly deployment: Deployment,
    readonly sign: Signer,
  ) {}

  async recover(): Promise<void> {
    const { pending } = this.deployment;
    if (pending) await this.confirm(pending);
  }

  async submit(step: string, build: () => Promise<Transaction>): Promise<Receipt> {
    const saved = this.deployment.receipts[step];
    if (saved) return saved;
    if (this.deployment.pending) throw new Error("Resolve the pending testnet transaction first.");

    const { latestLedger } = await this.server.getHealth();
    const signed = await this.sign(await this.server.prepareTransaction(await build()));
    const expiresAt = Number(signed.timeBounds?.maxTime);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw new Error("Transaction expiry was missing.");
    const pending: Pending = {
      step, hash: Buffer.from(signed.hash()).toString("hex"), earliestLedger: latestLedger, expiresAt,
    };
    this.deployment.pending = pending;
    await writeJsonAtomic(deploymentFile, this.deployment);
    const submission = await this.server.sendTransaction(signed);
    if (submission.status === "ERROR" || submission.status === "TRY_AGAIN_LATER") {
      const detail = submission.errorResult
        ? ` (${submission.errorResult.result.type}; result XDR ${submission.errorResult.toXDR("base64")})`
        : "";
      throw new Error(`RPC returned ${submission.status} for ${step}${detail}. Rerun to check ${txLink(pending.hash)} before retrying.`);
    }
    const receipt = await this.confirm(pending);
    if (!receipt) throw new Error(`Transaction ${step} expired without landing. Rerun to retry.`);
    return receipt;
  }

  private async confirm(pending: Pending): Promise<Receipt | undefined> {
    for (let attempt = 0; attempt < 60; attempt++) {
      const response = await retryRpcRead(() => this.server.getTransaction(pending.hash));
      if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        if (pending.step === "deploy") {
          if (response.returnValue?.type !== "scvAddress") throw new Error("Deployment did not return the Docket address.");
          this.deployment.contractId = Address.fromScVal(response.returnValue).toString();
        }
        const receipt = { hash: pending.hash, ledger: response.ledger };
        this.deployment.receipts[pending.step] = receipt;
        delete this.deployment.pending;
        await writeJsonAtomic(deploymentFile, this.deployment);
        return receipt;
      }
      if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
        delete this.deployment.pending;
        await writeJsonAtomic(deploymentFile, this.deployment);
        throw new Error(`${pending.step} failed on testnet. Inspect ${txLink(pending.hash)} and rerun after correcting the cause.`);
      }
      if (response.oldestLedger > pending.earliestLedger) {
        throw new Error(`RPC history cannot establish whether ${pending.step} landed. Inspect ${txLink(pending.hash)} before resetting local state.`);
      }
      if (Number(response.latestLedgerCloseTime) > pending.expiresAt) {
        delete this.deployment.pending;
        await writeJsonAtomic(deploymentFile, this.deployment);
        return undefined;
      }
      await delay(2_000);
    }
    throw new Error(`Still waiting for ${pending.step}. Rerun to resume from ${txLink(pending.hash)}.`);
  }
}
