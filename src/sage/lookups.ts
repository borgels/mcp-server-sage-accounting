import { z } from 'zod/v4';
import { nestedFailuresAsStatus, SageHttpError, SageTokenError } from '../errors.js';
import type { UpstreamClient } from './client.js';
import {
  ARTEFACT_ATTRIBUTES,
  artefact,
  artefactShape,
  businessSettings,
  financialYearShape,
  getRecord,
  ledgerAccount,
  lineShape,
  lines,
  listAll,
  listPage,
  QUOTE_ATTRIBUTES,
  withoutBankDetails,
} from './resources.js';
import { currentFinancialYear, date, link, money, previousFinancialYear, text, today } from './values.js';

// ---------------------------------------------------------------------------
// Connection and businesses

export const CONNECTION_REASONS = [
  'access_refused',
  'no_permission',
  'no_subscription',
  'business_not_found',
  'business_inactive',
  'unavailable',
] as const;
export type ConnectionReason = (typeof CONNECTION_REASONS)[number];

const REASON_TEXT: Record<ConnectionReason, string> = {
  access_refused: 'Sage no longer accepts the access (withdrawn, or the refresh token expired after 31 days unused). The person connects Sage again.',
  no_permission:
    "The Sage user may not open this business's data: their own user access in Sage is No Access or too limited (MultiUserAccessDenied). The business owner or a system manager changes it in Sage under user access.",
  no_subscription: 'The business has no active Sage Accounting subscription (the trial may have ended). It is renewed in Sage.',
  business_not_found: 'The signed-in Sage user has no access to the chosen business. Choose another with select_business, or connect with a user who has access.',
  business_inactive: 'The business has no active Sage Accounting subscription. It is renewed in Sage.',
  unavailable: 'Sage could not be reached or answered with an error. Try again later.',
};

export const checkConnectionOutputShape = {
  connected: z.boolean(),
  reason: z.enum(CONNECTION_REASONS).nullable().describe('Why it is not connected; null when connected.'),
  message: z.string().nullable().describe('One sentence about what to do; null when connected.'),
  business: z
    .object({
      id: z.string(),
      name: z.string().nullable(),
      country: z.string().nullable(),
      subscription: z.string().nullable().describe('ACCOUNTING (Plus), ACCOUNTING_10 or ACCOUNTS (Standard), START or MICRO (Start).'),
      currency: z.string().nullable(),
    })
    .nullable(),
  businessCount: z.number().int().nullable().describe('How many businesses the user can open in Sage.'),
  userInitials: z.string().nullable().describe('The initials Sage writes on every change made through this connection.'),
};

function reasonOf(error: unknown): ConnectionReason {
  if (error instanceof SageTokenError) return 'access_refused';
  if (error instanceof SageHttpError) {
    if (error.status === 403) return 'no_permission';
    if (error.status === 401) return error.code === 'AuthorizationFailure' ? 'no_subscription' : 'access_refused';
    if (error.status === 404) return 'business_not_found';
  }
  return 'unavailable';
}

function notConnected(reason: ConnectionReason, businessCount: number | null = null) {
  return { connected: false, reason, message: REASON_TEXT[reason], business: null, businessCount, userInitials: null };
}

/**
 * Whether the connection works: the token is accepted, the user can open the business the connection works in, the
 * subscription is active, and the user may read its settings. On failure a reason code and one sentence, never
 * Sage's own text.
 */
export async function checkConnection(client: UpstreamClient) {
  let businesses;
  try {
    businesses = await client.listBusinesses();
  } catch (error) {
    return notConnected(reasonOf(error));
  }
  let businessId: string;
  try {
    businessId = await client.businessId();
  } catch {
    return notConnected('business_not_found', businesses.length);
  }
  if (!businesses.some(business => business.id === businessId)) return notConnected('business_not_found', businesses.length);
  try {
    const raw = await client.get<Record<string, unknown>>(`/businesses/${businessId}`);
    const subscriptions = (Array.isArray(raw?.subscriptions) ? raw.subscriptions : []) as Record<string, unknown>[];
    const accounting = subscriptions.find(sub => typeof sub.id === 'string' && /^(?:ACCOUNTING|ACCOUNTING_10|ACCOUNTS|START|MICRO)$/.test(sub.id));
    if (accounting && accounting.active === false) return notConnected('business_inactive', businesses.length);
    const settings = await businessSettings(client);
    const user = await client.get<Record<string, unknown>>('/user').catch(() => null);
    return {
      connected: true,
      reason: null,
      message: null,
      business: {
        id: businessId,
        name: text(raw?.name) ?? text(raw?.displayed_as),
        country: link(raw?.country)?.id ?? null,
        subscription: typeof accounting?.id === 'string' ? accounting.id : null,
        currency: settings.currency,
      },
      businessCount: businesses.length,
      userInitials: text(user?.initials),
    };
  } catch (error) {
    return notConnected(reasonOf(error), businesses.length);
  }
}

