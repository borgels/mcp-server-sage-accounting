import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import {
  amount,
  ARTEFACT_ATTRIBUTES,
  artefact,
  artefactShape,
  businessSettings,
  businessSettingsOrNull,
  financialYearShape,
  ledgerAccount,
  listAll,
  resolveLedgerAccount,
  type Artefact,
  type BusinessSettings,
} from './resources.js';
import {
  addDays,
  codeInName,
  currentFinancialYear,
  daysBetween,
  financialYearOf,
  fromMinor,
  link,
  money,
  previousFinancialYear,
  text,
  toMinor,
  today,
  date as dateOf,
  type FinancialYear,
} from './values.js';

/** Open statuses of an invoice or credit note: something is still to be paid or allocated. */
const OPEN_STATUSES = ['UNPAID', 'PART_PAID'] as const;
/** A purchase invoice the business disputes is still owed until it is settled or credited. */
const OPEN_PURCHASE_STATUSES = [...OPEN_STATUSES, 'DISPUTED'] as const;
const openStatusesOf = (path: string): readonly string[] => (path.startsWith('/purchase_') ? OPEN_PURCHASE_STATUSES : OPEN_STATUSES);

/** The open documents of a kind, every page, each status asked for separately. */
async function openDocuments(
  client: UpstreamClient,
  path: string,
  contactId: string | undefined,
): Promise<{ items: Record<string, unknown>[]; complete: boolean }> {
  const items: Record<string, unknown>[] = [];
  let complete = true;
  for (const status of openStatusesOf(path)) {
    const part = await listAll(client, path, { status_id: status, contact_id: contactId, attributes: ARTEFACT_ATTRIBUTES });
    items.push(...part.items);
    complete &&= part.complete;
  }
  return { items, complete };
}

/** Outstanding in the base currency, in minor units: Sage's base-currency figure, else the document's own. */
function outstandingMinor(raw: Record<string, unknown>): number {
  return toMinor(raw.base_currency_outstanding_amount) ?? toMinor(raw.outstanding_amount) ?? 0;
}

const BUCKETS = ['notDue', 'days1to30', 'days31to60', 'days61to90', 'over90'] as const;
type Bucket = (typeof BUCKETS)[number];

function bucketOf(dueDate: string | null, asOf: string): Bucket {
  if (!dueDate) return 'notDue';
  const days = daysBetween(dueDate, asOf);
  if (days <= 0) return 'notDue';
  if (days <= 30) return 'days1to30';
  if (days <= 60) return 'days31to60';
  if (days <= 90) return 'days61to90';
  return 'over90';
}

const bucketsShape = z.object({
  notDue: z.string(),
  days1to30: z.string(),
  days31to60: z.string(),
  days61to90: z.string(),
  over90: z.string(),
});

const partyBalanceShape = z.object({
  contact: z.object({ id: z.string(), name: z.string().nullable() }),
  outstanding: z.string().describe('Open invoices less open credit notes, in the base currency.'),
  overdue: z.string().describe('The part of the open invoices past their due date.'),
  overdueBeyond: z.string().describe('The part more than `minDaysOverdue` days past due (equals overdue when it is 0).'),
  buckets: bucketsShape,
  openInvoices: z.number().int(),
  openCreditNotes: z.number().int(),
  oldestDueDate: z.string().nullable(),
  maxDaysOverdue: z.number().int(),
});

export const balancesOutputShape = {
  asOf: z.string(),
  currency: z.string().nullable().describe('The base currency of the business (null when the user may not read its settings); documents in another currency are counted by their base-currency amount.'),
  minDaysOverdue: z.number().int(),
  totals: z.object({ outstanding: z.string(), overdue: z.string(), overdueBeyond: z.string(), buckets: bucketsShape }),
  contacts: z.array(partyBalanceShape).describe('Largest outstanding first. With minDaysOverdue above 0, only contacts with something that far overdue.'),
  contactCount: z.number().int(),
  complete: z.boolean().describe('False when there were more documents than one answer reads; the sums are then too low.'),
};

