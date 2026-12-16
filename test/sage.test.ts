// Sage Accounting itself: OAuth with rotating refresh tokens, X-Business, retries, the write allowlist, financial
// years, the aggregates, and the checks the change tools make before anything is sent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SageClient, writeBodyRefusal, BUSINESS_HEADER } from '../src/sage/client.js';
import { currentFinancialYear, financialYearOf, previousFinancialYear, today, yearEndingOn } from '../src/sage/values.js';
import { BASE, BUSINESS, CLIENT_ID, CLIENT_SECRET, DRAFT_ID, OPEN_ID, TOKEN_URL, accessTokenFor, h, rotatedFor, sageFixture, testGateway, texts, withToken } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('SAGE_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const list = (items: unknown[]) => json({ $total: items.length, $page: 1, $next: null, $items: items });

type Seen = { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body?: unknown };

/** Made-up tokens for these tests. */
const KEPT = 'Kp4tLq3vN8wZ5rT2xW7m';
const OLD = 'Od9kPk7mW2xR9vB4yQ3n';
const REFRESH = 'Rf7qM2xK9vWb4TnL8yCd';

/** A gateway whose upstream answers through `route` (falling back to the shared fixture) and records every request. */
function sage(route: (request: Seen) => Response | undefined = () => undefined, options: { writes?: boolean } = {}) {
  const seen: Seen[] = [];
  const fetchImpl = async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const request: Seen = {
      method: init?.method ?? 'GET',
      path: url.pathname.replace(/^\/v3\.1/, ''),
      query: url.searchParams,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    seen.push(request);
    return route(request) ?? sageFixture(input, init);
  };
  const gw = testGateway({ apiKey: REFRESH, fetchImpl, maxAttempts: 3, policy: { enableWrites: options.writes ?? true } });
  return { gw, seen, writes: () => seen.filter(r => r.method !== 'GET') };
}

describe('OAuth and the business', () => {
  it('renews the access token with the refresh token, hands on the rotated one, and sends X-Business', async () => {
    const stored: string[] = [];
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input) === TOKEN_URL) {
        calls.push({ url: String(input), body: String(init?.body), headers: init?.headers as Record<string, string> });
        const refresh = new URLSearchParams(String(init?.body)).get('refresh_token')!;
        return json({ access_token: accessTokenFor(refresh), expires_in: 300, refresh_token: rotatedFor(refresh) });
      }
      return json({ id: h(1) });
    });
    const client = new SageClient({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: 'rt-first-Zx81Lm',
      businessId: BUSINESS,
      onRefreshToken: token => void stored.push(token),
      fetchImpl,
      credentialEnv: {},
    });
    await client.get(`/contacts/${h(1)}`);
    await client.get(`/contacts/${h(1)}`);
    // One renewal for both calls, while the token lasts.
    expect(calls).toHaveLength(1);
    const form = new URLSearchParams(calls[0]!.body);
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('rt-first-Zx81Lm');
    expect(stored).toEqual([rotatedFor('rt-first-Zx81Lm')]);
    const api = fetchImpl.mock.calls.filter(([url]) => String(url) !== TOKEN_URL);
    for (const [, init] of api) {
      const headers = (init as RequestInit).headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Bearer ${accessTokenFor('rt-first-Zx81Lm')}`);
      expect(headers[BUSINESS_HEADER]).toBe(BUSINESS);
    }
  });

  it('renews once on a 401 and sends the request again with the next refresh token', async () => {
    let first = true;
    const { gw, seen } = sage(request => {
      if (request.path === `/contacts/${h(1)}` && first) {
        first = false;
        return json([{ $dataCode: 'AccessTokenExpiredError', $message: 'expired', $source: '' }], 401);
      }
      return undefined;
    });
    const result = await gw.callTool('get_contact', { contactId: h(1) });
    expect(result.isError).toBeUndefined();
    const auth = seen.filter(r => r.path === `/contacts/${h(1)}`).map(r => r.headers.Authorization);
    expect(auth).toHaveLength(2);
    expect(auth[0]).not.toBe(auth[1]);
  });

  it('retries a read after 429 and stops after maxAttempts', async () => {
    let count = 0;
    const { gw } = sage(request => {
      if (request.path === '/contacts') {
        count += 1;
        return json([{ $dataCode: 'TooManyRequests', $message: 'slow down' }], 429, { 'retry-after': '0' });
      }
      return undefined;
    });
    const result = await gw.callTool('list_contacts', {});
    expect(result.isError).toBe(true);
    expect(count).toBe(3);
    expect(texts(result)[0]).toContain('429');
  });

  it('sends the same idempotency id when a change is retried after a 503', async () => {
    let count = 0;
    const { gw, writes } = sage(request => {
      if (request.method === 'POST' && request.path === '/contacts' && count++ === 0) return json({}, 503);
      return undefined;
    });
    const result = await gw.callTool('create_customer', { name: 'Pembury Garden Rooms Ltd' });
    expect(result.isError).toBeUndefined();
    const ids = writes().map(r => (r.body as { contact: { idempotency_id: string } }).contact.idempotency_id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(ids[0]).toBe(ids[1]);
  });

  it('gives the reason when Sage refuses the user (MultiUserAccessDenied), never Sage’s own text', async () => {
    const { gw } = sage(request =>
      request.path.startsWith('/businesses/') ? json([{ $dataCode: 'MultiUserAccessDenied', $message: 'User jane@harwick.example has no access', $source: '' }], 403) : undefined,
    );
    const result = await gw.callTool('check_connection', {});
    const data = result.structuredContent as { connected: boolean; reason: string };
    expect(data.connected).toBe(false);
    expect(data.reason).toBe('no_permission');
    expect(JSON.stringify(result)).not.toContain('jane@');
  });

  it('lists the businesses and refuses one the connection is not allowed to use', async () => {
    const other = h('0bad');
    const { gw } = sage(request => (request.path === '/businesses' ? list([{ id: BUSINESS, displayed_as: 'Test Business Ltd' }, { id: other, displayed_as: 'Other Ltd' }]) : undefined));
    const listed = await gw.callTool('list_businesses', {});
    expect(listed.isError).toBeUndefined();
    const refused = await gw.callTool('select_business', { businessId: other });
    expect(refused.isError).toBe(true);
  });
});

describe('the write allowlist', () => {
  it('refuses bank details in any change body, at any depth', () => {
    expect(writeBodyRefusal({ contact: { name: 'x', bank_account_details: { account_number: '1' } } })).toBeDefined();
    expect(writeBodyRefusal({ contact: { main_address: { iban: 'GB00' } } })).toBeDefined();
    expect(writeBodyRefusal({ contact: { name: 'x' } })).toBeUndefined();
  });

  it('never sends a request outside the allowlist: ledger accounts, settings, bank accounts, a void', async () => {
    const client = new SageClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH, businessId: BUSINESS, fetchImpl: vi.fn(), credentialEnv: {} });
    await expect(client.post('/ledger_accounts', { ledger_account: {} })).rejects.toThrow();
    await expect(client.put('/financial_settings', { financial_settings: {} })).rejects.toThrow();
    await expect(client.post('/bank_accounts', { bank_account: {} })).rejects.toThrow();
    await expect(client.delete(`/contacts/${h(1)}`)).rejects.toThrow();
    await expect(client.delete(`/purchase_credit_notes/${h(1)}`)).rejects.toThrow();
    await expect(client.get('/contacts/../businesses')).rejects.toThrow();
    // A DELETE with a void_reason would void an issued invoice: delete() takes no query at all.
    expect(client.delete.length).toBe(1);
  });
});

describe('deleting drafts', () => {
  it('deletes a draft after checking its status right before', async () => {
    const { gw, seen } = sage();
    const result = await gw.callTool('delete_draft_sales_invoice', { invoiceId: DRAFT_ID });
    expect(result.isError).toBeUndefined();
    const order = seen.filter(r => r.path === `/sales_invoices/${DRAFT_ID}`).map(r => r.method);
    expect(order).toEqual(['GET', 'DELETE']);
  });

  it('refuses an issued invoice, quote, credit note or purchase invoice and sends no DELETE', async () => {
    const { gw, writes } = sage();
    for (const [tool, input] of [
      ['delete_draft_sales_invoice', { invoiceId: OPEN_ID }],
      ['delete_draft_sales_credit_note', { creditNoteId: OPEN_ID }],
      ['delete_draft_sales_quote', { quoteId: OPEN_ID }],
      ['delete_draft_purchase_invoice', { invoiceId: OPEN_ID }],
    ] as const) {
      const result = await gw.callTool(tool, input);
      expect(result.isError, tool).toBe(true);
    }
    expect(writes()).toEqual([]);
  });
});

describe('financial years', () => {
  const year = (start: string, end: string, fromAccountsStart = false) => ({ start, end, fromAccountsStart });
  const at = (day: string) => Date.parse(`${day}T12:00:00Z`);

  it('runs twelve months back from the year end, not the calendar year', () => {
    expect(yearEndingOn('2027-03-31', null)).toEqual(year('2026-04-01', '2027-03-31'));
    expect(currentFinancialYear({ yearEnd: '2026-12-31', accountsStart: null }, at('2026-06-01'))).toEqual(year('2026-01-01', '2026-12-31'));
    expect(previousFinancialYear({ yearEnd: '2027-03-31', accountsStart: null }, at('2026-06-01'))).toEqual(year('2025-04-01', '2026-03-31'));
  });

  it('takes the year that holds today, also when Sage’s year end is already past', () => {
    expect(currentFinancialYear({ yearEnd: '2026-03-31', accountsStart: null }, at('2026-06-01'))).toEqual(year('2026-04-01', '2027-03-31'));
  });

  it('keeps a year end on the last day of February on the last day', () => {
    expect(yearEndingOn('2028-02-29', null)).toEqual(year('2027-03-01', '2028-02-29'));
    expect(financialYearOf('2028-06-01', { yearEnd: '2027-02-28', accountsStart: null })).toEqual(year('2028-03-01', '2029-02-28'));
    expect(financialYearOf('2027-06-01', { yearEnd: '2027-02-28', accountsStart: null })).toEqual(year('2027-03-01', '2028-02-29'));
  });

  it('lets a first year run up to 18 months, says so, and starts a short first year at the accounts start', () => {
    expect(yearEndingOn('2027-03-31', '2025-10-01')).toEqual(year('2025-10-01', '2027-03-31', true));
    expect(yearEndingOn('2027-03-31', '2026-09-01')).toEqual(year('2026-09-01', '2027-03-31', true));
    expect(yearEndingOn('2027-03-31', '2026-04-01')).toEqual(year('2026-04-01', '2027-03-31'));
    // More than 18 months before the end: an ordinary year, the one before holds the start.
    expect(yearEndingOn('2027-03-31', '2025-09-30')).toEqual(year('2026-04-01', '2027-03-31'));
  });

  it('has no previous year when the accounts start in the current one', () => {
    expect(previousFinancialYear({ yearEnd: '2027-03-31', accountsStart: '2025-10-01' }, at('2026-06-01'))).toBeNull();
    expect(previousFinancialYear({ yearEnd: '2027-03-31', accountsStart: '2025-09-01' }, at('2026-06-01'))).toEqual(year('2025-09-01', '2026-03-31', true));
  });

  it('finds the year of a day, before and after the current one', () => {
    const settings = { yearEnd: '2027-03-31', accountsStart: '2020-04-01' };
    expect(financialYearOf('2025-06-15', settings)).toEqual(year('2025-04-01', '2026-03-31'));
    expect(financialYearOf('2027-05-01', settings)).toEqual(year('2027-04-01', '2028-03-31'));
    expect(financialYearOf('2019-01-01', settings)).toBeUndefined();
  });

  it('counts today on London time', () => {
    // 23:30 UTC on 30 June is 00:30 on 1 July in London (summer time).
    expect(today(Date.parse('2026-06-30T23:30:00Z'))).toBe('2026-07-01');
    expect(today(Date.parse('2026-12-31T23:30:00Z'))).toBe('2026-12-31');
  });

  it('uses the financial year for the trial balance when only toDate is given', async () => {
    const { gw, seen } = sage(request =>
      request.path === '/financial_settings' ? json({ year_end_date: '2027-03-31', accounts_start_date: null, base_currency: { id: 'GBP' } }) : undefined,
    );
    const result = await gw.callTool('get_trial_balance', { toDate: '2026-12-31' });
    expect(result.isError, texts(result)[0]).toBeUndefined();
    const query = seen.find(r => r.path === '/trial_balance')!.query;
    expect(query.get('from_date')).toBe('2026-04-01');
    expect(query.get('to_date')).toBe('2026-12-31');
  });
});

describe('aggregates', () => {
  const contactA = { id: h('ca'), displayed_as: 'Harwick Joinery Ltd' };
  const contactB = { id: h('cb'), displayed_as: 'Quillfield Timber Merchants' };
  const invoice = (n: number, contact: unknown, due: string, outstanding: string) => ({
    id: h(n),
    displayed_as: `SI-${n}`,
    invoice_number: `SI-${n}`,
    contact,
    date: '2026-09-01',
    due_date: due,
    status: { id: 'UNPAID' },
    currency: { id: 'GBP' },
    total_amount: outstanding,
    outstanding_amount: outstanding,
    base_currency_outstanding_amount: outstanding,
  });
  // Sage is asked once per open status; these invoices are all UNPAID.
  const route = (request: Seen) => {
    if (request.query.get('status_id') === 'PART_PAID') return list([]);
    if (request.path === '/sales_invoices') {
      return list([invoice(1, contactA, '2026-11-20', '1451.00'), invoice(2, contactA, '2026-10-10', '1840.00'), invoice(3, contactB, '2027-01-10', '640.00')]);
    }
    if (request.path === '/sales_credit_notes') return list([{ ...invoice(4, contactA, '2026-12-01', '50.00'), displayed_as: 'SCN-1' }]);
    return undefined;
  };

  it('ages the receivables in buckets from the due date, and nets open credit notes', async () => {
    const { gw } = sage(route);
    const result = await gw.callTool('receivables_aging', { asOf: '2026-12-16' });
    expect(result.isError, texts(result)[0]).toBeUndefined();
    const data = result.structuredContent as {
      totals: { outstanding: string; overdue: string; buckets: Record<string, string> };
      contacts: Array<{ contact: { id: string }; outstanding: string; maxDaysOverdue: number }>;
      invoices: unknown[];
      complete: boolean;
    };
    expect(data.totals.outstanding).toBe('3881.00');
    expect(data.totals.overdue).toBe('3291.00');
    expect(data.totals.buckets).toEqual({ notDue: '590.00', days1to30: '1451.00', days31to60: '0.00', days61to90: '1840.00', over90: '0.00' });
    expect(data.contacts[0]).toMatchObject({ contact: { id: h('ca') }, outstanding: '3241.00', maxDaysOverdue: 67 });
    expect(data.invoices).toHaveLength(2);
    expect(data.complete).toBe(true);
  });

  it('keeps only the customers overdue beyond minDaysOverdue', async () => {
    const { gw } = sage(route);
    const result = await gw.callTool('customer_balances', { asOf: '2026-12-16', minDaysOverdue: 60 });
    const data = result.structuredContent as { contacts: Array<{ contact: { id: string }; overdueBeyond: string }> };
    expect(data.contacts.map(c => c.contact.id)).toEqual([h('ca')]);
    expect(data.contacts[0]!.overdueBeyond).toBe('1840.00');
  });
});

describe('checks before a change is sent', () => {
  it('refuses a payment above what is still open, for a closed invoice, or across contacts', async () => {
    const { gw, writes } = sage(request => {
      if (request.path === `/sales_invoices/${h('c1')}`) return json({ id: h('c1'), status: { id: 'PAID' }, contact: { id: h(1) }, outstanding_amount: '0.0' });
      if (request.path === `/sales_invoices/${h('o2')}`) return json({ id: h('o2'), status: { id: 'UNPAID' }, contact: { id: h(2) }, outstanding_amount: '10.0', currency: { id: 'GBP' } });
      return undefined;
    });
    const tooMuch = await gw.callTool('record_contact_payment', { kind: 'customer_receipt', invoices: [{ invoiceId: OPEN_ID, amount: 1000.01 }] });
    expect(texts(tooMuch)[0]).toContain('still open');
    const closed = await gw.callTool('record_contact_payment', { kind: 'customer_receipt', invoices: [{ invoiceId: h('c1'), amount: 1 }] });
    expect(texts(closed)[0]).toContain('not open');
    const mixed = await gw.callTool('record_contact_payment', {
      kind: 'customer_receipt',
      invoices: [
        { invoiceId: OPEN_ID, amount: 1 },
        { invoiceId: h('o2'), amount: 1 },
      ],
    });
    expect(texts(mixed)[0]).toContain('same contact');
    expect(writes()).toEqual([]);
  });

  it('records a receipt against the invoice’s own contact and the default bank account, and answers with Sage’s record', async () => {
    const { gw, writes } = sage(request =>
      request.method === 'POST' && request.path === '/contact_payments'
        ? json({ id: h('pay1'), total_amount: '150.0', currency: { id: 'GBP' }, allocated_artefacts: [{ artefact: { id: h('other') }, amount: '150.0' }] }, 201)
        : undefined,
    );
    const result = await gw.callTool('record_contact_payment', { kind: 'customer_receipt', date: '2026-12-16', invoices: [{ invoiceId: OPEN_ID, amount: 200 }] });
    expect(result.isError, texts(result)[0]).toBeUndefined();
    const body = writes()[0]!.body as { contact_payment: Record<string, unknown> };
    expect(writes()[0]!.path).toBe('/contact_payments');
    expect(body.contact_payment).toMatchObject({
      transaction_type_id: 'CUSTOMER_RECEIPT',
      contact_id: h(1),
      bank_account_id: h(60),
      total_amount: 200,
      allocated_artefacts: [{ artefact_id: OPEN_ID, amount: 200 }],
    });
    // What Sage answered, not what was asked: after a repeat with a retry key that is the payment made first.
    expect(result.structuredContent ?? JSON.parse(texts(result)[0]!.split('\n\n')[1]!)).toMatchObject({ total: '150.00', allocations: [{ invoiceId: h('other'), amount: '150.00' }] });
  });

  it('refuses a journal that does not balance, or a line with both sides', async () => {
    const { gw, writes } = sage();
    const unbalanced = await gw.callTool('create_journal', { reference: 'ADJ-1', lines: [{ ledgerAccount: '8030', debit: 250 }, { ledgerAccount: '0031', credit: 249.99 }] });
    expect(texts(unbalanced)[0]).toContain('does not balance');
    const both = await gw.callTool('create_journal', { reference: 'ADJ-2', lines: [{ ledgerAccount: '8030', debit: 1, credit: 1 }, { ledgerAccount: '0031', credit: 0 }] });
    expect(both.isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('sends no tax on the lines when the business is not VAT registered', async () => {
    const { gw, writes } = sage(request =>
      request.path === '/financial_settings' ? json({ year_end_date: '2026-12-31', base_currency: { id: 'GBP' }, tax_scheme: { id: 'NOT_REGISTERED' } }) : undefined,
    );
    const result = await gw.callTool('create_sales_invoice', { contactId: h(1), lines: [{ description: 'Work', unitPrice: 100, quantity: 2, ledgerAccount: '4000' }] });
    expect(result.isError, texts(result)[0]).toBeUndefined();
    const invoice = (writes()[0]!.body as { sales_invoice: { invoice_lines: Array<Record<string, unknown>>; status_id?: string } }).sales_invoice;
    expect(invoice.invoice_lines[0]).not.toHaveProperty('tax_rate_id');
    expect(invoice.invoice_lines[0]).toMatchObject({ net_amount: 200, tax_amount: 0, total_amount: 200 });
  });

  it('adds the standard rate and the tax in pence when the business is VAT registered', async () => {
    const { gw, writes } = sage();
    const result = await gw.callTool('create_sales_invoice', { contactId: h(1), lines: [{ description: 'Work', unitPrice: 33.33, quantity: 3, ledgerAccount: '4000' }] });
    expect(result.isError, texts(result)[0]).toBeUndefined();
    const line = (writes()[0]!.body as { sales_invoice: { invoice_lines: Array<Record<string, unknown>> } }).sales_invoice.invoice_lines[0]!;
    expect(line).toMatchObject({ tax_rate_id: 'GB_STANDARD', net_amount: 99.99, tax_amount: 20, total_amount: 119.99 });
  });

  it('refuses a customer document for a supplier contact', async () => {
    const { gw, writes } = sage();
    const result = await gw.callTool('create_sales_invoice', { contactId: h(3), lines: [{ description: 'Work', unitPrice: 1, ledgerAccount: '4000' }] });
    expect(result.isError).toBe(true);
    expect(writes()).toEqual([]);
  });
});

describe('the catalog', () => {
  it('marks no tool as moving money, and none asks for confirmation', async () => {
    const { sageToolCatalog } = await import('../src/gateway.js');
    for (const entry of sageToolCatalog) {
      expect(entry.requiresConfirmation, entry.name).toBe(false);
      if (entry.change) expect(entry.change.movesMoney, entry.name).toBe(false);
    }
    const names = sageToolCatalog.map(e => e.name);
    for (const absent of ['void_sales_invoice', 'create_ledger_account', 'update_financial_settings', 'create_bank_account', 'delete_contact']) {
      expect(names).not.toContain(absent);
    }
  });
});

describe('review fixes', () => {
  it('fails the call and sends nothing when the host cannot keep the new refresh token', async () => {
    const api: string[] = [];
    const gw = testGateway({
      apiKey: REFRESH,
      fetchImpl: async (input: unknown) => {
        api.push(String(input));
        return json({ id: h(1) });
      },
      onRefreshToken: async () => {
        throw new Error('store is down');
      },
    });
    const result = await gw.callTool('get_contact', { contactId: h(1) });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('could not be kept');
    expect(api).toEqual([]);
  });

  it('takes an access token from the host and hands each new one back', async () => {
    const tokens: Array<{ token: string; expiresAt: number }> = [];
    const seen: string[] = [];
    const fetchImpl = async (input: unknown, init?: RequestInit) => {
      if (String(input) === TOKEN_URL) throw new Error('no renewal expected');
      seen.push((init?.headers as Record<string, string>).Authorization!);
      return json({ id: h(1) });
    };
    const kept = new SageClient({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: REFRESH,
      businessId: BUSINESS,
      accessToken: KEPT,
      accessTokenExpiresAt: Date.now() + 240_000,
      fetchImpl: fetchImpl as typeof fetch,
      credentialEnv: {},
    });
    await kept.get(`/contacts/${h(1)}`);
    expect(seen).toEqual([`Bearer ${KEPT}`]);

    const renewing = new SageClient({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: REFRESH,
      businessId: BUSINESS,
      accessToken: OLD,
      accessTokenExpiresAt: Date.now() - 1,
      onAccessToken: (token, expiresAt) => void tokens.push({ token, expiresAt }),
      fetchImpl: withToken(async () => json({ id: h(1) })),
      credentialEnv: {},
    });
    await renewing.get(`/contacts/${h(1)}`);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.token).toBe(accessTokenFor(REFRESH));
    expect(tokens[0]!.expiresAt).toBeGreaterThan(Date.now());
  });

  it('sends a create again after a timeout with the same idempotency id, and says it may have been done when it gives up', async () => {
    const timeout = () => Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
    const { gw, writes } = sage(request => {
      if (request.method === 'POST' && request.path === '/journals') throw timeout();
      return undefined;
    });
    const lines = [{ ledgerAccount: '8030', debit: 250 }, { ledgerAccount: '0031', credit: 250 }] as never;
    const first = await gw.callTool('create_journal', { reference: 'ADJ-1', lines });
    expect(first.isError).toBe(true);
    const text = texts(first)[0]!;
    expect(text).toContain('may have been carried out');
    const ids = writes().map(r => (r.body as { journal: { idempotency_id: string } }).journal.idempotency_id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    const retryKey = /retryKey "([0-9a-f]{32})"/.exec(text)?.[1];
    expect(retryKey).toBeDefined();

    // The same call repeated with the retry key sends the same id: Sage carries it out at most once.
    const again = sage();
    const repeated = await again.gw.callTool('create_journal', { reference: 'ADJ-1', lines, retryKey: retryKey! });
    expect(repeated.isError, texts(repeated)[0]).toBeUndefined();
    expect((again.writes()[0]!.body as { journal: { idempotency_id: string } }).journal.idempotency_id).toBe(ids[0]);
    // The key belongs to that call: with other values, with another tool, or made up, it is refused before anything is sent.
    const other = sage();
    const changedLines = [{ ledgerAccount: '8030', debit: 999 }, { ledgerAccount: '0031', credit: 999 }] as never;
    for (const [tool, input] of [
      ['create_journal', { reference: 'ADJ-1', lines: changedLines, retryKey: retryKey! }],
      ['create_journal', { reference: 'ADJ-9', lines, retryKey: retryKey! }],
      ['create_customer', { name: 'Brackenfield Signs Ltd', retryKey: retryKey! }],
      ['create_journal', { reference: 'ADJ-1', lines, retryKey: 'ab'.repeat(16) }],
    ] as const) {
      const refused = await other.gw.callTool(tool, input as never);
      expect(refused.isError, tool).toBe(true);
      expect(texts(refused)[0]).toContain('given for another change');
    }
    expect(other.writes()).toEqual([]);
    // The same values written in another order are the same call.
    const reordered = sage();
    const sameCall = await reordered.gw.callTool('create_journal', { lines: [{ debit: 250, ledgerAccount: '8030' }, { credit: 250, ledgerAccount: '0031' }] as never, retryKey: retryKey!, reference: 'ADJ-1' });
    expect(sameCall.isError, texts(sameCall)[0]).toBeUndefined();
    // A new call without the key gets a new id.
    const fresh = sage();
    await fresh.gw.callTool('create_journal', { reference: 'ADJ-2', lines });
    expect((fresh.writes()[0]!.body as { journal: { idempotency_id: string } }).journal.idempotency_id).not.toBe(ids[0]);
  });

  it('says a change without an idempotency id may have been done after a 503, without a retry key', async () => {
    const { gw, writes } = sage(request => (request.method === 'PUT' ? json({}, 503) : undefined));
    const result = await gw.callTool('update_sales_invoice', { invoiceId: OPEN_ID, dueDate: '2027-01-31' });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('may have been carried out');
    expect(texts(result)[0]).not.toContain('retryKey');
    expect(result.failure?.httpStatus).toBe(503);
    expect(writes()).toHaveLength(1);
  });

  it('turns a quote into a draft invoice by default, with its notes, and only from pending or accepted', async () => {
    const quote = (status: string) => ({
      id: h('q1'),
      status: { id: status },
      contact: { id: h(1) },
      notes: 'Fitted in January',
      currency: { id: 'GBP' },
      quote_lines: [{ description: 'Work', quantity: 1, unit_price: 100, ledger_account: { id: h(40) }, net_amount: 100, tax_amount: 0, total_amount: 100 }],
    });
    for (const status of ['DRAFT', 'INVOICED', 'DECLINED', 'EXPIRED']) {
      const { gw, writes } = sage(request => (request.path === `/sales_quotes/${h('q1')}` ? json(quote(status)) : undefined));
      expect((await gw.callTool('convert_quote_to_invoice', { quoteId: h('q1') })).isError, status).toBe(true);
      expect(writes()).toEqual([]);
    }
    const { gw, writes } = sage(request => (request.path === `/sales_quotes/${h('q1')}` ? json(quote('ACCEPTED')) : undefined));
    const result = await gw.callTool('convert_quote_to_invoice', { quoteId: h('q1') });
    expect(result.isError, texts(result)[0]).toBeUndefined();
    expect(writes()[0]!.query.toString()).toBe('');
    expect((writes()[0]!.body as { sales_invoice: Record<string, unknown> }).sales_invoice).toMatchObject({
      status_id: 'DRAFT',
      original_quote_estimate_id: h('q1'),
      notes: 'Fitted in January',
      currency_id: 'GBP',
    });
  });

  it('does not enter a supplier’s invoice twice', async () => {
    const { gw, writes } = sage(request =>
      request.path === '/purchase_invoices' && request.method === 'GET' ? list([{ id: h('p9'), vendor_reference: 'inv-4471', status: { id: 'UNPAID' } }]) : undefined,
    );
    const result = await gw.callTool('create_purchase_invoice', {
      contactId: h(3),
      vendorReference: 'INV-4471',
      lines: [{ description: 'Oak boards', unitPrice: 620, ledgerAccount: '5000' }],
    });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('already has a purchase invoice');
    expect(writes()).toEqual([]);
  });

  it('takes the tax rate Sage fixes for the ledger account, before the standard rate', async () => {
    const { gw, writes } = sage(request => {
      if (request.path.startsWith('/ledger_accounts/')) return json({ id: h(47100), tax_rate: { id: 'GB_EXEMPT' }, fixed_tax_rate: true });
      if (request.path === '/tax_rates/GB_EXEMPT') return json({ id: 'GB_EXEMPT', percentage: '0.0' });
      return undefined;
    });
    const result = await gw.callTool('create_purchase_invoice', { contactId: h(3), lines: [{ description: 'Rent, December', unitPrice: 1200, ledgerAccount: '7100' }] });
    expect(result.isError, texts(result)[0]).toBeUndefined();
    const line = (writes()[0]!.body as { purchase_invoice: { invoice_lines: Array<Record<string, unknown>> } }).purchase_invoice.invoice_lines[0]!;
    expect(line).toMatchObject({ tax_rate_id: 'GB_EXEMPT', tax_amount: 0 });
  });

  it('guesses no rate when it cannot read whether the business is VAT registered', async () => {
    const { gw, writes } = sage(request => {
      if (request.path === '/financial_settings') return json([{ $dataCode: 'AuthorizationFailure' }], 403);
      if (request.path.startsWith('/ledger_accounts/')) return json({ id: h(44000) });
      return undefined;
    });
    const refused = await gw.callTool('create_sales_invoice', { contactId: h(1), lines: [{ description: 'Work', unitPrice: 10, ledgerAccount: '4000' }] });
    expect(texts(refused)[0]).toContain('no tax rate');
    expect(writes()).toEqual([]);
    const given = await gw.callTool('create_sales_invoice', { contactId: h(1), lines: [{ description: 'Work', unitPrice: 10, ledgerAccount: '4000', taxRate: 'GB_STANDARD' }] });
    expect(given.isError, texts(given)[0]).toBeUndefined();
  });

  it('works for a user who may not read the settings', async () => {
    const { gw } = sage(request => {
      if (request.path === '/financial_settings') return json([{ $dataCode: 'AuthorizationFailure' }], 403);
      if (request.path === '/sales_invoices') return list([]);
      return undefined;
    });
    const connection = (await gw.callTool('check_connection', {})).structuredContent as { connected: boolean; settingsReadable: boolean };
    expect(connection).toMatchObject({ connected: true, settingsReadable: false });
    const balances = await gw.callTool('customer_balances', {});
    expect(balances.isError, texts(balances)[0]).toBeUndefined();
    expect((balances.structuredContent as { currency: string | null }).currency).toBeNull();
    const trial = await gw.callTool('get_trial_balance', {});
    expect(texts(trial)[0]).toContain('Give fromDate and toDate');
    expect((await gw.callTool('get_trial_balance', { fromDate: '2026-01-01', toDate: '2026-03-31' })).isError).toBeUndefined();
  });

  it('counts disputed purchase invoices as owed', async () => {
    const { gw, seen } = sage(request => {
      if (request.path === '/purchase_invoices' && request.query.get('status_id') === 'DISPUTED') {
        return list([{ id: h('d9'), contact: { id: h(3), displayed_as: 'Quillfield Timber Merchants' }, due_date: '2026-12-01', status: { id: 'DISPUTED' }, outstanding_amount: '75.00', base_currency_outstanding_amount: '75.00' }]);
      }
      if (request.path.startsWith('/purchase_')) return list([]);
      return undefined;
    });
    const result = await gw.callTool('supplier_balances', { asOf: '2026-12-16' });
    expect((result.structuredContent as { totals: { outstanding: string } }).totals.outstanding).toBe('75.00');
    expect(seen.some(r => r.path === '/purchase_invoices' && r.query.get('status_id') === 'DISPUTED')).toBe(true);
  });

  it('changes only customers with the customer tool, and suppliers with the supplier tool', async () => {
    const { gw, writes } = sage();
    expect((await gw.callTool('update_customer', { contactId: h(3), fields: { creditDays: 14 } })).isError).toBe(true);
    expect((await gw.callTool('update_supplier', { contactId: h(1), fields: { creditDays: 14 } })).isError).toBe(true);
    expect(writes()).toEqual([]);
    const created = await gw.callTool('create_supplier', { name: 'Quillfield Timber Merchants' });
    expect(created.isError, texts(created)[0]).toBeUndefined();
    expect((writes()[0]!.body as { contact: { contact_type_ids: string[] } }).contact.contact_type_ids).toEqual(['VENDOR']);
  });

  it('gives VAT drafts to a user who may not read the returns, and says what is not shown', async () => {
    const { gw } = sage(request => {
      if (request.path === '/tax_returns') return json([{ $dataCode: 'AuthorizationFailure' }], 403);
      if (request.path === '/draft_tax_returns') return list([{ id: h('t1'), period_start_date: '2026-07-01', period_end_date: '2026-09-30', total_amount: 1840.5, status: { id: 'DRAFT' } }]);
      return undefined;
    });
    const result = await gw.callTool('list_vat_returns', {});
    expect(result.isError, texts(result)[0]).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      count: 1,
      notShown: ['returns'],
      returns: [{ kind: 'draft', periodStart: '2026-07-01', periodEnd: '2026-09-30', total: '1840.50' }],
    });
  });
});
