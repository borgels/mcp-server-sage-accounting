import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { idempotencyId } from './retry-key.js';
import { artefact, getRecord, listAll, resolveLedgerAccount, withoutBankDetails } from './resources.js';
import { addDays, fromMinor, isSageId, link, money, text, toMinor, today } from './values.js';

export { idempotencyId } from './retry-key.js';

// ---------------------------------------------------------------------------
// Input pieces shared by the tool table

export const sageId = (what: string) => z.string().trim().regex(/^[0-9a-fA-F]{32}$/, 'must be a Sage id (32 hexadecimal characters)').describe(what);
export const dateInput = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date written YYYY-MM-DD');
export const ledgerAccountInput = z
  .string()
  .trim()
  .regex(/^(?:[0-9a-fA-F]{32}|\d{1,8})$/, 'must be a Sage id or a nominal code of digits')
  .describe('Ledger account: Sage id, or nominal code such as "4000".');
export const taxRateInput = z
  .string()
  .trim()
  .regex(/^(?:[0-9a-fA-F]{32}|[A-Z]{2}_[A-Z_]{2,30})$/, 'must be a tax rate id such as GB_STANDARD')
  .describe('Tax rate id, such as GB_STANDARD, GB_LOWER, GB_ZERO, GB_EXEMPT, GB_NO_TAX (UK) or IE_STANDARD (Ireland). See list_tax_rates.');
const moneyInput = z.number().finite().min(0).max(1e10);
const plainText = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value), 'no control characters');

export const lineInput = z.strictObject({
  description: plainText(2000).describe('Line text.'),
  quantity: z.number().finite().positive().max(1e9).default(1).describe('Quantity (default 1).'),
  unitPrice: moneyInput.describe('Price per unit excluding VAT, in the document currency.'),
  ledgerAccount: ledgerAccountInput.optional().describe('Ledger account (id or nominal code). Default: the product’s or service’s, else the contact’s default.'),
  taxRate: taxRateInput.optional().describe('Tax rate id. Default: the product’s, else the contact’s, else the standard rate.'),
  productId: sageId('A product (list_products).').optional(),
  serviceId: sageId('A service (list_products).').optional(),
  discount: moneyInput.optional().describe('Discount amount on the line, excluding VAT.'),
});
export type LineInput = z.infer<typeof lineInput>;

export const linesInput = z.array(lineInput).min(1).max(200).describe('The lines, 1 to 200.');

// ---------------------------------------------------------------------------
// Lines

interface LineDefaults {
  ledgerAccountId?: string;
  taxRateId?: string;
}

/**
 * The business's own defaults for lines: the default sales or purchase ledger account (business_settings) and whether
 * it is registered for VAT (financial_settings.tax_scheme). A business that is not registered takes no tax on lines.
 */
async function businessLineDefaults(
  client: UpstreamClient,
  side: 'sales' | 'purchase',
): Promise<{ ledgerAccountId?: string; vatRegistered: boolean | 'unknown' }> {
  const settings = await client.get<Record<string, unknown>>('/business_settings').catch(() => null);
  const defaults = (settings?.default_ledger_accounts ?? {}) as Record<string, unknown>;
  const ledgerAccountId = link(side === 'sales' ? defaults.sales_ledger_account : defaults.purchase_ledger_account)?.id;
  // A user without access to Settings in Sage cannot read financial_settings: then it is not known whether the
  // business is VAT registered, and no rate is guessed.
  const financial = await client.get<Record<string, unknown>>('/financial_settings').catch(() => null);
  const scheme = link(financial?.tax_scheme)?.id;
  return { ledgerAccountId, vatRegistered: scheme === undefined ? 'unknown' : scheme !== 'NOT_REGISTERED' };
}

/** A ledger account's own tax rate, and whether Sage fixes that rate for the account. */
async function accountTaxRate(client: UpstreamClient, id: string, cache: Map<string, { rate?: string; fixed: boolean }>) {
  const known = cache.get(id);
  if (known) return known;
  // A failed read stops the change: a line is never sent with a rate guessed because the account could not be read.
  const raw = await getRecord(client, 'ledger_accounts', id, { attributes: 'tax_rate,fixed_tax_rate' });
  const value = { rate: link(raw?.tax_rate)?.id, fixed: raw?.fixed_tax_rate === true };
  cache.set(id, value);
  return value;
}

/** The tax rate's percentage, read once per call. */
async function taxPercent(client: UpstreamClient, id: string, cache: Map<string, number>): Promise<number> {
  const known = cache.get(id);
  if (known !== undefined) return known;
  const raw = await getRecord(client, 'tax_rates', id, { attributes: 'percentage' });
  const value = Number(raw?.percentage);
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error('Sage gave no usable percentage for that tax rate. Nothing was sent.');
  cache.set(id, value);
  return value;
}

/** The business's standard tax rate (an id ending in _STANDARD), when there is exactly one. */
async function standardTaxRate(client: UpstreamClient): Promise<string | undefined> {
  const { items } = await listAll(client, '/tax_rates', {}, 2);
  const standard = items.map(item => String(item.id ?? '')).filter(id => /_STANDARD$/.test(id));
  return standard.length === 1 ? standard[0] : undefined;
}

