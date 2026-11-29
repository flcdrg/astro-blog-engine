import { z } from "astro/zod";

const requestTimeoutMs = 15_000;
const maxReadRetries = 2;

export class ProviderHttpError extends Error {
  readonly status: number;

  constructor(operation: string, status: number, retryAfter?: string | null) {
    super(`${operation} failed with HTTP ${status}${retryAfter ? ` (Retry-After: ${retryAfter})` : ""}`);
    this.name = "ProviderHttpError";
    this.status = status;
  }
}

export type FetchOptions = {
  fetch?: typeof globalThis.fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
};

function retryDelay(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(delay) && delay >= 0) return delay;
  }
  return Math.min(500 * 2 ** attempt, 2_000);
}

export function createBoundedFetch({
  fetch: fetchImpl = globalThis.fetch,
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  timeoutMs = requestTimeoutMs,
}: FetchOptions = {}): typeof globalThis.fetch {
  return async (input, init = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    const retryableRead = method === "GET" || method === "HEAD";

    for (let attempt = 0; ; attempt += 1) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await fetchImpl(input, { ...init, signal });
      } catch (error) {
        if (retryableRead && attempt < maxReadRetries && !init.signal?.aborted) {
          await sleep(Math.min(250 * 2 ** attempt, 1_000));
          continue;
        }
        if (timeout.aborted) {
          throw new Error(`Social provider request timed out after ${timeoutMs}ms`, { cause: error });
        }
        throw error;
      }

      const retryableStatus = response.status === 429 || (retryableRead && response.status >= 500);
      if (!retryableStatus || attempt >= maxReadRetries) return response;

      const delay = retryDelay(response, attempt);
      if (delay > 5_000) return response;
      await response.body?.cancel();
      await sleep(delay);
    }
  };
}

export async function readJson<T>(response: Response, operation: string): Promise<T> {
  if (!response.ok) {
    throw new ProviderHttpError(operation, response.status, response.headers.get("retry-after"));
  }
  try {
    return await response.json() as T;
  } catch (error) {
    throw new Error(`${operation} returned invalid JSON`, { cause: error });
  }
}

export function validatePayload<T>(schema: z.ZodType<T>, value: unknown, operation: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${operation} returned a malformed provider payload`);
  return parsed.data;
}
