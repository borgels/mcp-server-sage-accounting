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

/** A fresh retry key: 32 hexadecimal characters. */
export function newRetryKey(): string {
  return randomBytes(16).toString('hex');
}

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
