import { z } from 'zod/v4';

/**
 * Changes in batch: one tool call that carries many independent rows (`items`), such as booking 50 vouchers, setting
 * the price of 200 products or registering 30 payments. Shared by every server built from the template and kept equal
 * to the template's copy (scripts/sync-shared.mjs); nothing in it is vendor-specific.
 *
 * The rules, the same in every server:
 *
 * - The input has `items: [...]` with 1 to `MAX_BATCH_ITEMS` rows (a tool may set a lower limit, never a higher one).
 * - Every row is checked before anything is sent: the zod schema checks the form, `check` the rest. One bad row and
 *   nothing is sent; the error names the row by its index.
 * - A vendor batch endpoint is used where the API has one (`sendAll`, split into `chunkSize`). Otherwise each row is
 *   sent on its own (`sendOne`), at most `BATCH_CONCURRENCY` at a time.
 * - The answer has one outcome per row: `ok`, `failed` (not carried out, with the reason) or `unknown` (the request may
 *   have reached the system: it may have been carried out). A row is `failed` only when it is certain that it was not
 *   carried out; any doubt makes it `unknown`. The text never says that nothing changed while a row is `ok` or
 *   `unknown`.
 * - Certainty comes from the server, never from a status alone: a row is `failed` only when `sendOne` throws
 *   `BatchRowNotSentError` (nothing was sent), or the write request itself was refused and `sendOne` says so by
 *   wrapping that one request in `rowWrite` (a 4xx other than 408 on the write is a refusal). Any other error, also a
 *   4xx from a request made after the write (reading the record back, attaching a file), leaves the row `unknown`.
 * - The person a call is made for (actAs) is resolved once, before `runBatch`, so a refusal refuses the whole call. A
 *   refusal that can only come per row is given to `notSent` and `stopOn`: the row is `failed` and no more are sent.
 * - An embedding host logs every row before the call (the gateway catalog's `batch`): `itemLogFields` names the fields
 *   of a row that are safe to log, and the answer's `items[].index` ties each outcome to its row.
 */

/** The most rows one call may carry. Documented in the README; a tool may lower it for its API, never raise it. */
export const MAX_BATCH_ITEMS = 200;

/** Rows sent at the same time when the API has no batch endpoint. Small, so no vendor's rate limit is hit by one call. */
export const BATCH_CONCURRENCY = 4;

/** The outcome of one row. */
export type BatchStatus = 'ok' | 'failed' | 'unknown';

export interface BatchItemOutcome {
  /** The row's position in `items`, counted from 0. */
  index: number;
  status: BatchStatus;
  /** For an `ok` row: what the system answered for it (or the tool's form of it). */
  result?: unknown;
  /** For a `failed` or `unknown` row: our own text, never the input. */
  reason?: string;
  /** The HTTP status the system answered the row with, when it did. */
  httpStatus?: number;
}

export interface BatchOutcome {
  total: number;
  ok: number;
  failed: number;
  unknown: number;
  /** One per row, in the order of `items`. */
  items: BatchItemOutcome[];
}

/** One row's answer from a vendor batch endpoint, in the order the rows were sent. */
export type BatchRowAnswer =
  | { status: 'ok'; result?: unknown }
  | { status: 'failed' | 'unknown'; reason: string; httpStatus?: number };

/**
 * Thrown by `sendOne` (or `sendAll`) when the row was not sent at all, such as when a lookup before the write
 * found that it cannot be made. The row is then `failed`, with this message as the reason. Any other error leaves the
 * row `unknown` unless its HTTP status says the system refused it.
 */
export class BatchRowNotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BatchRowNotSentError';
  }
}

/**
 * The write request of a row was answered with an error (thrown by `rowWrite`): `failed` when the status is a 4xx other
 * than 408 (the system refused the write), `unknown` otherwise. Its message is the original error's.
 */
export class BatchRowWriteError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status: number | undefined) {
    super(message);
    this.name = 'BatchRowWriteError';
    this.status = status;
  }
}

/**
 * Wraps the one request that writes a row (a POST, PUT, PATCH or DELETE), inside `sendOne` or `sendAll`: an error it
 * ends with tells the row's outcome by its status (BatchRowWriteError). Wrap nothing else: an error from a request after
 * the write must leave the row `unknown`.
 */
export async function rowWrite<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    throw new BatchRowWriteError(error instanceof Error ? error.message : String(error), errorStatus(error));
  }
}

/** Thrown before anything is sent when a row does not pass `check`. Its message names every such row. */
export class BatchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BatchRefusedError';
  }
}

/** The `items` field of a batch tool's input: 1 to `max` rows of `item`, every one checked by zod before the call. */
export function batchItems<T extends z.ZodType>(item: T, max: number = MAX_BATCH_ITEMS) {
  if (!Number.isInteger(max) || max < 1 || max > MAX_BATCH_ITEMS) {
    throw new Error(`A batch tool takes 1 to ${MAX_BATCH_ITEMS} rows per call, not ${max}.`);
  }
  return z
    .array(item)
    .min(1)
    .max(max)
    .describe(
      `The rows, 1 to ${max} per call. Every row is checked before anything is sent, and the answer has one outcome per row (ok, failed or unknown), by its index.`,
    );
}

