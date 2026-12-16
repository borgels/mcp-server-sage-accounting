import { z } from 'zod/v4';
import { ActAsRefusedError } from '../act-as.js';
import { rowWrite, runBatch, type BatchOutcome, type BatchRowAnswer } from '../batch.js';
import { formatUnknownError, nestedFailuresAsStatus, nestedFailureText } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';
import { redactInScope } from './policy.js';

/**
 * Upstream API calls. Keep these thin: build the path from validated input,
 * call the client, return the response. Every caller-supplied path segment
 * goes through encodePathParam.
 */

export async function getItem(
  client: UpstreamClient,
  input: { itemId: string; includeHistory?: boolean },
): Promise<unknown> {
  const path = `/items/${encodePathParam(input.itemId, 'itemId')}`;
  // Failures the API reports inside a successful body (`metadata.error`, `failures[].error`) become status-only text.
  const item = nestedFailuresAsStatus(await client.get(path));
  if (!input.includeHistory) {
    return item;
  }
  // A combined read: the item is returned even when its history cannot be read. The failure is kept as
  // nestedFailureText (the status, or a fixed text), never as the error's message.
  const history = await client
    .get(`${path}/history`)
    .then(nestedFailuresAsStatus, (error: unknown) => ({ error: nestedFailureText(error) }));
  return { item, history };
}

export async function createItem(
  client: UpstreamClient,
  input: { name: string; description?: string },
): Promise<unknown> {
  return nestedFailuresAsStatus(await client.post('/items', { name: input.name, description: input.description }));
}

/** Our text for a row's error, redacted with the call's redactor. */
const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));

/**
 * A refusal to act as the person sends nothing, and no later row would fare better. A server that acts as the person
 * resolves them once before runBatch; these two cover a refusal that can only come per row.
 */
const actAsRefused = (error: unknown): boolean => error instanceof ActAsRefusedError;

/**
 * Batch without a vendor batch endpoint (src/batch.ts): each row is its own POST, a few at a time. Most APIs have no
 * batch create, so this is the pattern for most systems.
 */
export async function createItems(
  client: UpstreamClient,
  input: { items: Array<{ name: string; description?: string }> },
): Promise<BatchOutcome> {
  return runBatch(input.items, {
    // Checks beyond the schema, before anything is sent: here, two rows with the same name would make two items.
    check: (item, index) =>
      input.items.findIndex(other => other.name === item.name) !== index ? 'the same name as an earlier row' : undefined,
    // createItem makes exactly one request, the write: an error from it tells the row's outcome by its status.
    sendOne: item => rowWrite(createItem(client, item)),
    describeError,
    notSent: actAsRefused,
    stopOn: actAsRefused,
  });
}

/** One row of example_set_item_prices. */
export const itemPriceRow = z.strictObject({
  itemId: z.string().trim().min(1).max(200).describe('Item id.'),
  price: z
    .string()
    .regex(/^\d{1,12}\.\d{2}$/)
    .describe('New price excluding VAT, as a decimal string with two decimals ("149.00").'),
});

/** The example API's batch endpoint takes at most this many rows per request. */
export const PRICE_BATCH_CHUNK = 100;

const NO_ROW_OUTCOME = "The system's answer did not give this row's outcome; it may have been carried out.";

/**
 * Batch with a vendor batch endpoint (src/batch.ts): `POST /items/batch` takes up to 100 rows and answers one result
 * per row, in order, as `{ results: [{ status, item? }] }`. A row the endpoint answers with a 4xx was refused; any other
 * status, or no answer for the row, leaves it unknown.
 */
export async function setItemPrices(
  client: UpstreamClient,
  input: { items: Array<{ itemId: string; price: string }> },
): Promise<BatchOutcome> {
  return runBatch(input.items, {
    check: (item, index) =>
      input.items.findIndex(other => other.itemId === item.itemId) !== index ? 'the same item as an earlier row' : undefined,
    sendAll: async rows => {
      const answer = (await rowWrite(
        client.post('/items/batch', { update: rows.map(row => ({ id: row.itemId, price: row.price })) }),
      )) as { results?: unknown } | null;
      const results = Array.isArray(answer?.results) ? answer.results : [];
      return rows.map((_, offset): BatchRowAnswer => rowAnswer(results[offset]));
    },
    chunkSize: PRICE_BATCH_CHUNK,
    describeError,
    notSent: actAsRefused,
    stopOn: actAsRefused,
  });
}

/** One row of the batch endpoint's answer, as an outcome. Anything not in the documented form is unknown. */
function rowAnswer(value: unknown): BatchRowAnswer {
  if (typeof value !== 'object' || value === null) return { status: 'unknown', reason: NO_ROW_OUTCOME };
  const { status, item } = value as { status?: unknown; item?: unknown };
  if (typeof status !== 'number' || !Number.isInteger(status)) return { status: 'unknown', reason: NO_ROW_OUTCOME };
  if (status >= 200 && status < 300) return { status: 'ok', result: nestedFailuresAsStatus(item ?? null) };
  const reason = `Example API refused the row with HTTP ${status}`;
  if (status >= 400 && status < 500 && status !== 408) return { status: 'failed', reason, httpStatus: status };
  return { status: 'unknown', reason: `Example API answered the row with HTTP ${status}; it may have been carried out`, httpStatus: status };
}