export const businessesOutputShape = {
  current: z.string().nullable().describe('The business this connection works in now.'),
  businesses: z.array(z.object({ id: z.string(), name: z.string().nullable(), current: z.boolean(), selectable: z.boolean() })),
};

export async function listBusinesses(client: UpstreamClient) {
  const businesses = await client.listBusinesses();
  const current = await client.businessId().catch(() => null);
  return {
    current,
    businesses: businesses.map(business => ({ ...business, current: business.id === current, selectable: client.mayUseBusiness(business.id) })),
  };
}

export async function selectBusiness(client: UpstreamClient, input: { businessId: string }) {
  const chosen = await client.selectBusiness(input.businessId);
  return { current: chosen.id, name: chosen.name };
}

export const businessOutputShape = {
  id: z.string(),
  name: z.string().nullable(),
  country: z.string().nullable(),
  subscription: z.string().nullable(),
  currency: z.string(),
  financialYear: financialYearShape.describe('The current financial year, from the business’s own year end (not the calendar year).'),
  previousFinancialYear: financialYearShape,
  accountsStart: z.string().nullable(),
  yearEndLockdownDate: z.string().nullable().describe('Nothing can be posted on or before this date.'),
  accountingType: z.string().nullable().describe('accrual or cash.'),
  vatScheme: z.string().nullable(),
  vatReturnFrequency: z.string().nullable(),
};

/** The business the connection works in, with its financial year (never the calendar year) and base currency. */
export async function getBusiness(client: UpstreamClient) {
  const id = await client.businessId();
  const raw = await client.get<Record<string, unknown>>(`/businesses/${id}`);
  const settings = await businessSettings(client);
  const subscriptions = (Array.isArray(raw?.subscriptions) ? raw.subscriptions : []) as Record<string, unknown>[];
  const accounting = subscriptions.find(sub => typeof sub.id === 'string' && /^(?:ACCOUNTING|ACCOUNTING_10|ACCOUNTS|START|MICRO)$/.test(sub.id));
  return {
    id,
    name: text(raw?.name) ?? text(raw?.displayed_as),
    country: link(raw?.country)?.id ?? null,
    subscription: typeof accounting?.id === 'string' ? accounting.id : null,
    currency: settings.currency,
    financialYear: currentFinancialYear(settings),
    previousFinancialYear: previousFinancialYear(settings),
    accountsStart: settings.accountsStart,
    yearEndLockdownDate: settings.lockdownDate,
    accountingType: settings.accountingType,
    vatScheme: settings.vatScheme,
    vatReturnFrequency: settings.vatReturnFrequency,
  };
}

// ---------------------------------------------------------------------------
// Contacts

export const contactListOutputShape = {
  contacts: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      reference: z.string().nullable(),
      types: z.array(z.string().nullable()),
      email: z.string().nullable(),
      phone: z.string().nullable(),
      creditDays: z.number().int().nullable(),
      creditLimit: z.string().nullable(),
      balance: z.string().nullable().describe('What the contact owes us (customer) or we owe them (supplier), as Sage shows it.'),
      currency: z.string().nullable(),
    }),
  ),
  count: z.number().int(),
  total: z.number().int().nullable().describe('How many match in Sage.'),
  page: z.number().int(),
  hasMore: z.boolean(),
};

