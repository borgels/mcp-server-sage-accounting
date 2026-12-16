// Shared with every server (scripts/sync-shared.mjs): never edit it in a server.
// Changes in batch (src/batch.ts): rows checked before anything is sent, a vendor batch endpoint or one row at a time
// with a small concurrency, one outcome per row, and a text that never says nothing changed when a row may have.
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import {
  BATCH_CONCURRENCY,
  BatchRefusedError,
  BatchRowNotSentError,
  BatchRowWriteError,
  MAX_BATCH_ITEMS,
  batchChangedNothing,
  batchItems,
  batchSummary,
  rowOutcomeOfError,
  rowWrite,
  runBatch,
} from '../src/batch.js';

const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** An error as every server's HTTP client throws it: a numeric `status`. */
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
/** The write request of a row answered with `status` (what rowWrite throws). */
const writeError = (status: number) => new BatchRowWriteError(`HTTP ${status}`, status);

describe('batchItems', () => {
  it('takes 1 to 200 rows and checks every row before the call', () => {
    const schema = batchItems(z.strictObject({ id: z.string().min(1) }));
    expect(schema.safeParse([]).success).toBe(false);
    expect(schema.safeParse(Array.from({ length: MAX_BATCH_ITEMS }, () => ({ id: 'a' }))).success).toBe(true);
    expect(schema.safeParse(Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => ({ id: 'a' }))).success).toBe(false);
    const bad = schema.safeParse([{ id: 'a' }, { id: '' }]);
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.path).toEqual([1, 'id']);
  });

  it('refuses a limit above 200', () => {
    expect(() => batchItems(z.string(), 201)).toThrow('1 to 200');
  });
});

describe('rowOutcomeOfError', () => {
  it('is failed only when the row was certainly not carried out', () => {
    expect(rowOutcomeOfError(writeError(400), describeError).status).toBe('failed');
    expect(rowOutcomeOfError(writeError(422), describeError)).toMatchObject({ status: 'failed', httpStatus: 422 });
    expect(rowOutcomeOfError(new BatchRowNotSentError('no such item'), describeError)).toEqual({ status: 'failed', reason: 'no such item' });
    expect(rowOutcomeOfError(writeError(408), describeError).status).toBe('unknown');
    expect(rowOutcomeOfError(writeError(500), describeError).status).toBe('unknown');
    expect(rowOutcomeOfError(writeError(503), describeError).status).toBe('unknown');
    expect(rowOutcomeOfError(new Error('socket hang up'), describeError).status).toBe('unknown');
  });

  it('leaves a 4xx from outside rowWrite unknown: it may have come after the write', () => {
    expect(rowOutcomeOfError(httpError(404), describeError)).toMatchObject({ status: 'unknown', httpStatus: 404 });
    expect(rowOutcomeOfError(httpError(422), describeError).status).toBe('unknown');
  });

  it('is failed for an error notSent names, whatever it is', () => {
    const refused = new Error('no user');
    expect(rowOutcomeOfError(refused, describeError, e => e === refused).status).toBe('failed');
  });
});

describe('rowWrite', () => {
  it('passes the answer on, and turns an error into BatchRowWriteError with its status', async () => {
    await expect(rowWrite(Promise.resolve(1))).resolves.toBe(1);
    const error = await rowWrite(Promise.reject(httpError(409))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BatchRowWriteError);
    expect(rowOutcomeOfError(error, describeError)).toMatchObject({ status: 'failed', httpStatus: 409 });
  });
});