/**
 * Sage's lines from ours: the ledger account and tax rate resolved (given, else the product's or service's, else the
 * contact's default, else the standard rate), and the net, tax and total worked out in pence, as Sage v3.1 wants the
 * tax amount on each line.
 */
async function buildLines(
  client: UpstreamClient,
  side: 'sales' | 'purchase',
  input: readonly LineInput[],
  contactDefaults: LineDefaults,
): Promise<{ lines: Record<string, unknown>[]; net: number; tax: number }> {
  const accounts = new Map<string, string>();
  const rates = new Map<string, number>();
  const accountRates = new Map<string, { rate?: string; fixed: boolean }>();
  let standard: string | undefined | null = null;
  const business = await businessLineDefaults(client, side);
  const out: Record<string, unknown>[] = [];
  let net = 0;
  let tax = 0;
  for (const [index, line] of input.entries()) {
    let ledgerAccountId = line.ledgerAccount ? await resolveLedgerAccount(client, line.ledgerAccount, accounts) : undefined;
    let taxRateId = line.taxRate;
    const itemId = line.productId ?? line.serviceId;
    let itemRate: string | undefined;
    if (itemId) {
      const item = await getRecord(client, line.productId ? 'products' : 'services', itemId);
      ledgerAccountId ??= link(side === 'sales' ? item.sales_ledger_account : item.purchase_ledger_account)?.id;
      itemRate = link(side === 'sales' ? item.sales_tax_rate : item.purchase_tax_rate)?.id;
    }
    ledgerAccountId ??= contactDefaults.ledgerAccountId ?? business.ledgerAccountId;
    if (!ledgerAccountId) {
      throw new Error(`lines[${index}]: no ledger account. Give ledgerAccount (an id or a nominal code; list_ledger_accounts). Nothing was sent.`);
    }
    // A business that is not registered for VAT takes no tax: no rate is sent unless one was given. Otherwise the
    // rate is the given one, else the account's when Sage fixes it for the account (rent, insurance, wages), else the
    // product's or service's, else the contact's, else the account's own default, else the standard rate.
    if (business.vatRegistered !== false && !taxRateId) {
      const account = await accountTaxRate(client, ledgerAccountId, accountRates);
      taxRateId = (account.fixed ? account.rate : undefined) ?? itemRate ?? contactDefaults.taxRateId ?? account.rate;
      if (!taxRateId && business.vatRegistered === true) {
        if (standard === null) standard = await standardTaxRate(client);
        taxRateId = standard;
      }
      if (!taxRateId) {
        const why = business.vatRegistered === 'unknown' ? ' (whether the business is VAT registered could not be read)' : '';
        throw new Error(`lines[${index}]: no tax rate${why}. Give taxRate (list_tax_rates). Nothing was sent.`);
      }
    }
    const percent = taxRateId ? await taxPercent(client, taxRateId, rates) : 0;
    const gross = Math.round(line.quantity * line.unitPrice * 100 * 10_000) / 10_000;
    const lineNet = Math.round(gross) - (line.discount === undefined ? 0 : Math.round(line.discount * 100));
    if (lineNet < 0) throw new Error(`lines[${index}]: the discount is larger than the line. Nothing was sent.`);
    const lineTax = Math.round((lineNet * percent) / 100);
    net += lineNet;
    tax += lineTax;
    out.push({
      description: line.description,
      quantity: line.quantity,
      unit_price: line.unitPrice,
      ledger_account_id: ledgerAccountId,
      ...(taxRateId ? { tax_rate_id: taxRateId } : {}),
      net_amount: Number(fromMinor(lineNet)),
      tax_amount: Number(fromMinor(lineTax)),
      total_amount: Number(fromMinor(lineNet + lineTax)),
      ...(line.discount === undefined ? {} : { discount_amount: line.discount }),
      ...(line.productId ? { product_id: line.productId } : {}),
      ...(line.serviceId ? { service_id: line.serviceId } : {}),
    });
  }
  return { lines: out, net, tax };
}

/** The contact's defaults for lines, and a check that it is the right kind (customer or supplier). */
async function contactFor(client: UpstreamClient, contactId: string, side: 'sales' | 'purchase'): Promise<LineDefaults & { creditDays?: number }> {
  const raw = await getRecord(client, 'contacts', contactId, {
    attributes: 'contact_types,default_sales_ledger_account,default_sales_tax_rate,default_purchase_ledger_account,credit_days',
  });
  const creditDays = typeof raw?.credit_days === 'number' && Number.isInteger(raw.credit_days) && raw.credit_days >= 0 ? raw.credit_days : undefined;
  const types = Array.isArray(raw?.contact_types) ? (raw.contact_types as unknown[]).map(type => link(type)?.id) : [];
  const wanted = side === 'sales' ? 'CUSTOMER' : 'VENDOR';
  if (types.length > 0 && !types.includes(wanted)) {
    throw new Error(`That contact is not a ${side === 'sales' ? 'customer' : 'supplier'} in Sage. Nothing was sent.`);
  }
  return side === 'sales'
    ? { ledgerAccountId: link(raw.default_sales_ledger_account)?.id, taxRateId: link(raw.default_sales_tax_rate)?.id, creditDays }
    : { ledgerAccountId: link(raw.default_purchase_ledger_account)?.id, creditDays };
}

