import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { Invoice, Transfer } from "@docket/reconcile";

export interface Store {
  version: 1;
  source: "testnet-index";
  contractId: string;
  startLedger: number;
  nextLedger: number;
  cursor: string | null;
  gap: boolean;
  missingRanges: { from: number; through: number }[];
  asOfMs: string;
  invoices: Invoice[];
  transfers: Transfer[];
}

export async function readStore(file: string): Promise<Store | undefined> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as Store;
    if (value.version !== 1 || value.source !== "testnet-index" || !Array.isArray(value.invoices) ||
        !Array.isArray(value.transfers) || !Array.isArray(value.missingRanges) ||
        !Number.isInteger(value.nextLedger)) throw new Error("Unrecognized Docket index store.");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const directory = dirname(file);
  await mkdir(directory, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    let parent;
    try {
      parent = await open(directory, "r");
      await parent.sync();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "EISDIR" && code !== "EPERM" && code !== "EINVAL") throw error;
    } finally {
      await parent?.close();
    }
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