export async function listContacts(
  client: UpstreamClient,
  input: { search?: string; type?: 'customer' | 'supplier'; email?: string; page?: number; pageSize?: number },
) {
  const page = input.page ?? 1;
  const result = await listPage(
    client,
    '/contacts',
    {
      search: input.search,
      email: input.email,
      contact_type_id: input.type === 'customer' ? 'CUSTOMER' : input.type === 'supplier' ? 'VENDOR' : undefined,
      show_balance: true,
      exclude_system: true,
      attributes: 'name,reference,contact_types,email,main_contact_person,credit_days,credit_limit,balance,currency',
    },
    page,
    input.pageSize ?? 50,
  );
  const contacts = result.items.map(raw => {
    const person = (raw.main_contact_person ?? {}) as Record<string, unknown>;
    return {
      id: String(raw.id ?? ''),
      name: text(raw.name) ?? text(raw.displayed_as),
      reference: text(raw.reference),
      types: Array.isArray(raw.contact_types) ? (raw.contact_types as unknown[]).map(type => link(type)?.id ?? null) : [],
      email: text(raw.email) ?? text(person.email),
      phone: text(person.telephone) ?? text(person.mobile),
      creditDays: typeof raw.credit_days === 'number' && Number.isInteger(raw.credit_days) ? raw.credit_days : null,
      creditLimit: money(raw.credit_limit),
      balance: money(raw.balance),
      currency: link(raw.currency)?.id ?? null,
    };
  });
  return { contacts, count: contacts.length, total: result.total, page, hasMore: result.hasMore };
}

/** One contact with addresses, contact person and payment terms. Bank details are never shown. */
export async function getContact(client: UpstreamClient, input: { contactId: string }) {
  // Failures Sage reports inside a successful body become status-only text (src/errors.ts).
  return nestedFailuresAsStatus(withoutBankDetails(await getRecord(client, 'contacts', input.contactId, { attributes: 'all' })));
}

// ---------------------------------------------------------------------------
// Documents

export const documentOutputShape = {
  ...artefactShape.shape,
  dueDateOrExpiry: z.string().nullable(),
  notes: z.string().nullable(),
  sent: z.boolean().nullable(),
  originalQuote: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
  lines: z.array(lineShape),
  payments: z
    .array(z.object({ id: z.string().nullable(), type: z.string().nullable(), date: z.string().nullable(), amount: z.string().nullable() }))
    .describe('Payments and allocations against it.'),
};

/** One invoice, credit note or quote in the fixed form, with its lines and payments. */
export async function getDocument(client: UpstreamClient, collection: string, id: string) {
  const raw = await getRecord(client, collection, id, { attributes: 'all', show_payments_allocations: collection.endsWith('invoices') ? true : undefined });
  const base = artefact(raw ?? {}, today());
  const payments = (Array.isArray(raw?.payments_allocations) ? raw.payments_allocations : []) as Record<string, unknown>[];
  return {
    ...base,
    dueDateOrExpiry: base.dueDate,
    notes: text(raw?.notes),
    sent: typeof raw?.sent === 'boolean' ? raw.sent : null,
    originalQuote: link(raw?.original_quote_estimate),
    lines: lines(raw?.invoice_lines ?? raw?.credit_note_lines ?? raw?.quote_lines ?? raw?.estimate_lines),
    payments: payments.map(payment => ({
      id: link(payment.contact_payment)?.id ?? link(payment.contact_allocation)?.id ?? link(payment.artefact)?.id ?? null,
      type: text(payment.type) ?? link(payment.transaction_type)?.id ?? null,
      date: date(payment.date),
      amount: money(payment.amount),
    })),
  };
}

export const quoteListOutputShape = {
  quotes: z.array(artefactShape),
  count: z.number().int(),
  complete: z.boolean(),
};

export async function listQuotes(
  client: UpstreamClient,
  input: { kind?: 'quote' | 'estimate'; contactId?: string; status?: string; fromDate?: string; toDate?: string; search?: string; limit?: number },
) {
  const { items, complete } = await listAll(
    client,
    input.kind === 'estimate' ? '/sales_estimates' : '/sales_quotes',
    { contact_id: input.contactId, status_id: input.status, from_date: input.fromDate, to_date: input.toDate, search: input.search, attributes: QUOTE_ATTRIBUTES },
    10,
  );
  const quotes = items.map(raw => artefact(raw, today())).map(quote => ({ ...quote, daysOverdue: null }));
  const limit = input.limit ?? 100;
  return { quotes: quotes.slice(0, limit), count: Math.min(quotes.length, limit), complete: complete && quotes.length <= limit };
}

export { ARTEFACT_ATTRIBUTES };

// ---------------------------------------------------------------------------
// Products, services and stock