/**
 * Open balances per customer or supplier on a day: open invoices (unpaid and part paid) less open credit notes, with
 * the overdue part split by age. One read of each list, nothing kept.
 */
export async function partyBalances(
  client: UpstreamClient,
  side: 'sales' | 'purchase',
  input: { asOf?: string; minDaysOverdue?: number; contactId?: string; limit?: number },
) {
  const asOf = input.asOf ?? today();
  const minDays = input.minDaysOverdue ?? 0;
  const settings = await businessSettingsOrNull(client);
  const invoices = await openDocuments(client, side === 'sales' ? '/sales_invoices' : '/purchase_invoices', input.contactId);
  const credits = await openDocuments(client, side === 'sales' ? '/sales_credit_notes' : '/purchase_credit_notes', input.contactId);

  interface Acc {
    contact: { id: string; name: string | null };
    outstanding: number;
    overdue: number;
    beyond: number;
    buckets: Record<Bucket, number>;
    invoices: number;
    credits: number;
    oldest: string | null;
    maxDays: number;
  }
  const byContact = new Map<string, Acc>();
  const accOf = (raw: Record<string, unknown>): Acc => {
    const contact = link(raw.contact) ?? { id: 'unknown', name: null };
    let acc = byContact.get(contact.id);
    if (!acc) {
      acc = {
        contact,
        outstanding: 0,
        overdue: 0,
        beyond: 0,
        buckets: { notDue: 0, days1to30: 0, days31to60: 0, days61to90: 0, over90: 0 },
        invoices: 0,
        credits: 0,
        oldest: null,
        maxDays: 0,
      };
      byContact.set(contact.id, acc);
    }
    return acc;
  };
  for (const raw of invoices.items) {
    const acc = accOf(raw);
    const open = outstandingMinor(raw);
    const due = dateOf(raw.due_date);
    const bucket = bucketOf(due, asOf);
    const days = due ? Math.max(0, daysBetween(due, asOf)) : 0;
    acc.outstanding += open;
    acc.buckets[bucket] += open;
    acc.invoices += 1;
    if (bucket !== 'notDue') acc.overdue += open;
    if (days > minDays) acc.beyond += open;
    if (due && (!acc.oldest || due < acc.oldest) && open !== 0) acc.oldest = due;
    acc.maxDays = Math.max(acc.maxDays, open !== 0 ? days : 0);
  }
  for (const raw of credits.items) {
    const acc = accOf(raw);
    const open = outstandingMinor(raw);
    acc.outstanding -= open;
    acc.buckets.notDue -= open;
    acc.credits += 1;
  }
  let all = [...byContact.values()];
  if (minDays > 0) all = all.filter(acc => acc.beyond > 0);
  all.sort((a, b) => b.outstanding - a.outstanding);
  const totals = { outstanding: 0, overdue: 0, beyond: 0, buckets: { notDue: 0, days1to30: 0, days31to60: 0, days61to90: 0, over90: 0 } };
  for (const acc of all) {
    totals.outstanding += acc.outstanding;
    totals.overdue += acc.overdue;
    totals.beyond += acc.beyond;
    for (const bucket of BUCKETS) totals.buckets[bucket] += acc.buckets[bucket];
  }
  const asText = (buckets: Record<Bucket, number>) =>
    Object.fromEntries(BUCKETS.map(bucket => [bucket, fromMinor(buckets[bucket])])) as Record<Bucket, string>;
  const limit = input.limit ?? 100;
  return {
    asOf,
    currency: settings?.currency ?? null,
    minDaysOverdue: minDays,
    totals: {
      outstanding: fromMinor(totals.outstanding),
      overdue: fromMinor(totals.overdue),
      overdueBeyond: fromMinor(minDays > 0 ? totals.beyond : totals.overdue),
      buckets: asText(totals.buckets),
    },
    contacts: all.slice(0, limit).map(acc => ({
      contact: acc.contact,
      outstanding: fromMinor(acc.outstanding),
      overdue: fromMinor(acc.overdue),
      overdueBeyond: fromMinor(minDays > 0 ? acc.beyond : acc.overdue),
      buckets: asText(acc.buckets),
      openInvoices: acc.invoices,
      openCreditNotes: acc.credits,
      oldestDueDate: acc.oldest,
      maxDaysOverdue: acc.maxDays,
    })),
    contactCount: all.length,
    complete: invoices.complete && credits.complete,
  };
}

