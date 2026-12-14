import { setTimeout as delay } from "node:timers/promises";

export function isTransientRpcError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message, name, response } = error as {
    code?: string | number; message?: string; name?: string; response?: { status?: number };
  };
  if (response?.status !== undefined) {
    return response.status === 408 || response.status === 429 || response.status >= 500;
  }
  return code === -32603 ||
    (code === -32600 && /^startLedger must be within the ledger range:/.test(message ?? "")) ||
    ["ECONNABORTED", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ERR_NETWORK"].includes(String(code)) ||
    name === "TimeoutError" || /^(fetch failed|terminated|timeout of \d+ms exceeded)$/.test(message ?? "");
}

export async function retryRpcRead<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt === 4 || !isTransientRpcError(error)) throw error;
      await delay(500 * 2 ** attempt);
    }
  }
}