export const productListOutputShape = {
  items: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['product', 'service', 'stock_item']),
      code: z.string().nullable(),
      description: z.string().nullable(),
      prices: z.array(z.object({ name: z.string().nullable(), price: z.string().nullable(), includesTax: z.boolean().nullable() })),
      costPrice: z.string().nullable(),
      quantityInStock: z.string().nullable().describe('Stock items only.'),
      active: z.boolean().nullable(),
    }),
  ),
  count: z.number().int(),
};

function catalogItem(raw: Record<string, unknown>, kind: 'product' | 'service' | 'stock_item') {
  const prices = (Array.isArray(raw.sales_prices) ? raw.sales_prices : Array.isArray(raw.sales_rates) ? raw.sales_rates : []) as Record<string, unknown>[];
  const stock = raw.quantity_in_stock;
  return {
    id: String(raw.id ?? ''),
    kind,
    code: text(raw.item_code),
    description: text(raw.description) ?? text(raw.displayed_as),
    prices: prices.map(price => ({
      name: text(price.price_name) ?? text(price.rate_name),
      price: money(price.price ?? price.rate),
      includesTax: typeof price.price_includes_tax === 'boolean' ? price.price_includes_tax : typeof price.rate_includes_tax === 'boolean' ? price.rate_includes_tax : null,
    })),
    costPrice: money(raw.cost_price),
    quantityInStock: typeof stock === 'number' || typeof stock === 'string' ? String(stock) : null,
    active: typeof raw.active === 'boolean' ? raw.active : null,
  };
}

/** Products, services and stock items matching a search (item code or description), with prices and stock. */
export async function listProducts(client: UpstreamClient, input: { search?: string; kind?: 'product' | 'service' | 'stock_item'; limit?: number }) {
  const kinds = input.kind ? [input.kind] : (['product', 'service', 'stock_item'] as const);
  const paths = { product: '/products', service: '/services', stock_item: '/stock_items' } as const;
  const found = [];
  for (const kind of kinds) {
    const { items } = await listAll(client, paths[kind], { search: input.search, attributes: 'item_code,description,sales_prices,sales_rates,cost_price,quantity_in_stock,active' }, 5);
    found.push(...items.map(raw => catalogItem(raw, kind)));
  }
  const limit = input.limit ?? 100;
  return { items: found.slice(0, limit), count: Math.min(found.length, limit) };
}

// ---------------------------------------------------------------------------
// Chart of accounts and tax rates (read only)

export async function listLedgerAccounts(
  client: UpstreamClient,
  input: { search?: string; visibleIn?: 'sales' | 'expenses' | 'banking' | 'journals' | 'other_payments' | 'other_receipts' | 'reporting' },
) {
  const { items } = await listAll(client, '/ledger_accounts', {
    search: input.search,
    visible_in: input.visibleIn,
    attributes: 'nominal_code,name,ledger_account_type',
  }, 10);
  const accounts = items.map(ledgerAccount).sort((a, b) => Number(a.code ?? 0) - Number(b.code ?? 0));
  return { accounts, count: accounts.length };
}

export async function listTaxRates(client: UpstreamClient) {
  const { items } = await listAll(client, '/tax_rates', { attributes: 'percentage,name,is_visible' }, 2);
  return {
    taxRates: items.map(raw => ({
      id: String(raw.id ?? ''),
      name: text(raw.name) ?? text(raw.displayed_as),
      percentage: typeof raw.percentage === 'number' || typeof raw.percentage === 'string' ? String(raw.percentage) : null,
    })),
  };
}

// ---------------------------------------------------------------------------
// VAT

/** VAT returns of the business (UK: GET /tax_returns), newest first. Submission to HMRC is done in Sage. */
export async function listVatReturns(client: UpstreamClient, input: { fromDate?: string; toDate?: string; limit?: number }) {
  const { items } = await listAll(client, '/tax_returns', { from_period_start_date: input.fromDate, to_period_start_date: input.toDate, attributes: 'all' }, 5);
  const returns = items
    .map(raw => nestedFailuresAsStatus(withoutBankDetails(raw)) as Record<string, unknown>)
    .sort((a, b) => String(b.to_date ?? b.period_end_date ?? '').localeCompare(String(a.to_date ?? a.period_end_date ?? '')));
  return { returns: returns.slice(0, input.limit ?? 20), count: Math.min(returns.length, input.limit ?? 20) };
}