export const agingOutputShape = {
  ...balancesOutputShape,
  invoices: z.array(artefactShape).describe('The open invoices more than minDaysOverdue days past due, oldest due date first (at most `limit`).'),
};

/** Aged receivables: balances per customer, plus the invoices that are overdue beyond the given number of days. */
export async function receivablesAging(client: UpstreamClient, input: { asOf?: string; minDaysOverdue?: number; contactId?: string; limit?: number }) {
  const asOf = input.asOf ?? today();
  const minDays = input.minDaysOverdue ?? 0;
  const balances = await partyBalances(client, 'sales', input);
  // The invoices themselves, read again in the same form: the balances only hold sums.
  const { items } = await openDocuments(client, '/sales_invoices', input.contactId);
  const invoices = items
    .map(raw => artefact(raw, asOf))
    .filter(invoice => invoice.dueDate !== null && daysBetween(invoice.dueDate, asOf) > minDays)
    .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
  return { ...balances, invoices: invoices.slice(0, input.limit ?? 100) };
}

// ---------------------------------------------------------------------------
// Lists of invoices with totals

export const invoiceListOutputShape = {
  asOf: z.string(),
  invoices: z.array(artefactShape),
  count: z.number().int().describe('Invoices in this answer.'),
  totals: z
    .array(z.object({ currency: z.string(), total: z.string(), outstanding: z.string() }))
    .describe('Sums of the invoices in this answer, per currency.'),
  complete: z.boolean().describe('False when more invoices match than one answer holds; ask with narrower dates or a contact.'),
};

/**
 * Sales or purchase invoices with filters, in the fixed form and with sums per currency. Due-date filters are applied
 * to the open invoices Sage gives (Sage filters on the invoice date only).
 */
export async function listInvoices(
  client: UpstreamClient,
  path: '/sales_invoices' | '/purchase_invoices' | '/sales_credit_notes' | '/purchase_credit_notes',
  input: {
    contactId?: string;
    status?: string;
    openOnly?: boolean;
    fromDate?: string;
    toDate?: string;
    dueFrom?: string;
    dueTo?: string;
    overdueOnly?: boolean;
    search?: string;
    limit?: number;
  },
) {
  const asOf = today();
  const base = {
    contact_id: input.contactId,
    from_date: input.fromDate,
    to_date: input.toDate,
    search: input.search,
    attributes: ARTEFACT_ATTRIBUTES,
  };
  const openOnly = input.openOnly || input.overdueOnly || input.dueFrom !== undefined || input.dueTo !== undefined;
  const statuses: (string | undefined)[] = input.status ? [input.status] : openOnly ? [...openStatusesOf(path)] : [undefined];
  const raw: Record<string, unknown>[] = [];
  let complete = true;
  for (const status of statuses) {
    const part = await listAll(client, path, { ...base, status_id: status }, 10);
    raw.push(...part.items);
    complete &&= part.complete;
  }
  let invoices = raw.map(entry => artefact(entry, asOf));
  if (input.dueFrom) invoices = invoices.filter(invoice => invoice.dueDate !== null && invoice.dueDate >= (input.dueFrom as string));
  if (input.dueTo) invoices = invoices.filter(invoice => invoice.dueDate !== null && invoice.dueDate <= (input.dueTo as string));
  if (input.overdueOnly) invoices = invoices.filter(invoice => (invoice.daysOverdue ?? 0) > 0);
  invoices.sort((a, b) => String(a.dueDate ?? a.date).localeCompare(String(b.dueDate ?? b.date)));
  const limit = input.limit ?? 100;
  const shown = invoices.slice(0, limit);
  return {
    asOf,
    invoices: shown,
    count: shown.length,
    totals: sumsPerCurrency(shown),
    complete: complete && invoices.length <= limit,
  };
}

