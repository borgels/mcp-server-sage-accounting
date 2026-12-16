import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';

/**
 * The retry key of a change: one per tool call, given by the caller (`retryKey`) or made at random. Every idempotency
 * id the call sends is derived from it in order (the first, the second, ...), so the same call repeated with the same
 * key sends the same ids, and Sage, which keeps an idempotency id for 7 days, carries the change out at most once.
 */
interface RetryScope {
  readonly key: string;
  sent: number;
}

const scope = new AsyncLocalStorage<RetryScope>();

export const RETRY_KEY = /^[0-9a-f]{32}$/;

/**
 * The input as one canonical text: keys sorted at every level, so the same input written in another order is the
 * same call.
 */
export function canonicalInput(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalInput).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalInput(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function seal(prefix: string, tool: string, input: unknown): string {
  return createHash('sha256').update(`${prefix}:${tool}:${canonicalInput(input)}`).digest('hex').slice(0, 16);
}

/**
 * A fresh retry key for one call: 16 random hexadecimal characters, then 16 that bind the key to the tool and its
 * input. Nothing is stored: the key itself says which call it belongs to.
 */
export function newRetryKey(tool: string, input: unknown): string {
  const prefix = randomBytes(8).toString('hex');
  return `${prefix}${seal(prefix, tool, input)}`;
}

/** Whether a retry key was given out for exactly this tool and input. */
export function retryKeyFits(key: string, tool: string, input: unknown): boolean {
  const lower = key.toLowerCase();
  return RETRY_KEY.test(lower) && lower.slice(16) === seal(lower.slice(0, 16), tool, input);
}

export const RETRY_KEY_REFUSED =
  'Refused: that retryKey was given for another change (another tool or other values). Repeat exactly the same call with it, or leave it out for a new change. Nothing was sent.';

/** Run a change with its retry key. */
export function runWithRetryKey<T>(key: string, work: () => T): T {
  return scope.run({ key: key.toLowerCase(), sent: 0 }, work);
}

/** The retry key of the change in progress, if any. */
export function currentRetryKey(): string | undefined {
  return scope.getStore()?.key;
}

/** The next idempotency id: derived from the retry key in scope, else random. */
export function idempotencyId(): string {
  const store = scope.getStore();
  if (!store) return randomBytes(16).toString('hex');
  const n = store.sent;
  store.sent += 1;
  return createHash('sha256').update(`${store.key}:${n}`).digest('hex').slice(0, 32);
}