/** The answer of a batch tool, as an output shape (zod): counts and one outcome per row. */
export function batchOutputShape(result: z.ZodType = z.unknown()) {
  return {
    total: z.number().int().describe('Rows in the call.'),
    ok: z.number().int().describe('Rows carried out.'),
    failed: z.number().int().describe('Rows certainly not carried out.'),
    unknown: z.number().int().describe('Rows whose outcome is unknown: they may have been carried out.'),
    items: z
      .array(
        z.object({
          index: z.number().int().describe('The row in items, counted from 0.'),
          status: z.enum(['ok', 'failed', 'unknown']),
          result: result.optional(),
          reason: z.string().optional(),
          httpStatus: z.number().int().optional(),
        }),
      )
      .describe('One outcome per row, in the order of items.'),
  };
}

/** HTTP statuses after which the rows not yet sent are not sent: the key, its rights or the rate limit refused one. */
const STOP_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

/** The numeric HTTP status an error carries (`status`), when it has one. */
export function errorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

/**
 * A row's outcome from the error it ended with. `failed` only when the system certainly did not carry it out: the row
 * was never sent (BatchRowNotSentError, or an error `notSent` names), or its write request was refused with a 4xx other
 * than 408 (BatchRowWriteError, from `rowWrite`). Everything else leaves it `unknown`: a 3xx, a 408 or a 5xx on the
 * write, an error without a status (a timeout, a broken connection), and any error from outside `rowWrite`, whatever its
 * status, because it may have come after the write.
 */
export function rowOutcomeOfError(
  error: unknown,
  describe: (error: unknown) => string,
  notSent?: (error: unknown) => boolean,
): BatchRowAnswer {
  const reason = describe(error);
  if (error instanceof BatchRowNotSentError || notSent?.(error) === true) return { status: 'failed', reason };
  const httpStatus = errorStatus(error);
  if (
    error instanceof BatchRowWriteError &&
    httpStatus !== undefined &&
    httpStatus >= 400 &&
    httpStatus < 500 &&
    httpStatus !== 408
  ) {
    return { status: 'failed', reason, httpStatus };
  }
  return httpStatus === undefined ? { status: 'unknown', reason } : { status: 'unknown', reason, httpStatus };
}

export interface RunBatchOptions<I> {
  /** Checks a row beyond its schema, before anything is sent; returns why it cannot be made, or undefined. */
  check?: (item: I, index: number) => string | undefined;
  /** Sends one row. Used when the API has no batch endpoint. */
  sendOne?: (item: I, index: number) => Promise<unknown>;
  /** Sends many rows in one request to the vendor's batch endpoint; one answer per row, in the order given. */
  sendAll?: (items: readonly I[], firstIndex: number) => Promise<readonly BatchRowAnswer[]>;
  /** The most rows per `sendAll` request (the vendor's own limit). Default: all rows in one request. */
  chunkSize?: number;
  /** Rows sent at the same time with `sendOne`. Default `BATCH_CONCURRENCY`; at most 10. */
  concurrency?: number;
  /** Our text for an error, already redacted (the server's formatUnknownError). Never the input. */
  describeError: (error: unknown) => string;
  /** Errors that certainly sent nothing for the row (e.g. a refusal to act as the person): the row is `failed`. */
  notSent?: (error: unknown) => boolean;
  /** Errors after which no more rows are sent (besides an HTTP 401, 403 or 429). */
  stopOn?: (error: unknown) => boolean;
}

/** Text of a row that was not sent because an earlier one was refused with `status` (0: refused another way). */
export function notSentAfter(status: number): string {
  return status === 0
    ? 'Not sent: an earlier row was refused, so the rest were not sent.'
    : `Not sent: an earlier row was refused with HTTP ${status}, so the rest were not sent.`;
}

const NO_ROW_OUTCOME = "The system's answer did not give this row's outcome; it may have been carried out.";

/**
 * Checks every row, then sends them, and gives one outcome per row. Throws `BatchRefusedError` before anything is sent
 * when a row does not pass `check`; never throws once a row has been sent.
 */