function sumsPerCurrency(documents: Artefact[]) {
  const sums = new Map<string, { total: number; outstanding: number }>();
  for (const document of documents) {
    const currency = document.currency ?? 'unknown';
    const sum = sums.get(currency) ?? { total: 0, outstanding: 0 };
    sum.total += toMinor(document.total) ?? 0;
    sum.outstanding += toMinor(document.outstanding) ?? 0;
    sums.set(currency, sum);
  }
  return [...sums].map(([currency, sum]) => ({ currency, total: fromMinor(sum.total), outstanding: fromMinor(sum.outstanding) }));
}

// ---------------------------------------------------------------------------
// Periods

/**
 * The period a report covers: the dates given, else the financial year chosen (`current` or `previous`), else the
 * current financial year. A `toDate` alone runs from the start of the financial year that holds it. Never the
 * calendar year.
 */
export const SETTINGS_NOT_READABLE =
  'The signed-in user may not read the business’s financial settings in Sage (the Settings area), so its financial year is not known. Give fromDate and toDate.';

export function periodOf(
  settings: BusinessSettings | null,
  input: { fromDate?: string; toDate?: string; financialYear?: 'current' | 'previous' },
): { from: string; to: string; financialYear: FinancialYear | null } {
  if (input.fromDate && input.toDate) {
    if (input.fromDate > input.toDate) throw new Error('fromDate is after toDate.');
    return { from: input.fromDate, to: input.toDate, financialYear: settings ? (financialYearOf(input.toDate, settings) ?? null) : null };
  }
  if (!settings) throw new Error(SETTINGS_NOT_READABLE);
  if (input.financialYear === 'previous' && !input.fromDate && !input.toDate) {
    const year = previousFinancialYear(settings);
    if (!year) throw new Error('The business has no earlier financial year in Sage: its accounts start in the current one.');
    return { from: year.start, to: year.end, financialYear: year };
  }
  if (input.toDate) {
    const year = financialYearOf(input.toDate, settings);
    if (!year) throw new Error('That date is before the accounts in this business start.');
    return { from: year.start, to: input.toDate, financialYear: year };
  }
  const year = currentFinancialYear(settings);
  if (input.fromDate) return { from: input.fromDate, to: year.end, financialYear: year };
  return { from: year.start, to: year.end, financialYear: year };
}

// ---------------------------------------------------------------------------
// Trial balance

const debitCredit = z.object({ debit: z.string(), credit: z.string() });

export const trialBalanceOutputShape = {
  from: z.string(),
  to: z.string(),
  financialYear: financialYearShape.nullable().describe('The financial year the period ends in, from the business’s own financial settings.'),
  currency: z.string().nullable().describe('The base currency; null when the user may not read the business’s settings in Sage.'),
  accounts: z.array(
    z.object({
      id: z.string(),
      code: z.string().nullable(),
      name: z.string().nullable(),
      opening: debitCredit,
      movement: debitCredit,
      closing: debitCredit,
    }),
  ),
  totals: z.object({ opening: debitCredit, movement: debitCredit, closing: debitCredit }),
  balanced: z.boolean().describe('Whether closing debits equal closing credits.'),
};

