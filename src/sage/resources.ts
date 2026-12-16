import { z } from 'zod/v4';
import { SageHttpError } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import { FORBIDDEN_WRITE_KEY, type QueryValue, type UpstreamClient } from './client.js';
import {
  codeInName,
  currentFinancialYear,
  date,
  link,
  money,
  text,
  type FinancialYear,
  type FinancialYearSettings,
} from './values.js';

/** Most items Sage returns per page. */
export const PAGE_SIZE = 200;
/** Most pages a summarising tool reads (10,000 records); more is reported as `complete: false`. */
export const MAX_PAGES = 50;

interface Page {
  $items?: unknown;
  $next?: unknown;
  $total?: unknown;
}

/** One page of a list, as Sage gives it, with the total when Sage gives one. */
export async function listPage(
  client: UpstreamClient,
  path: string,
  query: Record<string, QueryValue>,
  page: number,
  pageSize: number,
): Promise<{ items: Record<string, unknown>[]; total: number | null; hasMore: boolean }> {
  const answer = await client.get<Page>(path, { ...query, page, items_per_page: pageSize });
  const items = Array.isArray(answer?.$items) ? (answer.$items as Record<string, unknown>[]) : [];
  const total = typeof answer?.$total === 'number' ? answer.$total : null;
  return { items, total, hasMore: Boolean(answer?.$next) && items.length > 0 };
}

/**
 * Every page of a list, up to MAX_PAGES. Nothing is kept between calls: Sage's data is read for this answer only.
 * `complete` is false when there were more pages than read.
 */
export async function listAll(
  client: UpstreamClient,
  path: string,
  query: Record<string, QueryValue> = {},
  maxPages: number = MAX_PAGES,
): Promise<{ items: Record<string, unknown>[]; complete: boolean }> {
  const items: Record<string, unknown>[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const result = await listPage(client, path, query, page, PAGE_SIZE);
    items.push(...result.items);
    if (!result.hasMore) return { items, complete: true };
  }
  return { items, complete: false };
}

/** A record by id. */
export async function getRecord(client: UpstreamClient, collection: string, id: string, query?: Record<string, QueryValue>) {
  return client.get<Record<string, unknown>>(`/${collection}/${encodePathParam(id)}`, query);
}

/**
 * A copy of Sage's data without bank details (a contact's or a bank account's account number, sort code, IBAN, BIC
 * and account name): they are never shown and never sent.
 */
export function withoutBankDetails(value: unknown, depth = 0): unknown {
  if (depth > 64) return '[nested too deep]';
  if (Array.isArray(value)) return value.map(entry => withoutBankDetails(entry, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !FORBIDDEN_WRITE_KEY.test(key))
      .map(([key, entry]) => [key, withoutBankDetails(entry, depth + 1)]),
  );
}

/** The business's financial settings: the financial year and the base currency. */
export interface BusinessSettings extends FinancialYearSettings {
  readonly currency: string;
  readonly lockdownDate: string | null;
  readonly accountingType: string | null;
  readonly vatScheme: string | null;
  readonly vatReturnFrequency: string | null;
}

/**
 * The financial settings, or null when the signed-in user may not read them: financial_settings needs access to the
 * Settings area in Sage, which a user with access to sales or contacts only does not have.
 */
export async function businessSettingsOrNull(client: UpstreamClient): Promise<BusinessSettings | null> {
  try {
    return await businessSettings(client);
  } catch (error) {
    if (error instanceof SageHttpError && error.status === 403) return null;
    throw error;
  }
}

export async function businessSettings(client: UpstreamClient): Promise<BusinessSettings> {
  const raw = await client.get<Record<string, unknown>>('/financial_settings');
  const yearEnd = date(raw?.year_end_date);
  if (!yearEnd) throw new Error('Sage gave no financial year end for this business (financial_settings). Nothing was summed.');
  const currency = link(raw?.base_currency)?.id ?? null;
  return {
    yearEnd,
    accountsStart: date(raw?.accounts_start_date),
    currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : 'GBP',
    lockdownDate: date(raw?.year_end_lockdown_date),
    accountingType: text(raw?.accounting_type),
    vatScheme: link(raw?.tax_scheme)?.id ?? null,
    vatReturnFrequency: link(raw?.tax_return_frequency)?.id ?? null,
  };
}

// ---------------------------------------------------------------------------
// Fixed forms

export const partyShape = z.object({ id: z.string(), name: z.string().nullable() }).nullable();
export const amount = z.string().nullable().describe('Decimal string with two decimals, in `currency`.');
export const financialYearShape = z.object({
  start: z.string(),
  end: z.string(),
  fromAccountsStart: z
    .boolean()
    .describe('True when the year is taken to start when the accounts in Sage start (a short or long first year). Sage cannot tell whether the first accounting period started then: give fromDate when it did not.'),
});

export const artefactShape = z.object({
  id: z.string(),
  number: z.string().nullable().describe('Invoice, credit note or quote number as Sage shows it.'),
  contact: partyShape,
  date: z.string().nullable(),
  dueDate: z.string().nullable().describe('Due date (expiry date for a quote).'),
  status: z.string().nullable().describe('Sage status id: DRAFT, UNPAID, PART_PAID, PAID, VOID, DISPUTED, PRO_FORMA, PENDING, DECLINED, ...'),
  currency: z.string().nullable(),
  net: amount,
  tax: amount,
  total: amount,
  outstanding: amount.describe('Still to be paid, in the document currency.'),
  reference: z.string().nullable(),
  daysOverdue: z.number().int().nullable().describe('Days past the due date on the day of the answer; null when not due, paid or without a due date.'),
});
export type Artefact = z.infer<typeof artefactShape>;