export async function runBatch<I>(items: readonly I[], options: RunBatchOptions<I>): Promise<BatchOutcome> {
  if (items.length < 1 || items.length > MAX_BATCH_ITEMS) {
    throw new BatchRefusedError(`Nothing was sent: a call takes 1 to ${MAX_BATCH_ITEMS} rows, not ${items.length}.`);
  }
  if (!options.sendOne === !options.sendAll) throw new Error('runBatch needs exactly one of sendOne and sendAll.');

  const problems: string[] = [];
  if (options.check) {
    items.forEach((item, index) => {
      const problem = options.check?.(item, index);
      if (problem) problems.push(`items[${index}]: ${problem}`);
    });
  }
  if (problems.length > 0) {
    throw new BatchRefusedError(`Nothing was sent, because ${problems.length === 1 ? 'a row does' : 'rows do'} not pass the check: ${problems.slice(0, 20).join('; ')}${problems.length > 20 ? `; and ${problems.length - 20} more` : ''}.`);
  }

  const outcomes: BatchItemOutcome[] = new Array(items.length);
  const settle = (index: number, answer: BatchRowAnswer) => {
    outcomes[index] =
      answer.status === 'ok'
        ? { index, status: 'ok', ...(answer.result === undefined ? {} : { result: answer.result }) }
        : { index, status: answer.status, reason: answer.reason, ...(answer.httpStatus === undefined ? {} : { httpStatus: answer.httpStatus }) };
  };
  let stoppedBy: number | undefined;
  /** The status (or 0 for a `stopOn` error) after which no more rows are sent. */
  const stopsAt = (error: unknown): number | undefined => {
    const status = errorStatus(error);
    if (status !== undefined && STOP_STATUSES.has(status)) return status;
    return options.stopOn?.(error) === true ? 0 : undefined;
  };

  if (options.sendAll) {
    const size = options.chunkSize ?? items.length;
    if (!Number.isInteger(size) || size < 1) throw new Error('chunkSize must be a positive integer.');
    for (let first = 0; first < items.length; first += size) {
      const chunk = items.slice(first, first + size);
      if (stoppedBy !== undefined) {
        chunk.forEach((_, offset) => settle(first + offset, { status: 'failed', reason: notSentAfter(stoppedBy as number) }));
        continue;
      }
      let answers: unknown;
      try {
        answers = await options.sendAll(chunk, first);
      } catch (error) {
        const answer = rowOutcomeOfError(error, options.describeError, options.notSent);
        chunk.forEach((_, offset) => settle(first + offset, answer));
        stoppedBy = stopsAt(error);
        continue;
      }
      const list: readonly unknown[] = Array.isArray(answers) ? answers : [];
      chunk.forEach((_, offset) => {
        const answer = list[offset] as BatchRowAnswer | undefined;
        const known = typeof answer === 'object' && answer !== null && ['ok', 'failed', 'unknown'].includes(answer.status);
        settle(first + offset, known ? (answer as BatchRowAnswer) : { status: 'unknown', reason: NO_ROW_OUTCOME });
        // A row refused for the key, its rights or the rate limit: the next chunks are not sent.
        const status = known && answer?.status !== 'ok' ? answer?.httpStatus : undefined;
        if (stoppedBy === undefined && status !== undefined && STOP_STATUSES.has(status)) stoppedBy = status;
      });
    }
  } else {
    const sendOne = options.sendOne as (item: I, index: number) => Promise<unknown>;
    const concurrency = Math.min(10, Math.max(1, Math.floor(options.concurrency ?? BATCH_CONCURRENCY)));
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const index = next++;
        if (stoppedBy !== undefined) {
          settle(index, { status: 'failed', reason: notSentAfter(stoppedBy) });
          continue;
        }
        try {
          const result = await sendOne(items[index] as I, index);
          settle(index, { status: 'ok', result });
        } catch (error) {
          settle(index, rowOutcomeOfError(error, options.describeError, options.notSent));
          if (stoppedBy === undefined) stoppedBy = stopsAt(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  }

  return {
    total: items.length,
    ok: outcomes.filter(o => o.status === 'ok').length,
    failed: outcomes.filter(o => o.status === 'failed').length,
    unknown: outcomes.filter(o => o.status === 'unknown').length,
    items: outcomes,
  };
}

/** True when nothing can have happened: every row certainly failed. Only then is the call an error. */
export function batchChangedNothing(outcome: BatchOutcome): boolean {
  return outcome.ok === 0 && outcome.unknown === 0;
}

const MAX_LISTED_ROWS = 20;

/**
 * The summary of a batch for the AI, in English like every tool text. It says how many rows were carried out, which
 * failed and why, and which have an unknown outcome and must be checked in the system before they are repeated. It
 * says that nothing changed only when every row certainly failed.
 */
export function batchSummary(outcome: BatchOutcome): string {
  const { total, ok, failed, unknown } = outcome;
  const rows = (n: number) => (n === 1 ? '1 row' : `${n} rows`);
  const listed = (status: BatchStatus) => {
    const found = outcome.items.filter(o => o.status === status);
    const shown = found.slice(0, MAX_LISTED_ROWS).map(o => `items[${o.index}]: ${o.reason ?? status}`);
    return `${shown.join('; ')}${found.length > MAX_LISTED_ROWS ? `; and ${found.length - MAX_LISTED_ROWS} more` : ''}`;
  };
  if (ok === total) return total === 1 ? 'The row was carried out.' : `All ${total} rows were carried out.`;
  if (failed === total) {
    return `None of the ${rows(total)} was carried out, so this call changed nothing. ${listed('failed')}.`;
  }
  const parts = [`${ok} of ${rows(total)} were carried out.`];
  if (unknown > 0) {
    parts.push(
      `${rows(unknown)} may have been carried out (outcome unknown): check them in the system before repeating them. ${listed('unknown')}.`,
    );
  }
  if (failed > 0) parts.push(`${rows(failed)} failed and were not carried out; only these may be repeated. ${listed('failed')}.`);
  return parts.join(' ');
}