/** Sage's trial balance for a period (GET /trial_balance), in the fixed form, with totals. */
export async function trialBalance(client: UpstreamClient, input: { fromDate?: string; toDate?: string; financialYear?: 'current' | 'previous'; hideZero?: boolean }) {
  const settings = await businessSettingsOrNull(client);
  const period = periodOf(settings, input);
  const answer = await client.get<Record<string, unknown>>('/trial_balance', { from_date: period.from, to_date: period.to });
  const rows = Array.isArray(answer?.ledger_accounts) ? (answer.ledger_accounts as Record<string, unknown>[]) : [];
  const sum = { od: 0, oc: 0, md: 0, mc: 0, cd: 0, cc: 0 };
  const pair = (value: unknown) => {
    const record = (value ?? {}) as Record<string, unknown>;
    return { debit: toMinor(record.debit) ?? 0, credit: toMinor(record.credit) ?? 0 };
  };
  const accounts = rows
    .map(row => {
      const name = text(row.displayed_as);
      const opening = pair(row.opening_balance);
      const closing = pair(row.closing_balance);
      const movement = { debit: toMinor(row.debit) ?? 0, credit: toMinor(row.credit) ?? 0 };
      return { row, name, opening, closing, movement };
    })
    .filter(entry => !input.hideZero || [entry.opening, entry.closing, entry.movement].some(p => p.debit !== 0 || p.credit !== 0))
    .map(({ row, name, opening, closing, movement }) => {
      sum.od += opening.debit;
      sum.oc += opening.credit;
      sum.md += movement.debit;
      sum.mc += movement.credit;
      sum.cd += closing.debit;
      sum.cc += closing.credit;
      const asText = (p: { debit: number; credit: number }) => ({ debit: fromMinor(p.debit), credit: fromMinor(p.credit) });
      return {
        id: String(row.id ?? ''),
        code: codeInName(name),
        name: name ? name.replace(/\s*\(\d{1,8}\)\s*$/, '') : null,
        opening: asText(opening),
        movement: asText(movement),
        closing: asText(closing),
      };
    })
    .sort((a, b) => String(a.code ?? '').localeCompare(String(b.code ?? ''), undefined, { numeric: true }));
  return {
    from: period.from,
    to: period.to,
    financialYear: period.financialYear,
    currency: settings?.currency ?? null,
    accounts,
    totals: {
      opening: { debit: fromMinor(sum.od), credit: fromMinor(sum.oc) },
      movement: { debit: fromMinor(sum.md), credit: fromMinor(sum.mc) },
      closing: { debit: fromMinor(sum.cd), credit: fromMinor(sum.cc) },
    },
    balanced: sum.cd === sum.cc,
  };
}

// ---------------------------------------------------------------------------
// Ledger entries

const entryShape = z.object({
  id: z.string(),
  date: z.string().nullable(),
  ledgerAccount: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
  details: z.string().nullable(),
  debit: amount,
  credit: amount,
  transactionType: z.string().nullable(),
  transaction: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
  contact: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
});

export const ledgerEntriesOutputShape = {
  from: z.string(),
  to: z.string(),
  financialYear: financialYearShape.nullable(),
  currency: z.string().nullable().describe('The base currency; null when the user may not read the business’s settings in Sage.'),
  ledgerAccount: z.object({ id: z.string(), code: z.string().nullable(), name: z.string().nullable() }).nullable(),
  entries: z.array(entryShape),
  count: z.number().int().describe('Entries in this answer.'),
  matched: z.number().int().describe('Entries that matched before `limit` was applied.'),
  totals: z.object({ debit: z.string(), credit: z.string(), net: z.string().describe('Debit less credit.') }),
  complete: z.boolean(),
};

function entry(raw: Record<string, unknown>) {
  return {
    id: String(raw.id ?? ''),
    date: dateOf(raw.date),
    ledgerAccount: link(raw.ledger_account),
    details: text(raw.details) ?? text(raw.description) ?? text(raw.displayed_as),
    debit: money(raw.debit),
    credit: money(raw.credit),
    transactionType: link(raw.transaction_type)?.id ?? null,
    transaction: link(raw.transaction),
    contact: link(raw.contact),
  };
}

/**
 * Ledger entries for a period, optionally on one account (an id or a nominal code) and above an amount, with the sums
 * of what matched.
 */