export const lineShape = z.object({
  description: z.string().nullable(),
  quantity: z.string().nullable(),
  unitPrice: z.string().nullable(),
  net: amount,
  tax: amount,
  total: amount,
  ledgerAccount: partyShape,
  taxRate: partyShape,
  product: partyShape,
  service: partyShape,
});

/** Days past due on `asOf`, for a document that is still open. */
export function daysOverdue(dueDate: string | null, status: string | null, outstanding: string | null, asOf: string): number | null {
  if (!dueDate || !outstanding || outstanding === '0.00' || status === 'PAID' || status === 'VOID' || status === 'DRAFT') return null;
  const days = Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${dueDate}T00:00:00Z`)) / 86_400_000);
  return days > 0 ? days : null;
}

/** A sales or purchase invoice, credit note or quote in the fixed form. */
export function artefact(raw: Record<string, unknown>, asOf: string): Artefact {
  const status = link(raw.status)?.id ?? null;
  const dueDate = date(raw.due_date) ?? date(raw.expiry_date);
  const outstanding = money(raw.outstanding_amount);
  const number =
    text(raw.invoice_number) ?? text(raw.credit_note_number) ?? text(raw.quote_number) ?? text(raw.estimate_number) ?? text(raw.displayed_as);
  return {
    id: String(raw.id ?? ''),
    number,
    contact: link(raw.contact),
    date: date(raw.date),
    dueDate,
    status,
    currency: link(raw.currency)?.id ?? null,
    net: money(raw.net_amount),
    tax: money(raw.tax_amount),
    total: money(raw.total_amount),
    outstanding,
    reference: text(raw.reference) ?? text(raw.vendor_reference),
    daysOverdue: daysOverdue(dueDate, status, outstanding, asOf),
  };
}

export function lines(raw: unknown): z.infer<typeof lineShape>[] {
  return (Array.isArray(raw) ? raw : []).map(entry => {
    const line = (entry ?? {}) as Record<string, unknown>;
    return {
      description: text(line.description),
      quantity: typeof line.quantity === 'number' || typeof line.quantity === 'string' ? String(line.quantity) : null,
      unitPrice: typeof line.unit_price === 'number' || typeof line.unit_price === 'string' ? String(line.unit_price) : null,
      net: money(line.net_amount),
      tax: money(line.tax_amount),
      total: money(line.total_amount),
      ledgerAccount: link(line.ledger_account),
      taxRate: link(line.tax_rate),
      product: link(line.product),
      service: link(line.service),
    };
  });
}

/** The attributes asked for in lists of artefacts: what the fixed form needs and nothing more. */
export const ARTEFACT_ATTRIBUTES =
  'contact,date,due_date,status,currency,net_amount,tax_amount,total_amount,outstanding_amount,base_currency_outstanding_amount,reference,invoice_number,credit_note_number,vendor_reference';

export const QUOTE_ATTRIBUTES = 'contact,date,expiry_date,status,currency,net_amount,tax_amount,total_amount,reference,quote_number,estimate_number';

/** A ledger account in a short form. */
export function ledgerAccount(raw: Record<string, unknown>) {
  const name = text(raw.displayed_as);
  const code = raw.nominal_code;
  return {
    id: String(raw.id ?? ''),
    code: typeof code === 'number' || typeof code === 'string' ? String(code) : codeInName(name),
    name: text(raw.name) ?? name,
    type: link(raw.ledger_account_type)?.id ?? null,
  };
}

/**
 * A ledger account given as Sage's id or as its nominal code ("4000"). A code is looked up in this business's chart
 * of accounts (one read, nothing kept).
 */
export async function resolveLedgerAccount(client: UpstreamClient, value: string, cache?: Map<string, string>): Promise<string> {
  const given = value.trim();
  if (/^[0-9a-f]{32}$/i.test(given)) return given.toLowerCase();
  if (!/^\d{1,8}$/.test(given)) throw new Error('A ledger account is a Sage id (32 hexadecimal characters) or a nominal code of digits.');
  const known = cache?.get(given);
  if (known) return known;
  const { items } = await listAll(client, '/ledger_accounts', { search: given, attributes: 'nominal_code' }, 5);
  // Nominal codes are numbers in Sage: "0031" and 31 are the same account.
  const matches = items.filter(item => {
    const code = item.nominal_code ?? codeInName(text(item.displayed_as));
    return code !== null && code !== undefined && String(code) !== '' && Number(code) === Number(given);
  });
  if (matches.length !== 1) {
    throw new Error(`No single ledger account has nominal code ${given} in this business. Use list_ledger_accounts to find it.`);
  }
  const id = String((matches[0] as Record<string, unknown>).id);
  cache?.set(given, id);
  return id;
}

/** The current financial year, as a plain object for answers. */
export function yearOf(settings: BusinessSettings): FinancialYear {
  return currentFinancialYear(settings);
}
