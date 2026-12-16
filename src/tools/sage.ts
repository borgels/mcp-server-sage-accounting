import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { newRetryKey, RETRY_KEY, RETRY_KEY_REFUSED, retryKeyFits, runWithRetryKey } from '../sage/retry-key.js';
import {
  DELETE_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../sage/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../sage/audit.js';
import { readOnlyClient, type UpstreamClient } from '../sage/client.js';
import { ActAsRefusedError, type ActAs } from '../act-as.js';
import { formatUnknownError, type SecretRedactor } from '../errors.js';
import type { FunctionId } from '../functions.js';
import { batchChangedNothing, batchItems, batchOutputShape, batchSummary, type BatchOutcome } from '../batch.js';
import {
  checkInputPolicy,
  checkToolPolicy,
  currentActAs,
  isToolDisabled,
  redactInScope,
  runInCallScope,
  validatePolicyConfig,
} from '../sage/policy.js';
import {
  allocationInput,
  attachFile,
  ATTACHMENT_CONTEXTS,
  contactFields,
  convertQuoteToInvoice,
  createContact,
  createJournal,
  createProduct,
  createPurchaseCreditNote,
  createPurchaseInvoice,
  releasePurchaseInvoice,
  deleteDraftPurchaseInvoice,
  createQuote,
  createSalesCreditNote,
  createSalesInvoice,
  dateInput,
  deleteDraftQuote,
  deleteDraftSalesCreditNote,
  deleteDraftSalesInvoice,
  journalLineInput,
  ledgerAccountInput,
  linesInput,
  productFields,
  recordContactPayment,
  releaseSalesCreditNote,
  releaseSalesInvoice,
  sageId,
  updateContact,
  updateProduct,
  updateQuote,
  updateSalesInvoice,
} from '../sage/changes.js';
import {
  businessesOutputShape,
  businessOutputShape,
  checkConnection,
  checkConnectionOutputShape,
  contactListOutputShape,
  documentOutputShape,
  getBusiness,
  getContact,
  getDocument,
  listBusinesses,
  listContacts,
  listLedgerAccounts,
  listProducts,
  listQuotes,
  listTaxRates,
  listVatReturns,
  vatReturnsOutputShape,
  productListOutputShape,
  quoteListOutputShape,
  selectBusiness,
} from '../sage/lookups.js';
import {
  agingOutputShape,
  balancesOutputShape,
  bankAccounts,
  bankAccountsOutputShape,
  invoiceListOutputShape,
  ledgerEntries,
  ledgerEntriesOutputShape,
  listInvoices,
  partyBalances,
  receivablesAging,
  trialBalance,
  trialBalanceOutputShape,
  unreconciled,
  unreconciledOutputShape,
} from '../sage/reports.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS | typeof DELETE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (SageClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

export type SageChangeAction = 'create' | 'update' | 'delete' | 'release' | 'convert' | 'record' | 'attach' | 'select';
export type SageChangeRecord =
  | 'business'
  | 'customer'
  | 'supplier'
  | 'sales_quote'
  | 'sales_invoice'
  | 'sales_credit_note'
  | 'purchase_invoice'
  | 'purchase_credit_note'
  | 'contact_payment'
  | 'journal'
  | 'attachment'
  | 'product';

/**
 * The type a logged value must have; anything else is left out of the values.
 *   id      a Sage id, in clear
 *   date    a date YYYY-MM-DD, in clear
 *   code    a code from the business's own lists (a nominal code, a tax rate), in clear
 *   count   the number of entries in a list, never the entries
 *   flag    true or false, in clear
 *   kind    one value from a fixed list the tool's schema allows, in clear
 *   fields  the names of the fields given, never their values
 * Names, e-mail addresses, amounts, texts and other values a person wrote are never log fields.
 */
export type SageLogFieldType = 'id' | 'date' | 'code' | 'count' | 'flag' | 'kind' | 'fields';

export interface SageLogField {
  readonly name: string;
  readonly type: SageLogFieldType;
}

/**
 * Write tools only: what the change does, for a host that logs a change before it is sent. `logFields` are the input
 * fields that identify it, each with the one type its value must have.
 */
export interface SageChangeSpec {
  readonly action: SageChangeAction;
  readonly record: SageChangeRecord;
  /**
   * Always false: Sage Accounting's API cannot move money. Releasing an invoice posts it in the books; recording a
   * payment enters one that has happened, settled against the invoices' own contact; no tool takes a receiver of
   * money and none sets bank details.
   */
  readonly movesMoney: false;
  readonly logFields: readonly SageLogField[];
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`sage_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps Sage's response into
   * exactly this shape (src/sage/values.ts has the conventions for amounts and dates). An answer that does not fit is
   * never refused, it goes on as text only (mcpToolResult).
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /** True when the tool can read more than its name says. No tool here is broad. */
  broad?: boolean;
  /** A batch tool (src/batch.ts). */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /** The business functions the tool carries out against Sage's API (src/functions.ts). */
  functions: readonly FunctionId[];
  /** Write tools: what the change does. */
  change?: SageChangeSpec;
  /** True when a person should confirm each call outside the chat. No tool here moves money, so none is. */
  requiresConfirmation?: boolean;
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

/** Changes that create something in Sage, each with an idempotency id: these take a retry key. */
const CREATING: ReadonlySet<SageChangeAction> = new Set(['create', 'convert', 'record']);

/**
 * The retry key of a change that creates something. Every idempotency id the call sends is derived from it, so a
 * call repeated with the same key is carried out at most once by Sage (for 7 days).
 */
export const retryKeyInput = z
  .string()
  .trim()
  .toLowerCase()
  .regex(RETRY_KEY, 'must be 32 hexadecimal characters')
  .optional()
  .describe(
    'Only when repeating a change whose answer said it may have been carried out: the retryKey that answer gave, with exactly the same other values. Sage then carries it out at most once. A key from another change is refused. Leave out otherwise.',
  );

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  const inputShape = definition.change && CREATING.has(definition.change.action) ? { ...definition.inputShape, retryKey: retryKeyInput } : definition.inputShape;
  return {
    ...definition,
    inputShape,
    description,
    inputSchema: z.strictObject(inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const change = (action: SageChangeAction, record: SageChangeRecord, logFields: Record<string, SageLogFieldType>): SageChangeSpec => ({
  action,
  record,
  movesMoney: false,
  logFields: Object.entries(logFields).map(([name, type]) => ({ name, type })),
});

const READ = (path: string): UpstreamOperation => ({ access: 'read', method: 'GET', path });
const WRITE = (method: UpstreamOperation['method'], path: string): UpstreamOperation => ({ access: 'write', method, path });

/** Reads every summarising tool makes for the business's financial year and base currency. */
const SETTINGS = READ('/financial_settings');
/** Reads a tool makes to work out lines: ledger accounts by code, tax rates, products and services, the contact. */
const LINE_READS = [
  READ('/business_settings'),
  READ('/financial_settings'),
  READ('/contacts/{contactId}'),
  READ('/ledger_accounts'),
  READ('/tax_rates'),
  READ('/tax_rates/{taxRate}'),
  READ('/ledger_accounts/{ledgerAccount}'),
  READ('/products/{productId}'),
  READ('/services/{serviceId}'),
];

const WRITE_NOTE = 'Made at once in Sage with the signed-in person’s own Sage user (their initials are on it), within their user access in Sage.';

// ---------------------------------------------------------------------------
// Inputs

const optionalDate = (what: string) => dateInput.optional().describe(what);
const search = z.string().trim().min(1).max(100).refine(value => !/[\u0000-\u001f]/.test(value), 'no control characters');
const limit = (max: number, fallback: number) => z.number().int().min(1).max(max).optional().describe(`Most rows in the answer (default ${fallback}, at most ${max}).`);
const financialYearInput = z
  .enum(['current', 'previous'])
  .optional()
  .describe('The business’s current or previous financial year, from its own year end in Sage (never the calendar year). Used when no dates are given.');
const salesStatus = z.enum(['DRAFT', 'PRO_FORMA', 'UNPAID', 'PART_PAID', 'PAID', 'VOID']);
const purchaseStatus = z.enum(['UNPAID', 'PART_PAID', 'PAID', 'DISPUTED']);
const quoteStatus = z.enum(['DRAFT', 'PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CONVERTED', 'INVOICED']);
const quoteKind = z.enum(['quote', 'estimate']).optional().describe('quote (default) or estimate, as the business calls them in Sage.');
const plain = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value), 'no control characters');

const invoiceListShape = {
  contactId: sageId('Only this contact.').optional(),
  status: z.string().trim().regex(/^[A-Z_]{3,20}$/).optional().describe('Only this status (see the status list in the description).'),
  openOnly: z.boolean().optional().describe('Only unpaid and part-paid (and disputed purchase invoices).'),
  overdueOnly: z.boolean().optional().describe('Only open ones past their due date.'),
  fromDate: optionalDate('Invoice date from.'),
  toDate: optionalDate('Invoice date to.'),
  dueFrom: optionalDate('Due date from (open ones only).'),
  dueTo: optionalDate('Due date to (open ones only).'),
  search: search.optional().describe('Search in the number, reference and contact name.'),
  limit: limit(500, 100),
};

// ---------------------------------------------------------------------------
// The tools

const TOOL_TABLE: ToolDefinition[] = [
  defineTool({
    name: 'sage_check_connection',
    title: 'Check Sage Accounting connection',
    description:
      'Check that the connection works: Sage accepts the access, the signed-in user can open the business and read its settings, and the subscription is active. On failure the answer has connected false, a reason (access_refused, no_permission, no_subscription, business_not_found, business_inactive, unavailable) and a sentence about what to do.',
    inputShape: {},
    outputShape: checkConnectionOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Checked the connection.',
    upstream: [READ('/businesses'), READ('/businesses/lead'), READ('/businesses/{businessId}'), SETTINGS, READ('/user')],
    functions: [],
    handler: async client => checkConnection(client),
  }),
  defineTool({
    name: 'sage_list_businesses',
    title: 'List businesses (Sage Accounting)',
    description:
      'The businesses the signed-in Sage user can open, which one this connection works in now, and which ones it may switch to (select_business).',
    inputShape: {},
    outputShape: businessesOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed the businesses.',
    upstream: [READ('/businesses'), READ('/businesses/lead')],
    functions: [],
    handler: async client => listBusinesses(client),
  }),
  defineTool({
    name: 'sage_select_business',
    title: 'Select business (Sage Accounting)',
    description:
      'Work in another of the signed-in user’s businesses: every call after this one, changes included, is made in it (sent as X-Business). Changes no data in Sage, but decides where later changes land, so it counts as a change. Refused for a business this connection may not use.',
    inputShape: { businessId: sageId('The business (list_businesses).') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Selected the business.',
    upstream: [READ('/businesses')],
    // Choosing the business is none of the functions.
    functions: [],
    change: change('select', 'business', { businessId: 'id' }),
    handler: async (client, input) => selectBusiness(client, input),
  }),
  defineTool({
    name: 'sage_get_business',
    title: 'Get business (Sage Accounting)',
    description:
      'The business this connection works in: name, country, subscription, base currency, the current and previous financial year (from its own year end; a first year can be up to 18 months), the lockdown date, accounting type and VAT scheme.',
    inputShape: {},
    outputShape: businessOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the business.',
    upstream: [READ('/businesses'), READ('/businesses/lead'), READ('/businesses/{businessId}'), SETTINGS],
    functions: [],
    handler: async client => getBusiness(client),
  }),

  // -------------------------------------------------------------------------
  // Summaries

  defineTool({
    name: 'sage_receivables_aging',
    title: 'Aged receivables (Sage Accounting)',
    description:
      'Who owes the business money and how late: open sales invoices less open credit notes per customer, split into not due, 1-30, 31-60, 61-90 and over 90 days past due, in the base currency, largest first; plus the invoices more than minDaysOverdue days past due. "Which customers are more than 30 days overdue?" is minDaysOverdue 30.',
    inputShape: {
      asOf: optionalDate('The day to age on (default today).'),
      minDaysOverdue: z.number().int().min(0).max(3650).optional().describe('Only customers and invoices more than this many days past due (default 0: everything open).'),
      contactId: sageId('Only this customer.').optional(),
      limit: limit(500, 100),
    },
    outputShape: agingOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Aged the receivables.',
    upstream: [SETTINGS, READ('/sales_invoices'), READ('/sales_credit_notes')],
    functions: [],
    handler: async (client, input) => receivablesAging(client, input),
  }),
  defineTool({
    name: 'sage_customer_balances',
    title: 'Customer balances (Sage Accounting)',
    description:
      'What each customer owes: open sales invoices less open credit notes, how much of it is overdue and by how long, in the base currency, largest first.',
    inputShape: {
      asOf: optionalDate('The day (default today).'),
      minDaysOverdue: z.number().int().min(0).max(3650).optional().describe('Only customers with something more than this many days overdue.'),
      contactId: sageId('Only this customer.').optional(),
      limit: limit(500, 100),
    },
    outputShape: balancesOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Summed the customer balances.',
    upstream: [SETTINGS, READ('/sales_invoices'), READ('/sales_credit_notes')],
    functions: [],
    handler: async (client, input) => partyBalances(client, 'sales', input),
  }),
  defineTool({
    name: 'sage_supplier_balances',
    title: 'Supplier balances (Sage Accounting)',
    description:
      'What the business owes each supplier: open purchase invoices less open credit notes, how much is overdue and by how long, in the base currency, largest first.',
    inputShape: {
      asOf: optionalDate('The day (default today).'),
      minDaysOverdue: z.number().int().min(0).max(3650).optional().describe('Only suppliers with something more than this many days overdue.'),
      contactId: sageId('Only this supplier.').optional(),
      limit: limit(500, 100),
    },
    outputShape: balancesOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Summed the supplier balances.',
    upstream: [SETTINGS, READ('/purchase_invoices'), READ('/purchase_credit_notes')],
    functions: [],
    handler: async (client, input) => partyBalances(client, 'purchase', input),
  }),
  defineTool({
    name: 'sage_get_trial_balance',
    title: 'Trial balance (Sage Accounting)',
    description:
      'The trial balance for a period: opening balance, movement and closing balance per ledger account, with totals and whether it balances. Without dates: the current financial year. With toDate only (e.g. 2026-03-31): from the start of the financial year that holds it. The financial year comes from the business’s own settings, never the calendar year.',
    inputShape: {
      fromDate: optionalDate('First day.'),
      toDate: optionalDate('Last day.'),
      financialYear: financialYearInput,
      hideZero: z.boolean().optional().describe('Leave out accounts with nothing on them (default false).'),
    },
    outputShape: trialBalanceOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the trial balance.',
    upstream: [SETTINGS, READ('/trial_balance')],
    functions: [],
    handler: async (client, input) => trialBalance(client, input),
  }),
  defineTool({
    name: 'sage_list_ledger_entries',
    title: 'Ledger entries (Sage Accounting)',
    description:
      'Postings in the ledger for a period, on one account (id or nominal code such as "7100") or all, optionally only those of at least minAmount, with the sums. Without dates: the current financial year; financialYear previous gives last year. The financial year comes from the business’s own settings.',
    inputShape: {
      ledgerAccount: ledgerAccountInput.optional(),
      fromDate: optionalDate('First day.'),
      toDate: optionalDate('Last day.'),
      financialYear: financialYearInput,
      minAmount: z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/).optional().describe('Only entries with a debit or credit of at least this amount ("5000.00").'),
      limit: limit(1000, 200),
    },
    outputShape: ledgerEntriesOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed ledger entries.',
    upstream: [SETTINGS, READ('/ledger_accounts'), READ('/ledger_accounts/{ledgerAccount}'), READ('/ledger_entries')],
    functions: [],
    handler: async (client, input) => ledgerEntries(client, input),
  }),
  defineTool({
    name: 'sage_list_bank_accounts',
    title: 'Bank accounts (Sage Accounting)',
    description: 'The business’s bank accounts with their balance in the books today, per currency. Bank details (account number, sort code, IBAN) are never shown.',
    inputShape: { includeInactive: z.boolean().optional() },
    outputShape: bankAccountsOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed bank accounts.',
    upstream: [READ('/bank_accounts'), SETTINGS],
    functions: [],
    handler: async (client, input) => bankAccounts(client, input),
  }),
  defineTool({
    name: 'sage_list_unreconciled',
    title: 'Not reconciled yet (Sage Accounting)',
    description:
      'What is not reconciled yet, per bank account: the last bank reconciliation (statement date, balances, difference) and every entry on the bank account after that statement date, with money in and out. Sage’s API does not mark single transactions as reconciled, so items left out of an earlier statement are not shown.',
    inputShape: { bankAccountId: sageId('Only this bank account.').optional(), limit: limit(500, 100) },
    outputShape: unreconciledOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed what is not reconciled.',
    upstream: [SETTINGS, READ('/bank_accounts'), READ('/bank_reconciliations'), READ('/ledger_entries')],
    functions: [],
    handler: async (client, input) => unreconciled(client, input),
  }),

  // -------------------------------------------------------------------------
  // Contacts

  defineTool({
    name: 'sage_list_contacts',
    title: 'List contacts (Sage Accounting)',
    description: 'Customers and suppliers: name, reference, e-mail, phone, payment terms, credit limit and balance. Search in name and reference. Bank details are never shown.',
    inputShape: {
      search: search.optional().describe('Search in name, company name and reference.'),
      type: z.enum(['customer', 'supplier']).optional(),
      email: z.string().trim().max(254).optional().describe('Only the contact with this e-mail address.'),
      page: z.number().int().min(1).max(1000).optional(),
      pageSize: z.number().int().min(1).max(200).optional().describe('Rows per page (default 50).'),
    },
    outputShape: contactListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed contacts.',
    upstream: [READ('/contacts')],
    functions: [],
    handler: async (client, input) => listContacts(client, input),
  }),
  defineTool({
    name: 'sage_get_contact',
    title: 'Get contact (Sage Accounting)',
    description: 'One customer or supplier with addresses, contact person, payment terms, defaults and balance. Bank details are never shown.',
    inputShape: { contactId: sageId('The contact (list_contacts).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the contact.',
    upstream: [READ('/contacts/{contactId}')],
    functions: [],
    handler: async (client, input) => getContact(client, input),
  }),
  defineTool({
    name: 'sage_create_customer',
    title: 'Create customer (Sage Accounting)',
    description: `Create a customer, with payment terms, address and contact details. Bank details cannot be set. Check with list_contacts first that the customer is not there already. ${WRITE_NOTE}`,
    inputShape: {
      name: plain(200).describe('Name of the customer.'),
      ...contactFields,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created the customer.',
    upstream: [WRITE('POST', '/contacts')],
    // Creating a customer is none of the business functions.
    functions: [],
    change: change('create', 'customer', { creditDays: 'code' }),
    handler: async (client, input) => createContact(client, { ...input, type: 'customer' }),
  }),
  defineTool({
    name: 'sage_update_customer',
    title: 'Update customer (Sage Accounting)',
    description: `Change a customer’s name, reference, payment terms, credit limit, VAT number, address, e-mail, phone or notes. Refused for a contact that is not a customer. Bank details cannot be changed. ${WRITE_NOTE}`,
    inputShape: {
      contactId: sageId('The customer.'),
      name: plain(200).optional(),
      fields: z.strictObject(contactFields).optional().describe('Only the fields to change.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated the customer.',
    upstream: [READ('/contacts/{contactId}'), WRITE('PUT', '/contacts/{contactId}')],
    // Changing terms or an address is none of the functions; bank details cannot be set.
    functions: [],
    change: change('update', 'customer', { contactId: 'id', fields: 'fields' }),
    handler: async (client, input) => updateContact(client, { ...input, type: 'customer' }),
  }),
  defineTool({
    name: 'sage_create_supplier',
    title: 'Create supplier (Sage Accounting)',
    description: `Create a supplier, with payment terms, address and contact details. Bank details cannot be set. Check with list_contacts first that the supplier is not there already. ${WRITE_NOTE}`,
    inputShape: {
      name: plain(200).describe('Name of the supplier.'),
      ...contactFields,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created the supplier.',
    upstream: [WRITE('POST', '/contacts')],
    // Creating a supplier is supplier.create (bank details cannot be set).
    functions: ['supplier.create'],
    change: change('create', 'supplier', { creditDays: 'code' }),
    handler: async (client, input) => createContact(client, { ...input, type: 'supplier' }),
  }),
  defineTool({
    name: 'sage_update_supplier',
    title: 'Update supplier (Sage Accounting)',
    description: `Change a supplier’s name, reference, payment terms, credit limit, VAT number, address, e-mail, phone or notes. Refused for a contact that is not a supplier. Bank details cannot be changed. ${WRITE_NOTE}`,
    inputShape: {
      contactId: sageId('The supplier.'),
      name: plain(200).optional(),
      fields: z.strictObject(contactFields).optional().describe('Only the fields to change.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated the supplier.',
    upstream: [READ('/contacts/{contactId}'), WRITE('PUT', '/contacts/{contactId}')],
    // Changing terms or an address is none of the functions; bank details cannot be set.
    functions: [],
    change: change('update', 'supplier', { contactId: 'id', fields: 'fields' }),
    handler: async (client, input) => updateContact(client, { ...input, type: 'supplier' }),
  }),

  // -------------------------------------------------------------------------
  // Quotes and estimates

  defineTool({
    name: 'sage_list_sales_quotes',
    title: 'List quotes (Sage Accounting)',
    description:
      'Sales quotes (or estimates) with contact, date, expiry, status and totals. Status: DRAFT, PENDING, ACCEPTED, DECLINED, EXPIRED, CONVERTED (turned into an invoice). "Which quotes to a customer have not become an invoice?" is status PENDING with the contact.',
    inputShape: {
      kind: quoteKind,
      contactId: sageId('Only this customer.').optional(),
      status: quoteStatus.optional(),
      fromDate: optionalDate('Quote date from.'),
      toDate: optionalDate('Quote date to.'),
      search: search.optional(),
      limit: limit(500, 100),
    },
    outputShape: quoteListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed quotes.',
    upstream: [READ('/sales_quotes'), READ('/sales_estimates')],
    functions: [],
    handler: async (client, input) => listQuotes(client, input),
  }),
  defineTool({
    name: 'sage_get_sales_quote',
    title: 'Get quote (Sage Accounting)',
    description: 'One sales quote (or estimate) with its lines.',
    inputShape: { kind: quoteKind, quoteId: sageId('The quote.') },
    outputShape: documentOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the quote.',
    upstream: [READ('/sales_quotes/{quoteId}'), READ('/sales_estimates/{quoteId}')],
    functions: [],
    handler: async (client, input) => getDocument(client, input.kind === 'estimate' ? 'sales_estimates' : 'sales_quotes', input.quoteId),
  }),
  defineTool({
    name: 'sage_create_sales_quote',
    title: 'Create quote (Sage Accounting)',
    description: `Create a sales quote (or estimate) for a customer. Each line has a text, quantity and unit price excluding VAT; the ledger account and tax rate default to the product’s or the customer’s, and the VAT is worked out per line. Expiry defaults to 30 days. ${WRITE_NOTE}`,
    inputShape: {
      kind: quoteKind,
      contactId: sageId('The customer.'),
      date: optionalDate('Quote date (default today).'),
      expiryDate: optionalDate('Expiry date (default date + 30 days).'),
      reference: plain(100).optional(),
      notes: plain(2000).optional(),
      lines: linesInput,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created the quote.',
    upstream: [...LINE_READS, WRITE('POST', '/sales_quotes'), WRITE('POST', '/sales_estimates')],
    // A quote is an offer; it posts nothing.
    functions: [],
    change: change('create', 'sales_quote', { contactId: 'id', kind: 'kind', date: 'date', lines: 'count' }),
    handler: async (client, input) => createQuote(client, input),
  }),
  defineTool({
    name: 'sage_update_sales_quote',
    title: 'Update quote (Sage Accounting)',
    description: `Mark a quote accepted or declined (or pending again), or change its expiry date, reference or notes. ${WRITE_NOTE}`,
    inputShape: {
      kind: quoteKind,
      quoteId: sageId('The quote.'),
      status: z.enum(['ACCEPTED', 'DECLINED', 'PENDING']).optional(),
      expiryDate: optionalDate('New expiry date.'),
      reference: plain(100).optional(),
      notes: plain(2000).optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated the quote.',
    upstream: [WRITE('PUT', '/sales_quotes/{quoteId}'), WRITE('PUT', '/sales_estimates/{quoteId}')],
    functions: [],
    change: change('update', 'sales_quote', { quoteId: 'id', kind: 'kind', status: 'kind' }),
    handler: async (client, input) => updateQuote(client, input),
  }),
  defineTool({
    name: 'sage_delete_draft_sales_quote',
    title: 'Delete draft quote (Sage Accounting)',
    description: 'Delete a quote (or estimate) that is still a draft. The status is checked right before; anything else is refused.',
    inputShape: { kind: quoteKind, quoteId: sageId('The draft quote.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Deleted the draft quote.',
    upstream: [READ('/sales_quotes/{quoteId}'), READ('/sales_estimates/{quoteId}'), WRITE('DELETE', '/sales_quotes/{quoteId}'), WRITE('DELETE', '/sales_estimates/{quoteId}')],
    functions: [],
    change: change('delete', 'sales_quote', { quoteId: 'id', kind: 'kind' }),
    handler: async (client, input) => deleteDraftQuote(client, input),
  }),

  // -------------------------------------------------------------------------
  // Sales invoices and credit notes

  defineTool({
    name: 'sage_list_sales_invoices',
    title: 'List sales invoices (Sage Accounting)',
    description:
      'Sales invoices with contact, dates, status, totals, what is still open and days overdue, with sums per currency. Status: DRAFT, PRO_FORMA, UNPAID, PART_PAID, PAID, VOID. "What does a customer owe?" is openOnly with the contact.',
    inputShape: invoiceListShape,
    outputShape: invoiceListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed sales invoices.',
    upstream: [READ('/sales_invoices')],
    functions: [],
    handler: async (client, input) => listInvoices(client, '/sales_invoices', input),
  }),
  defineTool({
    name: 'sage_get_sales_invoice',
    title: 'Get sales invoice (Sage Accounting)',
    description: 'One sales invoice with its lines and the payments against it.',
    inputShape: { invoiceId: sageId('The invoice.') },
    outputShape: documentOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the sales invoice.',
    upstream: [READ('/sales_invoices/{invoiceId}')],
    functions: [],
    handler: async (client, input) => getDocument(client, 'sales_invoices', input.invoiceId),
  }),
  defineTool({
    name: 'sage_create_sales_invoice',
    title: 'Create sales invoice (Sage Accounting)',
    description: `Create a sales invoice for a customer, as a draft by default (a draft posts nothing; release_sales_invoice posts it). Each line has a text, quantity and unit price excluding VAT; the ledger account and tax rate default to the product’s or the customer’s, and the VAT is worked out per line. Due date defaults to the customer’s terms. ${WRITE_NOTE}`,
    inputShape: {
      contactId: sageId('The customer.'),
      date: optionalDate('Invoice date (default today).'),
      dueDate: optionalDate('Due date (default from the customer’s terms).'),
      reference: plain(100).optional(),
      notes: plain(2000).optional(),
      draft: z.boolean().optional().describe('Default true. False posts the invoice at once.'),
      lines: linesInput,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created the sales invoice.',
    upstream: [...LINE_READS, WRITE('POST', '/sales_invoices')],
    functions: ['invoice.issue', 'ledger.post'],
    change: change('create', 'sales_invoice', { contactId: 'id', date: 'date', draft: 'flag', lines: 'count' }),
    handler: async (client, input) => createSalesInvoice(client, input),
  }),
  defineTool({
    name: 'sage_convert_quote_to_invoice',
    title: 'Turn a quote into an invoice (Sage Accounting)',
    description: `Turn a pending or accepted quote (or estimate) into a sales invoice with the same customer, lines, currency and notes; Sage marks the quote converted. The invoice is a draft by default: check it, then release_sales_invoice. ${WRITE_NOTE}`,
    inputShape: {
      kind: quoteKind,
      quoteId: sageId('The quote.'),
      date: optionalDate('Invoice date (default today).'),
      dueDate: optionalDate('Due date (default from the customer’s terms).'),
      draft: z.boolean().optional().describe('Default true: a draft invoice. False posts it at once.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Turned the quote into an invoice.',
    upstream: [READ('/sales_quotes/{quoteId}'), READ('/sales_estimates/{quoteId}'), WRITE('POST', '/sales_invoices')],
    functions: ['invoice.issue', 'ledger.post'],
    change: change('convert', 'sales_invoice', { quoteId: 'id', kind: 'kind', date: 'date', draft: 'flag' }),
    handler: async (client, input) => convertQuoteToInvoice(client, input),
  }),
  defineTool({
    name: 'sage_update_sales_invoice',
    title: 'Update sales invoice (Sage Accounting)',
    description: `Change a sales invoice’s due date, reference or notes. A void invoice is refused. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: sageId('The invoice.'),
      dueDate: optionalDate('New due date.'),
      reference: plain(100).optional(),
      notes: plain(2000).optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated the sales invoice.',
    upstream: [READ('/sales_invoices/{invoiceId}'), WRITE('PUT', '/sales_invoices/{invoiceId}')],
    functions: [],
    change: change('update', 'sales_invoice', { invoiceId: 'id', dueDate: 'date' }),
    handler: async (client, input) => updateSalesInvoice(client, input),
  }),
  defineTool({
    name: 'sage_release_sales_invoice',
    title: 'Release draft invoice (Sage Accounting)',
    description: `Release a draft sales invoice: it becomes an unpaid invoice and is posted in the books. Only a draft is released. ${WRITE_NOTE}`,
    inputShape: { invoiceId: sageId('The draft invoice.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Released the invoice.',
    upstream: [READ('/sales_invoices/{invoiceId}'), WRITE('POST', '/sales_invoices/{invoiceId}/release')],
    functions: ['invoice.issue', 'ledger.post'],
    change: change('release', 'sales_invoice', { invoiceId: 'id' }),
    handler: async (client, input) => releaseSalesInvoice(client, input),
  }),
  defineTool({
    name: 'sage_delete_draft_sales_invoice',
    title: 'Delete draft invoice (Sage Accounting)',
    description: 'Delete a sales invoice that is still a draft. The status is checked right before; an issued invoice is never deleted or voided.',
    inputShape: { invoiceId: sageId('The draft invoice.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Deleted the draft invoice.',
    upstream: [READ('/sales_invoices/{invoiceId}'), WRITE('DELETE', '/sales_invoices/{invoiceId}')],
    functions: [],
    change: change('delete', 'sales_invoice', { invoiceId: 'id' }),
    handler: async (client, input) => deleteDraftSalesInvoice(client, input),
  }),
  defineTool({
    name: 'sage_list_sales_credit_notes',
    title: 'List sales credit notes (Sage Accounting)',
    description: 'Sales credit notes with contact, date, status, totals and what is still unallocated, with sums per currency.',
    inputShape: invoiceListShape,
    outputShape: invoiceListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed sales credit notes.',
    upstream: [READ('/sales_credit_notes')],
    functions: [],
    handler: async (client, input) => listInvoices(client, '/sales_credit_notes', input),
  }),
  defineTool({
    name: 'sage_create_sales_credit_note',
    title: 'Create sales credit note (Sage Accounting)',
    description: `Create a credit note for a customer, optionally against an invoice, as a draft by default (release_sales_credit_note posts it). Lines as for an invoice. ${WRITE_NOTE}`,
    inputShape: {
      contactId: sageId('The customer.'),
      originalInvoiceId: sageId('The invoice it credits.').optional(),
      date: optionalDate('Date (default today).'),
      reference: plain(100).optional(),
      notes: plain(2000).optional(),
      draft: z.boolean().optional().describe('Default true. False posts it at once.'),
      lines: linesInput,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created the credit note.',
    upstream: [...LINE_READS, WRITE('POST', '/sales_credit_notes')],
    functions: ['credit_note.issue', 'ledger.post'],
    change: change('create', 'sales_credit_note', { contactId: 'id', originalInvoiceId: 'id', date: 'date', draft: 'flag', lines: 'count' }),
    handler: async (client, input) => createSalesCreditNote(client, input),
  }),
  defineTool({
    name: 'sage_release_sales_credit_note',
    title: 'Release draft credit note (Sage Accounting)',
    description: `Release a draft sales credit note so it is posted. Only a draft is released. ${WRITE_NOTE}`,
    inputShape: { creditNoteId: sageId('The draft credit note.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Released the credit note.',
    upstream: [READ('/sales_credit_notes/{creditNoteId}'), WRITE('POST', '/sales_credit_notes/{creditNoteId}/release')],
    functions: ['credit_note.issue', 'ledger.post'],
    change: change('release', 'sales_credit_note', { creditNoteId: 'id' }),
    handler: async (client, input) => releaseSalesCreditNote(client, input),
  }),
  defineTool({
    name: 'sage_delete_draft_sales_credit_note',
    title: 'Delete draft credit note (Sage Accounting)',
    description: 'Delete a sales credit note that is still a draft. The status is checked right before; an issued credit note is never deleted or voided.',
    inputShape: { creditNoteId: sageId('The draft credit note.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Deleted the draft credit note.',
    upstream: [READ('/sales_credit_notes/{creditNoteId}'), WRITE('DELETE', '/sales_credit_notes/{creditNoteId}')],
    functions: [],
    change: change('delete', 'sales_credit_note', { creditNoteId: 'id' }),
    handler: async (client, input) => deleteDraftSalesCreditNote(client, input),
  }),

  // -------------------------------------------------------------------------
  // Purchases

  defineTool({
    name: 'sage_list_purchase_invoices',
    title: 'List purchase invoices (Sage Accounting)',
    description:
      'Purchase invoices (bills) with supplier, dates, status, totals, what is still open and days overdue, with sums per currency. "What falls due next week?" is dueFrom and dueTo. Status: UNPAID, PART_PAID, PAID, DISPUTED.',
    inputShape: { ...invoiceListShape, status: purchaseStatus.optional() },
    outputShape: invoiceListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed purchase invoices.',
    upstream: [READ('/purchase_invoices')],
    functions: [],
    handler: async (client, input) => listInvoices(client, '/purchase_invoices', input),
  }),
  defineTool({
    name: 'sage_get_purchase_invoice',
    title: 'Get purchase invoice (Sage Accounting)',
    description: 'One purchase invoice with its lines and the payments against it.',
    inputShape: { invoiceId: sageId('The purchase invoice.') },
    outputShape: documentOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the purchase invoice.',
    upstream: [READ('/purchase_invoices/{invoiceId}')],
    functions: [],
    handler: async (client, input) => getDocument(client, 'purchase_invoices', input.invoiceId),
  }),
  defineTool({
    name: 'sage_create_purchase_invoice',
    title: 'Enter purchase invoice (Sage Accounting)',
    description: `Enter a supplier’s invoice. Posted at once, or kept as a draft (draft: true) to check and release later. Refused when the supplier already has an invoice with the same reference. Each line has a text, quantity, unit price excluding VAT and a ledger account (id or nominal code such as "5000"); the tax rate defaults to the account’s own rate in Sage. Due date defaults to the supplier’s terms. Nothing is paid. ${WRITE_NOTE}`,
    inputShape: {
      contactId: sageId('The supplier.'),
      date: optionalDate('Invoice date (default today).'),
      dueDate: optionalDate('Due date (default from the supplier’s terms, else 30 days).'),
      vendorReference: plain(100).optional().describe('The supplier’s invoice number. Give it: an invoice is then never entered twice.'),
      notes: plain(2000).optional(),
      draft: z.boolean().optional().describe('Default false: posted at once. True keeps it as a draft.'),
      lines: linesInput,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Entered the purchase invoice.',
    upstream: [...LINE_READS, READ('/purchase_invoices'), WRITE('POST', '/purchase_invoices')],
    // Posted at once unless draft: true; a draft posts nothing until it is released.
    functions: ['ledger.post'],
    change: change('create', 'purchase_invoice', { contactId: 'id', date: 'date', draft: 'flag', lines: 'count' }),
    handler: async (client, input) => createPurchaseInvoice(client, input),
  }),
  defineTool({
    name: 'sage_release_purchase_invoice',
    title: 'Release draft purchase invoice (Sage Accounting)',
    description: `Post a draft purchase invoice. Refused for anything that is not a draft. Nothing is paid. ${WRITE_NOTE}`,
    inputShape: { invoiceId: sageId('The draft purchase invoice.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Released the purchase invoice.',
    upstream: [READ('/purchase_invoices/{invoiceId}'), WRITE('POST', '/purchase_invoices/{invoiceId}/release')],
    functions: ['ledger.post'],
    change: change('release', 'purchase_invoice', { invoiceId: 'id' }),
    handler: async (client, input) => releasePurchaseInvoice(client, input),
  }),
  defineTool({
    name: 'sage_delete_draft_purchase_invoice',
    title: 'Delete draft purchase invoice (Sage Accounting)',
    description: 'Delete a purchase invoice that is still a draft. The status is checked right before; anything posted is refused.',
    inputShape: { invoiceId: sageId('The draft purchase invoice.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted the draft purchase invoice.',
    upstream: [READ('/purchase_invoices/{invoiceId}'), WRITE('DELETE', '/purchase_invoices/{invoiceId}')],
    // Deleting a draft posts nothing.
    functions: [],
    change: change('delete', 'purchase_invoice', { invoiceId: 'id' }),
    handler: async (client, input) => deleteDraftPurchaseInvoice(client, input),
  }),
  defineTool({
    name: 'sage_create_purchase_credit_note',
    title: 'Enter purchase credit note (Sage Accounting)',
    description: `Enter a credit note from a supplier, optionally against one of their invoices. Posted at once. Lines as for a purchase invoice. ${WRITE_NOTE}`,
    inputShape: {
      contactId: sageId('The supplier.'),
      originalInvoiceId: sageId('The purchase invoice it credits.').optional(),
      date: optionalDate('Date (default today).'),
      vendorReference: plain(100).optional(),
      notes: plain(2000).optional(),
      lines: linesInput,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Entered the purchase credit note.',
    upstream: [...LINE_READS, WRITE('POST', '/purchase_credit_notes')],
    functions: ['ledger.post'],
    change: change('create', 'purchase_credit_note', { contactId: 'id', originalInvoiceId: 'id', date: 'date', lines: 'count' }),
    handler: async (client, input) => createPurchaseCreditNote(client, input),
  }),

  // -------------------------------------------------------------------------
  // Payments in the books

  defineTool({
    name: 'sage_record_contact_payment',
    title: 'Record payment (Sage Accounting)',
    description: `Record in the books that a customer has paid one or more invoices (customer_receipt), or that a supplier’s invoices were paid (supplier_payment), and settle the invoices with it. Invoices by id or by number (SI-104). The contact is the invoices’ own; the bank account defaults to the business’s default. Nothing is paid and no money moves. ${WRITE_NOTE}`,
    inputShape: {
      kind: z.enum(['customer_receipt', 'supplier_payment']),
      date: optionalDate('The day the money came in or went out (default today).'),
      bankAccountId: sageId('The business’s bank account in the books (list_bank_accounts).').optional(),
      paymentMethod: z.enum(['CASH', 'CHECK', 'ELECTRONIC', 'CREDIT_DEBIT', 'ONLINE_PAYMENT']).optional(),
      reference: plain(100).optional(),
      invoices: z.array(allocationInput).min(1).max(50).describe('The invoices it settles, with the amount for each.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Recorded the payment.',
    upstream: [READ('/sales_invoices'), READ('/sales_invoices/{invoiceId}'), READ('/purchase_invoices'), READ('/purchase_invoices/{invoiceId}'), READ('/bank_accounts'), WRITE('POST', '/contact_payments')],
    functions: ['payment.register', 'ledger.post'],
    change: change('record', 'contact_payment', { kind: 'kind', date: 'date', bankAccountId: 'id', invoices: 'count' }),
    handler: async (client, input) => recordContactPayment(client, input),
  }),

  // -------------------------------------------------------------------------
  // Ledger

  defineTool({
    name: 'sage_list_ledger_accounts',
    title: 'Chart of accounts (Sage Accounting)',
    description: 'The ledger accounts with nominal code, name and type, optionally those used in one area (sales, expenses, banking, journals, ...). Read only: the chart of accounts is never changed here.',
    inputShape: {
      search: search.optional().describe('Search in code and name.'),
      visibleIn: z.enum(['sales', 'expenses', 'banking', 'journals', 'other_payments', 'other_receipts', 'reporting']).optional(),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed ledger accounts.',
    upstream: [READ('/ledger_accounts')],
    functions: [],
    handler: async (client, input) => listLedgerAccounts(client, input),
  }),
  defineTool({
    name: 'sage_list_tax_rates',
    title: 'Tax rates (Sage Accounting)',
    description: 'The VAT rates of the business with id and percentage. Read only.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed tax rates.',
    upstream: [READ('/tax_rates')],
    functions: [],
    handler: async client => listTaxRates(client),
  }),
  defineTool({
    name: 'sage_create_journal',
    title: 'Post journal (Sage Accounting)',
    description: `Post a journal: two or more lines on ledger accounts (id or nominal code), each with a debit or a credit, that balance. Posted at once. ${WRITE_NOTE}`,
    inputShape: {
      date: optionalDate('Date (default today).'),
      reference: plain(25).describe('Reference shown on the journal.'),
      description: plain(200).optional(),
      lines: z.array(journalLineInput).min(2).max(100),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Posted the journal.',
    upstream: [READ('/ledger_accounts'), WRITE('POST', '/journals')],
    functions: ['ledger.post'],
    change: change('create', 'journal', { date: 'date', lines: 'count' }),
    handler: async (client, input) => createJournal(client, input),
  }),

  // -------------------------------------------------------------------------
  // Products

  defineTool({
    name: 'sage_list_products',
    title: 'Products and services (Sage Accounting)',
    description: 'Products, services and stock items by item code or description, with selling prices, cost price and quantity in stock.',
    inputShape: {
      search: search.optional().describe('Search in item code and description.'),
      kind: z.enum(['product', 'service', 'stock_item']).optional(),
      limit: limit(500, 100),
    },
    outputShape: productListOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed products.',
    upstream: [READ('/products'), READ('/services'), READ('/stock_items')],
    functions: [],
    handler: async (client, input) => listProducts(client, input),
  }),
  defineTool({
    name: 'sage_create_product',
    title: 'Create product (Sage Accounting)',
    description: `Create a product with its description, item code, selling price, cost price and its sales and purchase ledger accounts (id or nominal code). ${WRITE_NOTE}`,
    inputShape: {
      ...productFields,
      description: plain(200),
      salesLedgerAccount: ledgerAccountInput,
      purchaseLedgerAccount: ledgerAccountInput,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created the product.',
    upstream: [READ('/ledger_accounts'), READ('/product_sales_price_types'), WRITE('POST', '/products')],
    functions: [],
    change: change('create', 'product', { salesLedgerAccount: 'code', purchaseLedgerAccount: 'code' }),
    handler: async (client, input) => createProduct(client, input),
  }),
  defineTool({
    name: 'sage_update_product',
    title: 'Update product (Sage Accounting)',
    description: `Change a product’s description, item code, selling price, cost price, ledger accounts, notes or whether it is active. ${WRITE_NOTE}`,
    inputShape: { productId: sageId('The product.'), fields: z.strictObject(productFields) },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated the product.',
    upstream: [READ('/products/{productId}'), READ('/ledger_accounts'), READ('/product_sales_price_types'), WRITE('PUT', '/products/{productId}')],
    functions: [],
    change: change('update', 'product', { productId: 'id', fields: 'fields' }),
    handler: async (client, input) => updateProduct(client, input),
  }),

  // -------------------------------------------------------------------------
  // Attachments and VAT

  defineTool({
    name: 'sage_attach_file',
    title: 'Attach file (Sage Accounting)',
    description: `Attach a file (a receipt, a supplier’s invoice) to an invoice, credit note, quote, contact or journal. The content is base64, at most 10 MB. ${WRITE_NOTE}`,
    inputShape: {
      context: z.enum(Object.keys(ATTACHMENT_CONTEXTS) as [keyof typeof ATTACHMENT_CONTEXTS]),
      recordId: sageId('The invoice, credit note, quote, contact or journal.'),
      fileName: z.string().trim().min(1).max(200).regex(/^[^\\/:*?"<>|\u0000-\u001f]+$/, 'a plain file name'),
      mimeType: z.string().trim().regex(/^[a-z]+\/[a-z0-9.+-]{1,80}$/, 'a MIME type such as application/pdf'),
      contentBase64: z.string().max(14_000_000).regex(/^[A-Za-z0-9+/=\s]+$/, 'base64'),
      description: plain(200).optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Attached the file.',
    upstream: [WRITE('POST', '/attachments')],
    functions: [],
    change: change('attach', 'attachment', { context: 'kind', recordId: 'id' }),
    handler: async (client, input) => attachFile(client, input),
  }),
  defineTool({
    name: 'sage_list_vat_returns',
    title: 'VAT returns (Sage Accounting)',
    description: 'The business’s VAT returns and draft returns (UK) with period, status and the VAT to pay, newest first. A user who may read only drafts in Sage gets the drafts, and the answer says what is not shown. Submitting a return to HMRC is done in Sage, not here.',
    inputShape: {
      fromDate: optionalDate('Periods starting on or after.'),
      toDate: optionalDate('Periods starting on or before.'),
      limit: limit(100, 20),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    outputShape: vatReturnsOutputShape,
    summary: 'Listed VAT returns.',
    upstream: [READ('/tax_returns'), READ('/draft_tax_returns')],
    functions: [],
    handler: async (client, input) => listVatReturns(client, input),
  }),
];

/**
 * When the host gave the person to act as, a change is made only when the connection is that person's own Sage
 * login: Sage writes the login's initials on every change, so a change is never made under another person's name.
 * Reads go with the connection's own login.
 */
/** Every change may first read the signed-in user, to check that the connection is the person's own (actAs). */
export const SAGE_TOOLS: ToolDefinition[] = TOOL_TABLE.map(tool =>
  tool.annotations.readOnlyHint ? tool : { ...tool, upstream: [READ('/user'), ...tool.upstream] },
);

async function assertActingAsOwner(client: UpstreamClient, tool: ToolDefinition): Promise<void> {
  const actAs = currentActAs();
  if (!actAs || tool.annotations.readOnlyHint) return;
  const user = await client.get<Record<string, unknown>>('/user').catch(() => null);
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (!email) throw new ActAsRefusedError('no_user');
  if (email !== actAs.email.trim().toLowerCase()) throw new ActAsRefusedError('not_permitted');
}

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

export function findTool(name: string): ToolDefinition | undefined {
  return SAGE_TOOLS.find(tool => tool.name === name);
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(SAGE_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (SAGE_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return SAGE_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          return mcpToolResult(tool, await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input)));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          return {
            isError: true,
            content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }],
          };
        }
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
  /**
   * Gateway only: the person to act as, as the host verified them (src/act-as.ts). Never written to audit events.
   * Without it the call runs as the key's own user.
   */
  actAs?: ActAs;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Normalise a host-supplied context; malformed values are ignored. */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  return {
    requestId: contextString(value.requestId, 200) ?? newRequestId(),
    caller: contextString(value.caller, 320),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  if (!inputPolicy.allowed) {
    await writeAuditEvent(
      { requestId, tool: tool.name, caller, action: 'policy_denied', target, reason: inputPolicy.reason },
      { redactor },
    );
    throw new Error(inputPolicy.reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    await assertActingAsOwner(handlerClient, tool);
    // A change runs with its retry key: the caller's when it repeats a change whose outcome was not known, else a
    // fresh one. The key is not passed on to the handler.
    // The key is bound to this tool and this input: a key from another call is refused before anything is sent.
    const { retryKey, ...rest } = input;
    if (typeof retryKey === 'string' && !retryKeyFits(retryKey, tool.name, rest)) throw new Error(RETRY_KEY_REFUSED);
    const key = typeof retryKey === 'string' ? retryKey.toLowerCase() : newRetryKey(tool.name, rest);
    const result = tool.annotations.readOnlyHint
      ? await tool.handler(handlerClient, input as never)
      : await runWithRetryKey(key, () => tool.handler(handlerClient, rest as never));
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

const MAX_REJECTED_FIELDS = 20;
const MAX_REJECTED_FIELD_LENGTH = 64;

/** Audit a call rejected before execution (unknown tool or invalid input); field names only. */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  reason: string,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const fields =
    input && typeof input === 'object' && !Array.isArray(input)
      ? Object.keys(input)
          .sort()
          .slice(0, MAX_REJECTED_FIELDS)
          .map(key => redactInScope(key).slice(0, MAX_REJECTED_FIELD_LENGTH))
      : [];
  await writeAuditEvent({
    requestId,
    tool: redactInScope(toolName).slice(0, 100),
    caller,
    action: 'rejected',
    target: { fields },
    reason: redactInScope(reason).slice(0, 200),
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A tool with a fixed form returns its data as structuredContent too, after
 * checking it against the form; the JSON text stays first for clients that read only text. An answer that does not fit
 * is never refused: it goes on as text only, behind a note that the call succeeded, marked as an error for the protocol
 * only, because a client that has the form refuses a successful answer without structuredContent (and so does the
 * SDK's own server).
 */
export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  // A batch says first what happened to its rows (src/batch.ts). It is an error only when every row certainly failed.
  const batch = asBatchOutcome(tool, data);
  if (batch) {
    content.unshift({ type: 'text', text: batchSummary(batch) });
    if (batchChangedNothing(batch)) {
      if (tool.returnsUpstreamContent) content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
      return { isError: true, content };
    }
  }
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