/** The short answer of a change: what was made or changed, in the fixed artefact form where it is one. */
function changed(raw: unknown) {
  const record = (raw ?? {}) as Record<string, unknown>;
  return artefact(record, today());
}

// ---------------------------------------------------------------------------
// Contacts

export const contactFields = {
  reference: plainText(50).optional().describe('Your own short reference for the contact (unique).'),
  email: z.email().max(254).optional().describe('Main e-mail address.'),
  phone: plainText(50).optional().describe('Main phone number.'),
  address: z
    .strictObject({
      line1: plainText(200),
      line2: plainText(200).optional(),
      city: plainText(100).optional(),
      postalCode: plainText(20).optional(),
      region: plainText(100).optional(),
      countryId: z.string().trim().regex(/^[A-Z]{2}$/, 'a two-letter country code such as GB').optional(),
    })
    .optional()
    .describe('Main address.'),
  creditDays: z.number().int().min(0).max(365).optional().describe('Payment terms in days.'),
  creditLimit: moneyInput.optional().describe('Credit limit.'),
  taxNumber: plainText(30).optional().describe('VAT registration number.'),
  currencyId: z.string().trim().regex(/^[A-Z]{3}$/).optional().describe('Currency (ISO 4217), when not the base currency.'),
  notes: plainText(2000).optional(),
};

type ContactFields = { [K in keyof typeof contactFields]?: z.infer<(typeof contactFields)[K]> };

function contactBody(fields: ContactFields): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (fields.reference !== undefined) body.reference = fields.reference;
  if (fields.creditDays !== undefined) body.credit_days = fields.creditDays;
  if (fields.creditLimit !== undefined) body.credit_limit = fields.creditLimit;
  if (fields.taxNumber !== undefined) body.tax_number = fields.taxNumber;
  if (fields.currencyId !== undefined) body.currency_id = fields.currencyId;
  if (fields.notes !== undefined) body.notes = fields.notes;
  if (fields.address) {
    body.main_address = {
      address_line_1: fields.address.line1,
      ...(fields.address.line2 ? { address_line_2: fields.address.line2 } : {}),
      ...(fields.address.city ? { city: fields.address.city } : {}),
      ...(fields.address.postalCode ? { postal_code: fields.address.postalCode } : {}),
      ...(fields.address.region ? { region: fields.address.region } : {}),
      ...(fields.address.countryId ? { country_id: fields.address.countryId } : {}),
    };
  }
  if (fields.email !== undefined || fields.phone !== undefined) {
    body.main_contact_person = {
      ...(fields.email !== undefined ? { email: fields.email } : {}),
      ...(fields.phone !== undefined ? { telephone: fields.phone } : {}),
    };
  }
  return body;
}

export function contactAnswer(raw: unknown) {
  const record = (raw ?? {}) as Record<string, unknown>;
  return withoutBankDetails({
    id: record.id,
    name: text(record.name) ?? text(record.displayed_as),
    reference: text(record.reference),
    types: Array.isArray(record.contact_types) ? (record.contact_types as unknown[]).map(type => link(type)?.id ?? null) : [],
  });
}

export async function createContact(
  client: UpstreamClient,
  input: { name: string; type: 'customer' | 'supplier' } & ContactFields,
) {
  const { name, type, ...fields } = input;
  const answer = await client.post('/contacts', {
    contact: {
      name,
      contact_type_ids: [type === 'customer' ? 'CUSTOMER' : 'VENDOR'],
      ...contactBody(fields),
      idempotency_id: idempotencyId(),
    },
  });
  return contactAnswer(answer);
}

export async function updateContact(
  client: UpstreamClient,
  input: { type: 'customer' | 'supplier'; contactId: string; name?: string; fields?: ContactFields },
) {
  const body: Record<string, unknown> = { ...(input.name ? { name: input.name } : {}), ...contactBody(input.fields ?? {}) };
  if (Object.keys(body).length === 0) throw new Error('Nothing to change was given. Nothing was sent.');
  // A customer tool changes customers only, a supplier tool suppliers only: read the contact's types first.
  const current = await getRecord(client, 'contacts', input.contactId, { attributes: 'contact_types,main_contact_person' });
  const types = Array.isArray(current.contact_types) ? (current.contact_types as unknown[]).map(type => link(type)?.id) : [];
  if (!types.includes(input.type === 'customer' ? 'CUSTOMER' : 'VENDOR')) {
    throw new Error(`That contact is not a ${input.type} in Sage. Nothing was sent.`);
  }
  if (body.main_contact_person) {
    // The main contact person is changed through its own record: Sage keeps one per contact.
    const personId = link(current.main_contact_person)?.id;
    if (personId) (body.main_contact_person as Record<string, unknown>).id = personId;
  }
  return contactAnswer(await client.put(`/contacts/${input.contactId}`, { contact: body }));
}

// ---------------------------------------------------------------------------
// Quotes and estimates

export type QuoteKind = 'quote' | 'estimate';
const quotePath = (kind: QuoteKind) => (kind === 'estimate' ? 'sales_estimates' : 'sales_quotes');
const quoteKey = (kind: QuoteKind) => (kind === 'estimate' ? 'sales_estimate' : 'sales_quote');

