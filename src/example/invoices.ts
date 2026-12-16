import { z } from 'zod/v4';
import { nestedFailuresAsStatus } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';

/**
 * A tool with a fixed answer form (outputSchema): the handler maps the vendor's response into exactly this shape, so a
 * host and the AI read amounts and dates the same way every time. Conventions for every server:
 *
 * - Amounts as decimal strings with a dot and exactly two decimals ("12400.50"), next to an ISO 4217 currency code.
 *   Never a float: 0.1 + 0.2 is not 0.3. When the vendor gives integers in minor units, or a currency has another
 *   number of decimals than two (JPY 0, KWD 3), give integers in minor units with the currency instead and name the
 *   field so (`totalMinor`).
 * - Dates as ISO 8601 dates ("2026-11-27"), timestamps as ISO 8601 with an offset.
 * - A value the vendor did not give is `null`, never left out, so the form is the same for every record.
 * - Ids as strings, even when the vendor uses numbers.
 * - The answer is an object at the root; a list goes in a field (`{ invoices: [...] }`).
 */

const DECIMAL = /^-?\d+\.\d{2}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;

/** The answer of example_get_invoice. Strict: a field the handler does not map is a bug, not data. */
export const invoiceOutputShape = {
  id: z.string().describe('Invoice id.'),
  number: z.string().nullable().describe('Invoice number as shown on the invoice.'),
  date: z.string().regex(ISO_DATE).nullable().describe('Invoice date, ISO 8601 (YYYY-MM-DD).'),
  dueDate: z.string().regex(ISO_DATE).nullable().describe('Due date, ISO 8601 (YYYY-MM-DD).'),
  currency: z.string().regex(CURRENCY).nullable().describe('ISO 4217 currency code.'),
  total: z.string().regex(DECIMAL).nullable().describe('Total including VAT, as a decimal string with two decimals.'),
};

/**
 * An amount as a decimal string with two decimals. A numeric string is padded as text, never through a float. Anything
 * with more decimals than two is null rather than rounded: a string such as "1.005", and a number that is not a whole
 * number of hundredths (or too large to write without an exponent).
 */
export function decimalString(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e15) return null;
    const hundredths = Math.round(value * 100);
    return Math.abs(value * 100 - hundredths) < 1e-6 ? (hundredths / 100).toFixed(2) : null;
  }
  if (typeof value !== 'string') return null;
  const match = /^(-?\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  return `${match[1]}.${(match[2] ?? '').padEnd(2, '0')}`;
}

/** The date part of an ISO 8601 date or timestamp; null for anything else. */
export function isoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(value.trim());
  return match?.[1] ?? null;
}

function text(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function currency(value: unknown): string | null {
  return typeof value === 'string' && CURRENCY.test(value.trim().toUpperCase()) ? value.trim().toUpperCase() : null;
}

export async function getInvoice(client: UpstreamClient, input: { invoiceId: string }): Promise<unknown> {
  const raw = nestedFailuresAsStatus(await client.get(`/invoices/${encodePathParam(input.invoiceId, 'invoiceId')}`));
  const invoice = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  return {
    id: text(invoice.id) ?? input.invoiceId,
    number: text(invoice.number),
    date: isoDate(invoice.issueDate),
    dueDate: isoDate(invoice.dueDate),
    currency: currency(invoice.currency),
    total: decimalString(invoice.total),
  };
}