export async function ledgerEntries(
  client: UpstreamClient,
  input: { ledgerAccount?: string; fromDate?: string; toDate?: string; financialYear?: 'current' | 'previous'; minAmount?: string; limit?: number },
) {
  const settings = await businessSettingsOrNull(client);
  const period = periodOf(settings, input);
  let account: { id: string; code: string | null; name: string | null } | null = null;
  let accountId: string | undefined;
  if (input.ledgerAccount) {
    accountId = await resolveLedgerAccount(client, input.ledgerAccount);
    const raw = await client.get<Record<string, unknown>>(`/ledger_accounts/${accountId}`, { attributes: 'nominal_code,name,ledger_account_type' });
    const short = ledgerAccount(raw ?? {});
    account = { id: short.id || accountId, code: short.code, name: short.name };
  }
  const { items, complete } = await listAll(client, '/ledger_entries', {
    from_date: period.from,
    to_date: period.to,
    ledger_account_id: accountId,
    attributes: 'date,ledger_account,details,debit,credit,transaction_type,transaction,contact',
  });
  const min = input.minAmount === undefined ? undefined : (toMinor(input.minAmount) ?? 0);
  const matched = items
    .map(entry)
    .filter(row => min === undefined || Math.max(toMinor(row.debit) ?? 0, toMinor(row.credit) ?? 0) >= min)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  let debit = 0;
  let credit = 0;
  for (const row of matched) {
    debit += toMinor(row.debit) ?? 0;
    credit += toMinor(row.credit) ?? 0;
  }
  const limit = input.limit ?? 200;
  const shown = matched.slice(0, limit);
  return {
    from: period.from,
    to: period.to,
    financialYear: period.financialYear,
    currency: settings?.currency ?? null,
    ledgerAccount: account,
    entries: shown,
    count: shown.length,
    matched: matched.length,
    totals: { debit: fromMinor(debit), credit: fromMinor(credit), net: fromMinor(debit - credit) },
    complete,
  };
}

// ---------------------------------------------------------------------------
// Bank

export const bankAccountsOutputShape = {
  asOf: z.string(),
  accounts: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      type: z.string().nullable(),
      currency: z.string().nullable(),
      balance: amount.describe('The balance in the books (Sage), in the account currency.'),
      ledgerAccount: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
      active: z.boolean().nullable(),
      isDefault: z.boolean().nullable(),
    }),
  ),
  totals: z.array(z.object({ currency: z.string(), balance: z.string() })),
};

/** The business's bank accounts with the balance in the books. Bank details (numbers, sort code, IBAN) are never shown. */
export async function bankAccounts(client: UpstreamClient, input: { includeInactive?: boolean } = {}) {
  const { items } = await listAll(client, '/bank_accounts', {
    attributes: 'bank_account_type,balance,currency,ledger_account,is_active,is_business_default_bank_account',
    filter_inactive_bank_accounts: input.includeInactive ? undefined : true,
  }, 5);
  // An account in the base currency has no currency of its own in Sage's answer.
  const base = (await businessSettingsOrNull(client))?.currency ?? null;
  const accounts = items.map(raw => ({
    id: String(raw.id ?? ''),
    name: text(raw.displayed_as),
    type: link(raw.bank_account_type)?.id ?? null,
    currency: link(raw.currency)?.id ?? base,
    balance: money(raw.balance),
    ledgerAccount: link(raw.ledger_account),
    active: typeof raw.is_active === 'boolean' ? raw.is_active : null,
    isDefault: typeof raw.is_business_default_bank_account === 'boolean' ? raw.is_business_default_bank_account : null,
  }));
  const sums = new Map<string, number>();
  for (const account of accounts) {
    const currency = account.currency ?? 'unknown';
    sums.set(currency, (sums.get(currency) ?? 0) + (toMinor(account.balance) ?? 0));
  }
  return { asOf: today(), accounts, totals: [...sums].map(([currency, balance]) => ({ currency, balance: fromMinor(balance) })) };
}