export async function createQuote(
  client: UpstreamClient,
  input: { kind?: QuoteKind; contactId: string; date?: string; expiryDate?: string; reference?: string; notes?: string; lines: LineInput[] },
) {
  const kind = input.kind ?? 'quote';
  const defaults = await contactFor(client, input.contactId, 'sales');
  const { lines } = await buildLines(client, 'sales', input.lines, defaults);
  const day = input.date ?? today();
  const answer = await client.post(`/${quotePath(kind)}`, {
    [quoteKey(kind)]: {
      contact_id: input.contactId,
      date: day,
      expiry_date: input.expiryDate ?? addDays(day, 30),
      ...(input.reference ? { reference: input.reference } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      quote_lines: lines,
      idempotency_id: idempotencyId(),
    },
  });
  return changed(answer);
}

export async function updateQuote(
  client: UpstreamClient,
  input: { kind?: QuoteKind; quoteId: string; status?: 'ACCEPTED' | 'DECLINED' | 'PENDING'; expiryDate?: string; reference?: string; notes?: string },
) {
  const kind = input.kind ?? 'quote';
  const body: Record<string, unknown> = {};
  if (input.status) body.status_id = input.status;
  if (input.expiryDate) body.expiry_date = input.expiryDate;
  if (input.reference !== undefined) body.reference = input.reference;
  if (input.notes !== undefined) body.notes = input.notes;
  if (Object.keys(body).length === 0) throw new Error('Nothing to change was given. Nothing was sent.');
  return changed(await client.put(`/${quotePath(kind)}/${input.quoteId}`, { [quoteKey(kind)]: body }));
}

/** The status of a record, read right before a change that depends on it. */
async function statusOf(client: UpstreamClient, collection: string, id: string): Promise<string | null> {
  const raw = await getRecord(client, collection, id, { attributes: 'status' });
  return link(raw?.status)?.id ?? null;
}

/**
 * Delete a draft, checked right before: Sage deletes a draft for good, while a DELETE on anything issued would void it
 * (never sent from here; the client sends no void reason and the status is checked first).
 */
async function deleteDraft(client: UpstreamClient, collection: string, id: string, what: string) {
  const status = await statusOf(client, collection, id);
  if (status !== 'DRAFT') {
    throw new Error(
      `Refused: that ${what} is not a draft (status ${status ?? 'unknown'}). Only drafts are deleted; something issued is never deleted or voided here. Nothing was changed.`,
    );
  }
  await client.delete(`/${collection}/${id}`);
  return { deleted: true, id, status: 'DRAFT' };
}

export async function deleteDraftQuote(client: UpstreamClient, input: { kind?: QuoteKind; quoteId: string }) {
  return deleteDraft(client, quotePath(input.kind ?? 'quote'), input.quoteId, input.kind ?? 'quote');
}

// ---------------------------------------------------------------------------
// Sales invoices and credit notes

export async function createSalesInvoice(
  client: UpstreamClient,
  input: { contactId: string; date?: string; dueDate?: string; reference?: string; notes?: string; lines: LineInput[]; draft?: boolean },
) {
  const defaults = await contactFor(client, input.contactId, 'sales');
  const { lines } = await buildLines(client, 'sales', input.lines, defaults);
  const day = input.date ?? today();
  // The due date from the invoice date and the customer's terms; without terms, Sage's own invoice settings decide.
  const dueDate = input.dueDate ?? (defaults.creditDays !== undefined ? addDays(day, defaults.creditDays) : undefined);
  const answer = await client.post('/sales_invoices', {
    sales_invoice: {
      contact_id: input.contactId,
      date: day,
      ...(dueDate ? { due_date: dueDate } : {}),
      ...(input.reference ? { reference: input.reference } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.draft === false ? {} : { status_id: 'DRAFT' }),
      invoice_lines: lines,
      idempotency_id: idempotencyId(),
    },
  });
  return changed(answer);
}

export async function convertQuoteToInvoice(
  client: UpstreamClient,
  input: { kind?: QuoteKind; quoteId: string; date?: string; dueDate?: string; draft?: boolean },
) {
  const kind = input.kind ?? 'quote';
  const quote = await getRecord(client, quotePath(kind), input.quoteId, {
    attributes: 'contact,status,reference,notes,currency,exchange_rate,quote_lines,estimate_lines',
  });
  const status = link(quote?.status)?.id ?? null;
  if (status !== 'PENDING' && status !== 'ACCEPTED') {
    throw new Error(`Refused: the ${kind} has status ${status ?? 'unknown'}; only a pending or accepted one becomes an invoice. Nothing was sent.`);
  }
  const currency = link(quote?.currency)?.id;
  const draft = input.draft ?? true;
  const contactId = link(quote?.contact)?.id;
  const rawLines = (Array.isArray(quote?.quote_lines) ? quote.quote_lines : Array.isArray(quote?.estimate_lines) ? quote.estimate_lines : []) as Record<string, unknown>[];
  if (!contactId || rawLines.length === 0) throw new Error(`The ${kind} has no contact or no lines in Sage. Nothing was sent.`);
  const lines = rawLines.map(line => ({
    description: line.description,
    quantity: Number(line.quantity ?? 1),
    unit_price: Number(line.unit_price ?? 0),
    ledger_account_id: link(line.ledger_account)?.id,
    tax_rate_id: link(line.tax_rate)?.id,
    net_amount: Number(line.net_amount ?? 0),
    tax_amount: Number(line.tax_amount ?? 0),
    total_amount: Number(line.total_amount ?? 0),
    ...(toMinor(line.discount_amount) ? { discount_amount: Number(line.discount_amount) } : {}),
    ...(link(line.product)?.id ? { product_id: link(line.product)?.id } : {}),
    ...(link(line.service)?.id ? { service_id: link(line.service)?.id } : {}),
  }));
  const answer = await client.post(
    '/sales_invoices',
    {
      sales_invoice: {
        contact_id: contactId,
        date: input.date ?? today(),
        ...(input.dueDate ? { due_date: input.dueDate } : {}),
        ...(text(quote.reference) ? { reference: text(quote.reference) } : {}),
        ...(text(quote.notes) ? { notes: text(quote.notes) } : {}),
        ...(currency ? { currency_id: currency } : {}),
        ...(currency && Number(quote.exchange_rate) > 0 ? { exchange_rate: Number(quote.exchange_rate) } : {}),
        ...(draft ? { status_id: 'DRAFT' } : {}),
        original_quote_estimate_id: input.quoteId,
        invoice_lines: lines,
        idempotency_id: idempotencyId(),
      },
    },
  );
  return changed(answer);
}

export async function updateSalesInvoice(
  client: UpstreamClient,
  input: { invoiceId: string; dueDate?: string; reference?: string; notes?: string },
) {
  const body: Record<string, unknown> = {};
  if (input.dueDate) body.due_date = input.dueDate;
  if (input.reference !== undefined) body.reference = input.reference;
  if (input.notes !== undefined) body.notes = input.notes;
  if (Object.keys(body).length === 0) throw new Error('Nothing to change was given. Nothing was sent.');
  const status = await statusOf(client, 'sales_invoices', input.invoiceId);
  if (status === 'VOID') throw new Error('Refused: the invoice is void. Nothing was sent.');
  return changed(await client.put(`/sales_invoices/${input.invoiceId}`, { sales_invoice: body }));
}

export async function releaseSalesInvoice(client: UpstreamClient, input: { invoiceId: string }) {
  const status = await statusOf(client, 'sales_invoices', input.invoiceId);
  if (status !== 'DRAFT') throw new Error(`Refused: only a draft is released; this invoice has status ${status ?? 'unknown'}. Nothing was sent.`);
  return changed(await client.post(`/sales_invoices/${input.invoiceId}/release`));
}

export async function deleteDraftSalesInvoice(client: UpstreamClient, input: { invoiceId: string }) {
  return deleteDraft(client, 'sales_invoices', input.invoiceId, 'invoice');
}

export async function createSalesCreditNote(
  client: UpstreamClient,
  input: { contactId: string; originalInvoiceId?: string; date?: string; reference?: string; notes?: string; lines: LineInput[]; draft?: boolean },
) {
  const defaults = await contactFor(client, input.contactId, 'sales');
  const { lines } = await buildLines(client, 'sales', input.lines, defaults);
  const answer = await client.post('/sales_credit_notes', {
    sales_credit_note: {
      contact_id: input.contactId,
      date: input.date ?? today(),
      ...(input.originalInvoiceId ? { original_invoice_id: input.originalInvoiceId } : {}),
      ...(input.reference ? { reference: input.reference } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.draft === false ? {} : { status_id: 'DRAFT' }),
      credit_note_lines: lines,
      idempotency_id: idempotencyId(),
    },
  });
  return changed(answer);
}

export async function releaseSalesCreditNote(client: UpstreamClient, input: { creditNoteId: string }) {
  const status = await statusOf(client, 'sales_credit_notes', input.creditNoteId);
  if (status !== 'DRAFT') throw new Error(`Refused: only a draft is released; this credit note has status ${status ?? 'unknown'}. Nothing was sent.`);
  return changed(await client.post(`/sales_credit_notes/${input.creditNoteId}/release`));
}

export async function deleteDraftSalesCreditNote(client: UpstreamClient, input: { creditNoteId: string }) {
  return deleteDraft(client, 'sales_credit_notes', input.creditNoteId, 'credit note');
}

// ---------------------------------------------------------------------------
// Purchases

export async function createPurchaseInvoice(
  client: UpstreamClient,
  input: { contactId: string; date?: string; dueDate?: string; vendorReference?: string; notes?: string; draft?: boolean; lines: LineInput[] },
) {
  const defaults = await contactFor(client, input.contactId, 'purchase');
  if (input.vendorReference) await refuseDuplicatePurchase(client, input.contactId, input.vendorReference);
  const { lines } = await buildLines(client, 'purchase', input.lines, defaults);
  const day = input.date ?? today();
  const dueDate = input.dueDate ?? addDays(day, defaults.creditDays ?? 30);
  const answer = await client.post('/purchase_invoices', {
    purchase_invoice: {
      contact_id: input.contactId,
      date: day,
      due_date: dueDate,
      ...(input.vendorReference ? { vendor_reference: input.vendorReference } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.draft ? { status_id: 'DRAFT' } : {}),
      invoice_lines: lines,
      idempotency_id: idempotencyId(),
    },
  });
  return changed(answer);
}

/**
 * A supplier's invoice is entered once: an invoice from the same supplier with the same reference (the supplier's
 * invoice number) that is not void is reported instead of entering it again.
 */
async function refuseDuplicatePurchase(client: UpstreamClient, contactId: string, reference: string) {
  const { items } = await listAll(client, '/purchase_invoices', { contact_id: contactId, search: reference, attributes: 'vendor_reference,status' }, 2);
  const wanted = reference.trim().toLowerCase();
  const same = items.find(
    item => typeof item.vendor_reference === 'string' && item.vendor_reference.trim().toLowerCase() === wanted && link(item.status)?.id !== 'VOID',
  );
  if (same) {
    throw new Error(
      `Refused: this supplier already has a purchase invoice with the reference ${reference} in Sage (id ${String(same.id)}). It was not entered again. Nothing was sent.`,
    );
  }
}

export async function releasePurchaseInvoice(client: UpstreamClient, input: { invoiceId: string }) {
  const status = await statusOf(client, 'purchase_invoices', input.invoiceId);
  if (status !== 'DRAFT') throw new Error(`Refused: only a draft is released; this invoice has status ${status ?? 'unknown'}. Nothing was sent.`);
  return changed(await client.post(`/purchase_invoices/${input.invoiceId}/release`));
}

export async function deleteDraftPurchaseInvoice(client: UpstreamClient, input: { invoiceId: string }) {
  return deleteDraft(client, 'purchase_invoices', input.invoiceId, 'purchase invoice');
}

export async function createPurchaseCreditNote(
  client: UpstreamClient,
  input: { contactId: string; originalInvoiceId?: string; date?: string; vendorReference?: string; notes?: string; lines: LineInput[] },
) {
  const defaults = await contactFor(client, input.contactId, 'purchase');
  const { lines } = await buildLines(client, 'purchase', input.lines, defaults);
  const answer = await client.post('/purchase_credit_notes', {
    purchase_credit_note: {
      contact_id: input.contactId,
      date: input.date ?? today(),
      ...(input.originalInvoiceId ? { original_invoice_id: input.originalInvoiceId } : {}),
      ...(input.vendorReference ? { vendor_reference: input.vendorReference } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      credit_note_lines: lines,
      idempotency_id: idempotencyId(),
    },
  });
  return changed(answer);
}

// ---------------------------------------------------------------------------
// Payments in the books

export const allocationInput = z
  .strictObject({
    invoiceId: sageId('The invoice (sales for a customer receipt, purchase for a supplier payment).').optional(),
    invoiceNumber: plainText(60).optional().describe('Or the invoice number as Sage shows it (SI-104), or the supplier’s reference.'),
    amount: moneyInput.positive().describe('The part of the payment that settles this invoice.'),
  })
  .refine(value => (value.invoiceId === undefined) !== (value.invoiceNumber === undefined), 'give invoiceId or invoiceNumber, not both');

async function findInvoice(client: UpstreamClient, path: '/sales_invoices' | '/purchase_invoices', id: string | undefined, number: string | undefined) {
  if (id) return getRecord(client, path.slice(1), id, { attributes: 'contact,status,outstanding_amount,currency,invoice_number,vendor_reference' });
  const { items } = await listAll(client, path, { search: number, attributes: 'contact,status,outstanding_amount,currency,invoice_number,vendor_reference' }, 2);
  const wanted = String(number).toLowerCase();
  const matches = items.filter(item => [item.invoice_number, item.vendor_reference, item.displayed_as].some(value => typeof value === 'string' && value.toLowerCase() === wanted));
  if (matches.length !== 1) throw new Error(`No single invoice has the number ${number}. Nothing was sent.`);
  return matches[0] as Record<string, unknown>;
}

/**
 * Record in the books that a customer has paid, or that a supplier was paid, and settle the invoices with it. Nothing
 * is paid and no money moves: the payment has already happened, and the contact is the invoices' own contact.
 */
export async function recordContactPayment(
  client: UpstreamClient,
  input: {
    kind: 'customer_receipt' | 'supplier_payment';
    date?: string;
    bankAccountId?: string;
    paymentMethod?: 'CASH' | 'CHECK' | 'ELECTRONIC' | 'CREDIT_DEBIT' | 'ONLINE_PAYMENT';
    reference?: string;
    invoices: Array<{ invoiceId?: string; invoiceNumber?: string; amount: number }>;
  },
) {
  const path = input.kind === 'customer_receipt' ? '/sales_invoices' : '/purchase_invoices';
  const allocations: Array<{ artefact_id: string; amount: number }> = [];
  let contactId: string | undefined;
  let currency: string | undefined;
  let total = 0;
  for (const [index, wanted] of input.invoices.entries()) {
    const invoice = await findInvoice(client, path, wanted.invoiceId, wanted.invoiceNumber);
    const id = String(invoice.id ?? '');
    const status = link(invoice.status)?.id;
    if (status !== 'UNPAID' && status !== 'PART_PAID') {
      throw new Error(`invoices[${index}]: the invoice is not open (status ${status ?? 'unknown'}). Nothing was sent.`);
    }
    const contact = link(invoice.contact)?.id;
    if (!contact || (contactId && contact !== contactId)) throw new Error('All invoices of one payment must be for the same contact. Nothing was sent.');
    contactId = contact;
    const invoiceCurrency = link(invoice.currency)?.id;
    if (currency && invoiceCurrency && invoiceCurrency !== currency) throw new Error('All invoices of one payment must be in the same currency. Nothing was sent.');
    currency ??= invoiceCurrency;
    const amount = Math.round(wanted.amount * 100);
    const outstanding = toMinor(invoice.outstanding_amount) ?? 0;
    if (amount > outstanding) {
      throw new Error(`invoices[${index}]: the amount is more than the ${fromMinor(outstanding)} still open on the invoice. Nothing was sent.`);
    }
    if (allocations.some(allocation => allocation.artefact_id === id)) throw new Error(`invoices[${index}]: the same invoice twice. Nothing was sent.`);
    allocations.push({ artefact_id: id, amount: Number(fromMinor(amount)) });
    total += amount;
  }
  let bankAccountId = input.bankAccountId;
  if (!bankAccountId) {
    const { items } = await listAll(client, '/bank_accounts', { attributes: 'is_business_default_bank_account' }, 2);
    const preferred = items.find(item => item.is_business_default_bank_account === true) ?? (items.length === 1 ? items[0] : undefined);
    bankAccountId = preferred && isSageId(preferred.id) ? preferred.id : undefined;
    if (!bankAccountId) throw new Error('Give bankAccountId: the business has no default bank account (list_bank_accounts). Nothing was sent.');
  }
  const answer = await client.post('/contact_payments', {
    contact_payment: {
      transaction_type_id: input.kind === 'customer_receipt' ? 'CUSTOMER_RECEIPT' : 'VENDOR_PAYMENT',
      contact_id: contactId,
      bank_account_id: bankAccountId,
      date: input.date ?? today(),
      total_amount: Number(fromMinor(total)),
      ...(currency ? { currency_id: currency } : {}),
      ...(input.paymentMethod ? { payment_method_id: input.paymentMethod } : {}),
      ...(input.reference ? { reference: input.reference } : {}),
      allocated_artefacts: allocations,
      idempotency_id: idempotencyId(),
    },
  });
  // The answer is Sage's record, not our input: after a repeat with a retry key it is the payment Sage made first.
  const record = (answer ?? {}) as Record<string, unknown>;
  const allocated = Array.isArray(record.allocated_artefacts) ? (record.allocated_artefacts as Record<string, unknown>[]) : [];
  return {
    id: String(record.id ?? ''),
    kind: input.kind,
    contact: link(record.contact),
    date: typeof record.date === 'string' ? record.date : null,
    total: money(record.total_amount),
    currency: link(record.currency)?.id ?? null,
    bankAccount: link(record.bank_account),
    allocations: allocated.map(allocation => ({ invoiceId: link(allocation.artefact)?.id ?? null, amount: money(allocation.amount) })),
  };
}

// ---------------------------------------------------------------------------
// Journals

export const journalLineInput = z.strictObject({
  ledgerAccount: ledgerAccountInput,
  debit: moneyInput.optional().describe('Debit amount (give debit or credit).'),
  credit: moneyInput.optional().describe('Credit amount (give debit or credit).'),
  details: plainText(200).optional(),
  includeOnTaxReturn: z.boolean().optional().describe('Whether the line counts on the VAT return (default false).'),
});

export async function createJournal(
  client: UpstreamClient,
  input: { date?: string; reference: string; description?: string; lines: Array<z.infer<typeof journalLineInput>> },
) {
  let debit = 0;
  let credit = 0;
  for (const [index, line] of input.lines.entries()) {
    const d = Math.round((line.debit ?? 0) * 100);
    const c = Math.round((line.credit ?? 0) * 100);
    if ((d === 0) === (c === 0)) throw new Error(`lines[${index}]: give a debit or a credit, not both and not neither. Nothing was sent.`);
    debit += d;
    credit += c;
  }
  if (debit !== credit) {
    throw new Error(`The journal does not balance: debits ${fromMinor(debit)}, credits ${fromMinor(credit)}. Nothing was sent.`);
  }
  const accounts = new Map<string, string>();
  const lines = [];
  for (const line of input.lines) {
    lines.push({
      ledger_account_id: await resolveLedgerAccount(client, line.ledgerAccount, accounts),
      debit: line.debit ?? 0,
      credit: line.credit ?? 0,
      ...(line.details ? { details: line.details } : {}),
      include_on_tax_return: line.includeOnTaxReturn ?? false,
    });
  }
  const answer = (await client.post('/journals', {
    journal: {
      date: input.date ?? today(),
      reference: input.reference,
      ...(input.description ? { description: input.description } : {}),
      journal_lines: lines,
      idempotency_id: idempotencyId(),
    },
  })) as Record<string, unknown> | null;
  // The answer is Sage's record, not our input: after a repeat with a retry key it is the journal Sage made first.
  const sageLines = Array.isArray(answer?.journal_lines) ? (answer.journal_lines as Record<string, unknown>[]) : null;
  const sageDebit = sageLines ? sageLines.reduce((sum, line) => sum + (toMinor(line.debit) ?? 0), 0) : null;
  return {
    id: String(answer?.id ?? ''),
    reference: text(answer?.reference),
    date: typeof answer?.date === 'string' ? answer.date : null,
    total: sageDebit === null ? (money(answer?.total) ?? null) : fromMinor(sageDebit),
    lines: sageLines ? sageLines.length : null,
  };
}

// ---------------------------------------------------------------------------
// Attachments

export const ATTACHMENT_CONTEXTS = {
  sales_invoice: 'SALES_INVOICE',
  sales_credit_note: 'SALES_CREDIT_NOTE',
  sales_quote: 'SALES_QUOTE',
  sales_estimate: 'SALES_ESTIMATE',
  purchase_invoice: 'PURCHASE_INVOICE',
  purchase_credit_note: 'PURCHASE_CREDIT_NOTE',
  contact: 'CONTACT',
  journal: 'JOURNAL',
} as const;

/** Largest file attached, before base64. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export async function attachFile(
  client: UpstreamClient,
  input: { context: keyof typeof ATTACHMENT_CONTEXTS; recordId: string; fileName: string; mimeType: string; contentBase64: string; description?: string },
) {
  const bytes = Buffer.from(input.contentBase64, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`The file must be 1 byte to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Nothing was sent.`);
  }
  const extension = /\.([a-z0-9]{1,8})$/i.exec(input.fileName)?.[1]?.toLowerCase();
  const answer = (await client.post('/attachments', {
    attachment: {
      file: bytes.toString('base64'),
      file_name: input.fileName,
      mime_type: input.mimeType,
      ...(extension ? { file_extension: `.${extension}` } : {}),
      file_size: bytes.length,
      ...(input.description ? { description: input.description } : {}),
      attachment_context_type_id: ATTACHMENT_CONTEXTS[input.context],
      attachment_context_id: input.recordId,
      // Sage takes no idempotency id on attachments (IdempotencyNotEnabled).
    },
  })) as Record<string, unknown> | null;
  return { id: String(answer?.id ?? ''), fileName: text(answer?.file_name) ?? input.fileName, size: bytes.length, context: input.context, recordId: input.recordId };
}

// ---------------------------------------------------------------------------
// Products

export const productFields = {
  description: plainText(200).optional(),
  itemCode: plainText(50).optional().describe('Item code (unique).'),
  salesPrice: moneyInput.optional().describe('Selling price excluding VAT (the first price band).'),
  costPrice: moneyInput.optional(),
  salesLedgerAccount: ledgerAccountInput.optional(),
  purchaseLedgerAccount: ledgerAccountInput.optional(),
  notes: plainText(2000).optional(),
  active: z.boolean().optional(),
};
type ProductFields = { [K in keyof typeof productFields]?: z.infer<(typeof productFields)[K]> };

async function productBody(client: UpstreamClient, fields: ProductFields, productId?: string) {
  const accounts = new Map<string, string>();
  const body: Record<string, unknown> = {};
  if (fields.description !== undefined) body.description = fields.description;
  if (fields.itemCode !== undefined) body.item_code = fields.itemCode;
  if (fields.costPrice !== undefined) body.cost_price = fields.costPrice;
  if (fields.notes !== undefined) body.notes = fields.notes;
  if (fields.active !== undefined) body.active = fields.active;
  if (fields.salesLedgerAccount) body.sales_ledger_account_id = await resolveLedgerAccount(client, fields.salesLedgerAccount, accounts);
  if (fields.purchaseLedgerAccount) body.purchase_ledger_account_id = await resolveLedgerAccount(client, fields.purchaseLedgerAccount, accounts);
  if (fields.salesPrice !== undefined) {
    let priceTypeId: string | undefined;
    if (productId) {
      const current = await getRecord(client, 'products', productId, { attributes: 'sales_prices' });
      const first = Array.isArray(current?.sales_prices) ? (current.sales_prices[0] as Record<string, unknown> | undefined) : undefined;
      priceTypeId = link(first?.product_sales_price_type)?.id;
    }
    if (!priceTypeId) {
      const { items } = await listAll(client, '/product_sales_price_types', {}, 1);
      priceTypeId = typeof items[0]?.id === 'string' ? items[0].id : undefined;
    }
    if (!priceTypeId) throw new Error('Sage has no price band for products in this business. Nothing was sent.');
    body.sales_prices = [{ product_sales_price_type_id: priceTypeId, price: fields.salesPrice, price_includes_tax: false }];
  }
  return body;
}

function productAnswer(raw: unknown) {
  const record = (raw ?? {}) as Record<string, unknown>;
  return { id: String(record.id ?? ''), itemCode: text(record.item_code), description: text(record.description) ?? text(record.displayed_as) };
}

export async function createProduct(client: UpstreamClient, input: { description: string; salesLedgerAccount: string; purchaseLedgerAccount: string } & ProductFields) {
  const body = await productBody(client, input);
  return productAnswer(await client.post('/products', { product: { ...body, idempotency_id: idempotencyId() } }));
}

export async function updateProduct(client: UpstreamClient, input: { productId: string; fields: ProductFields }) {
  const body = await productBody(client, input.fields, input.productId);
  if (Object.keys(body).length === 0) throw new Error('Nothing to change was given. Nothing was sent.');
  return productAnswer(await client.put(`/products/${input.productId}`, { product: body }));
}