describe('runBatch', () => {
  it('sends nothing when a row does not pass the check, and names the rows', async () => {
    const sendOne = vi.fn(async () => ({}));
    const run = runBatch([1, 2, 3], { check: n => (n === 2 ? 'two is not allowed' : undefined), sendOne, describeError });
    await expect(run).rejects.toThrow(BatchRefusedError);
    await expect(run).rejects.toThrow('items[1]: two is not allowed');
    expect(sendOne).not.toHaveBeenCalled();
  });

  it('sends one row at a time with at most the concurrency, and keeps the order', async () => {
    let running = 0;
    let most = 0;
    const outcome = await runBatch(
      Array.from({ length: 12 }, (_, i) => i),
      {
        sendOne: async n => {
          running += 1;
          most = Math.max(most, running);
          await new Promise(resolve => setTimeout(resolve, 5 + ((n * 7) % 5)));
          running -= 1;
          return { n };
        },
        describeError,
      },
    );
    expect(most).toBeLessThanOrEqual(BATCH_CONCURRENCY);
    expect(most).toBeGreaterThan(1);
    expect(outcome.items.map(o => o.index)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(outcome.items.map(o => (o.result as { n: number }).n)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(outcome).toMatchObject({ total: 12, ok: 12, failed: 0, unknown: 0 });
  });

  it('gives each row its own outcome: ok, failed with the reason, or unknown', async () => {
    const outcome = await runBatch(['a', 'b', 'c'], {
      sendOne: async row => {
        if (row === 'b') throw writeError(422);
        if (row === 'c') throw new Error('timeout');
        return { row };
      },
      concurrency: 1,
      describeError,
    });
    expect(outcome.items.map(o => o.status)).toEqual(['ok', 'failed', 'unknown']);
    expect(outcome.items[1]).toMatchObject({ httpStatus: 422 });
    expect(outcome).toMatchObject({ ok: 1, failed: 1, unknown: 1 });
    expect(batchChangedNothing(outcome)).toBe(false);
  });

  it('sends no more rows after a 401, 403 or 429, and says they were not sent', async () => {
    const sendOne = vi.fn(async (row: number) => {
      if (row === 1) throw writeError(429);
      return {};
    });
    const outcome = await runBatch([0, 1, 2, 3], { sendOne, concurrency: 1, describeError });
    expect(sendOne).toHaveBeenCalledTimes(2);
    expect(outcome.items.map(o => o.status)).toEqual(['ok', 'failed', 'failed', 'failed']);
    expect(outcome.items[2]?.reason).toContain('Not sent');
  });

  it('uses the batch endpoint in chunks, and a row without an answer is unknown', async () => {
    const sendAll = vi.fn(async (rows: readonly number[]) =>
      rows.map(n => (n === 4 ? { status: 'failed' as const, reason: 'refused', httpStatus: 400 } : { status: 'ok' as const })).slice(0, rows.length === 1 ? 0 : undefined),
    );
    const outcome = await runBatch([0, 1, 2, 3, 4], { sendAll, chunkSize: 2, describeError });
    expect(sendAll.mock.calls.map(call => call[0])).toEqual([[0, 1], [2, 3], [4]]);
    expect(outcome.items.map(o => o.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'unknown']);
  });

  it('marks a whole chunk unknown when its request ends without an answer, and failed when it was refused', async () => {
    const unknown = await runBatch([0, 1], { sendAll: async () => Promise.reject(new Error('reset')), describeError });
    expect(unknown.items.map(o => o.status)).toEqual(['unknown', 'unknown']);
    const refused = await runBatch([0, 1, 2], { sendAll: async () => Promise.reject(writeError(401)), chunkSize: 2, describeError });
    expect(refused.items.map(o => o.status)).toEqual(['failed', 'failed', 'failed']);
    expect(refused.items[2]?.reason).toContain('Not sent');
    expect(batchChangedNothing(refused)).toBe(true);
  });
});

describe('runBatch: what the server knows', () => {
  it('keeps a row unknown when a request after its write is refused', async () => {
    const outcome = await runBatch([0], {
      sendOne: async () => {
        await rowWrite(Promise.resolve({ id: 'n1' }));
        throw httpError(404); // reading the new record back
      },
      describeError,
    });
    expect(outcome.items[0]?.status).toBe('unknown');
    expect(batchSummary(outcome)).not.toContain('changed nothing');
  });

  it('stops on a stopOn error, and the row is failed when notSent names it', async () => {
    const refused = new Error('no user');
    const sendOne = vi.fn(async () => Promise.reject(refused));
    const outcome = await runBatch([0, 1, 2], { sendOne, concurrency: 1, describeError, notSent: e => e === refused, stopOn: e => e === refused });
    expect(sendOne).toHaveBeenCalledTimes(1);
    expect(outcome.items.map(o => o.status)).toEqual(['failed', 'failed', 'failed']);
    expect(outcome.items[1]?.reason).toBe('Not sent: an earlier row was refused, so the rest were not sent.');
  });

  it('takes a failed row from the batch endpoint, and stops the next chunks after a 429 in an answer', async () => {
    const sendAll = vi.fn(async (rows: readonly number[]) =>
      rows.map(n => (n === 1 ? { status: 'failed' as const, reason: 'throttled', httpStatus: 429 } : { status: 'ok' as const })),
    );
    const outcome = await runBatch([0, 1, 2, 3], { sendAll, chunkSize: 2, describeError });
    expect(sendAll).toHaveBeenCalledTimes(1);
    expect(outcome.items.map(o => o.status)).toEqual(['ok', 'failed', 'failed', 'failed']);
    expect(outcome.items[1]?.reason).toBe('throttled');
  });

  it('marks the rows unknown when the batch endpoint answers with something other than a list', async () => {
    const outcome = await runBatch([0, 1], { sendAll: async () => ({ not: 'a list' }) as never, describeError });
    expect(outcome.items.map(o => o.status)).toEqual(['unknown', 'unknown']);
  });
});

describe('batchSummary', () => {
  it('says nothing changed only when every row certainly failed', async () => {
    const allFailed = await runBatch([0, 1], { sendOne: async () => Promise.reject(writeError(400)), describeError });
    expect(batchSummary(allFailed)).toContain('changed nothing');
    const someUnknown = await runBatch([0, 1], {
      sendOne: async n => (n === 0 ? Promise.reject(writeError(400)) : Promise.reject(new Error('timeout'))),
      describeError,
    });
    expect(batchSummary(someUnknown)).not.toContain('changed nothing');
    expect(batchSummary(someUnknown)).toContain('may have been carried out');
    expect(batchSummary(someUnknown)).toContain('items[1]');
    const allOk = await runBatch([0], { sendOne: async () => ({}), describeError });
    expect(batchSummary(allOk)).toBe('The row was carried out.');
  });
});