export const unreconciledOutputShape = {
  asOf: z.string(),
  note: z.string(),
  accounts: z.array(
    z.object({
      bankAccount: z.object({ id: z.string(), name: z.string().nullable() }),
      currency: z.string().nullable(),
      balance: amount,
      lastReconciliation: z
        .object({
          statementDate: z.string().nullable(),
          statementEndBalance: amount,
          reconciledBalance: amount,
          difference: amount,
          status: z.string().nullable(),
        })
        .nullable(),
      since: z.string().describe('The first day of the entries listed: the day after the last reconciled statement, else the start of the financial year.'),
      entries: z.array(entryShape),
      entryCount: z.number().int(),
      moneyIn: z.string(),
      moneyOut: z.string(),
      complete: z.boolean(),
    }),
  ),
};

/**
 * What is not reconciled yet, per bank account: the last bank reconciliation (statement date, balances and the
 * difference) and every entry on the bank account's ledger account after that statement date. Sage's API does not
 * mark single transactions as reconciled, so entries on or before the last statement date that were left out of it
 * are not shown.
 */
export async function unreconciled(client: UpstreamClient, input: { bankAccountId?: string; limit?: number }) {
  const settings = await businessSettingsOrNull(client);
  const { accounts } = await bankAccounts(client, {});
  const chosen = input.bankAccountId ? accounts.filter(account => account.id === input.bankAccountId) : accounts;
  if (input.bankAccountId && chosen.length === 0) throw new Error('No active bank account with that id in this business.');
  const result = [];
  for (const account of chosen) {
    const { items: recs } = await listAll(client, '/bank_reconciliations', {
      bank_account_id: account.id,
      attributes: 'statement_date,statement_end_balance,reconciled_balance,balance_difference,status',
    }, 5);
    const last = recs
      .map(raw => ({
        statementDate: dateOf(raw.statement_date),
        statementEndBalance: money(raw.statement_end_balance),
        reconciledBalance: money(raw.reconciled_balance),
        difference: money(raw.balance_difference),
        status: link(raw.status)?.id ?? null,
      }))
      .filter(rec => rec.statementDate !== null)
      .sort((a, b) => String(b.statementDate).localeCompare(String(a.statementDate)))[0];
    if (!last?.statementDate && !settings) throw new Error(SETTINGS_NOT_READABLE.replace(' Give fromDate and toDate.', ''));
    const since = last?.statementDate ? addDays(last.statementDate, 1) : currentFinancialYear(settings as BusinessSettings).start;
    let entries: ReturnType<typeof entry>[] = [];
    let complete = true;
    if (account.ledgerAccount) {
      const part = await listAll(client, '/ledger_entries', {
        ledger_account_id: account.ledgerAccount.id,
        from_date: since,
        to_date: today(),
        attributes: 'date,ledger_account,details,debit,credit,transaction_type,transaction,contact',
      }, 10);
      entries = part.items.map(entry).sort((a, b) => String(a.date).localeCompare(String(b.date)));
      complete = part.complete;
    }
    let moneyIn = 0;
    let moneyOut = 0;
    for (const row of entries) {
      moneyIn += toMinor(row.debit) ?? 0;
      moneyOut += toMinor(row.credit) ?? 0;
    }
    result.push({
      bankAccount: { id: account.id, name: account.name },
      currency: account.currency,
      balance: account.balance,
      lastReconciliation: last ?? null,
      since,
      entries: entries.slice(0, input.limit ?? 100),
      entryCount: entries.length,
      moneyIn: fromMinor(moneyIn),
      moneyOut: fromMinor(moneyOut),
      complete: complete && entries.length <= (input.limit ?? 100),
    });
  }
  return {
    asOf: today(),
    note: "Sage's API does not mark single transactions as reconciled: the entries listed are those after the last reconciled statement date.",
    accounts: result,
  };
}
