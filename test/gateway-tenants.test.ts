import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, BUSINESS_HEADER, SageClient } from '../src/sage/client.js';
import { createSageGateway, sageGatewayTools, sageToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { SAGE_TOOLS } from '../src/tools/sage.js';
import { BASE, BUSINESS, CLIENT_ID, CLIENT_SECRET, accessTokenFor, auditLines, connect, sageFixture, stubFetch, texts, iid, testGateway, testClient, withToken, h, DRAFT_ID, OPEN_ID } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sage-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('SAGE_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (_label: string) => 'Zr8kQ3wN5vXp2LmT7hBcJ4';
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq';
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77';

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  const given = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: KEY_A, businessId: BUSINESS };

  it('requires the client id, client secret, refresh token and business, and ignores the environment', () => {
    process.env.SAGE_CLIENT_ID = CLIENT_ID;
    process.env.SAGE_CLIENT_SECRET = CLIENT_SECRET;
    process.env.SAGE_REFRESH_TOKEN = ENV_KEY;
    process.env.SAGE_BUSINESS_ID = BUSINESS;
    for (const name of ['clientId', 'clientSecret', 'refreshToken', 'businessId'] as const) {
      const { [name]: _left, ...rest } = given;
      expect(() => createSageGateway(rest as never), name).toThrow(new RegExp(`requires options\\.${name}`));
    }
    expect(() => createSageGateway({ ...given, refreshToken: '  ' })).toThrow(/requires options\.refreshToken/);
    expect(() => createSageGateway({ ...given, businessId: 'not-a-business' })).toThrow(/requires options\.businessId/);
    expect(() => createSageGateway(undefined as never)).toThrow(/requires options\./);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, SAGE_CLIENT_SECRET: CLIENT_SECRET, SAGE_REFRESH_TOKEN: ENV_KEY, SAGE_BUSINESS_ID: BUSINESS };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const fetchImpl = stubFetch({ [`GET ${BASE}/contacts/${iid('i1')}`]: { body: { id: 'i1' } } });
    const gw = testGateway({ apiKey: KEY_A, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('get_contact', { contactId: iid('i1') });
    expect(result.isError).toBeUndefined();
    const headers = headersOf(fetchImpl.mock.calls[0]?.[1]);
    expect(headers[API_KEY_HEADER]).toBe(`Bearer ${accessTokenFor(KEY_A)}`);
    expect(headers[BUSINESS_HEADER]).toBe(BUSINESS);

    for (const name of ['SAGE_CLIENT_ID', 'SAGE_CLIENT_SECRET', 'SAGE_REFRESH_TOKEN', 'SAGE_BUSINESS_ID']) expect(reads.has(name), name).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.SAGE_CLIENT_ID = CLIENT_ID;
    process.env.SAGE_CLIENT_SECRET = CLIENT_SECRET;
    process.env.SAGE_REFRESH_TOKEN = ENV_KEY;
    process.env.SAGE_BUSINESS_ID = BUSINESS;
    const inner = vi.fn(async (_input: unknown, _init?: RequestInit) => Response.json({}));
    await new SageClient({ fetchImpl: withToken(inner) }).get(`/contacts/${iid('1')}`);
    const headers = headersOf(inner.mock.calls[0]?.[1]);
    expect(headers[API_KEY_HEADER]).toBe(`Bearer ${accessTokenFor(ENV_KEY)}`);
    expect(headers[BUSINESS_HEADER]).toBe(BUSINESS);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = testGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = testGateway({ apiKey: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_contact', { contactId: iid('i1') })).join(' ');
    const resultB = texts(await b.callTool('get_contact', { contactId: iid('i1') })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = testClient({ apiKey: KEY_A });
    const b = testClient({ apiKey: KEY_B });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      testGateway({ apiKey: `short-lived-key-${index}`, baseUrl: BASE });
    }
    const fresh = testClient({ apiKey: KEY_A });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
  });

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.SAGE_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = testGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = testGateway({ apiKey: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_contact', { contactId: iid('i1') }, { requestId: 'a' });
    await b.callTool('get_contact', { contactId: iid('i1') }, { requestId: 'b' });

    const errors = auditLines(process.env.SAGE_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = SAGE_TOOLS.find(t => t.name === 'sage_get_contact')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-refresh-token-0001');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'sage_get_contact', arguments: { contactId: iid('i1') } });
      expect(texts(result).join(' ')).not.toContain('test-refresh-token-0001');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createSageGateway> | undefined = testGateway({
      apiKey: fakeKey('collectable'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests. */
const LINES = [{ description: 'Work', unitPrice: 100, productId: h('p1') }];
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  check_connection: {},
  list_businesses: {},
  select_business: { businessId: BUSINESS },
  get_business: {},
  receivables_aging: { minDaysOverdue: 30 },
  customer_balances: {},
  supplier_balances: {},
  get_trial_balance: { toDate: '2026-03-31' },
  list_ledger_entries: { ledgerAccount: '4000', minAmount: '5000.00' },
  list_bank_accounts: {},
  list_unreconciled: {},
  list_contacts: { search: 'Harwick', type: 'customer' },
  get_contact: { contactId: iid('i1') },
  create_customer: { name: 'Pembury Garden Rooms Ltd', creditDays: 30 },
  create_supplier: { name: 'Quillfield Timber Merchants' },
  update_customer: { contactId: h(1), fields: { email: 'accounts@pembury.example', creditDays: 14 } },
  update_supplier: { contactId: h(3), fields: { creditDays: 45 } },
  list_sales_quotes: { contactId: h(1), status: 'PENDING' },
  get_sales_quote: { quoteId: h(2) },
  create_sales_quote: { contactId: h(1), lines: LINES },
  update_sales_quote: { quoteId: h(2), status: 'DECLINED' },
  delete_draft_sales_quote: { quoteId: DRAFT_ID },
  list_sales_invoices: { contactId: h(1), openOnly: true },
  get_sales_invoice: { invoiceId: OPEN_ID },
  create_sales_invoice: { contactId: h(1), lines: LINES },
  convert_quote_to_invoice: { quoteId: h(2) },
  update_sales_invoice: { invoiceId: OPEN_ID, dueDate: '2026-12-31' },
  release_sales_invoice: { invoiceId: DRAFT_ID },
  delete_draft_sales_invoice: { invoiceId: DRAFT_ID },
  list_sales_credit_notes: {},
  create_sales_credit_note: { contactId: h(1), lines: LINES },
  release_sales_credit_note: { creditNoteId: DRAFT_ID },
  delete_draft_sales_credit_note: { creditNoteId: DRAFT_ID },
  list_purchase_invoices: { dueFrom: '2026-12-21', dueTo: '2026-12-27' },
  get_purchase_invoice: { invoiceId: OPEN_ID },
  create_purchase_invoice: { contactId: h(3), lines: [{ description: 'Oak boards', unitPrice: 620, ledgerAccount: '5000' }] },
  release_purchase_invoice: { invoiceId: DRAFT_ID },
  delete_draft_purchase_invoice: { invoiceId: DRAFT_ID },
  create_purchase_credit_note: { contactId: h(3), lines: [{ description: 'Returned boards', unitPrice: 40, ledgerAccount: '5000' }] },
  record_contact_payment: { kind: 'customer_receipt', invoices: [{ invoiceId: OPEN_ID, amount: 200 }] },
  list_ledger_accounts: { visibleIn: 'sales' },
  list_tax_rates: {},
  create_journal: { reference: 'DEP-DEC', lines: [{ ledgerAccount: '8030', debit: 250 }, { ledgerAccount: '0031', credit: 250 }] },
  list_products: { search: 'WIDGET-10' },
  create_product: { description: 'Oak shelf bracket', salesPrice: 12.5, salesLedgerAccount: '4000', purchaseLedgerAccount: '5000' },
  update_product: { productId: h('p1'), fields: { salesPrice: 13 } },
  attach_file: { context: 'purchase_invoice', recordId: OPEN_ID, fileName: 'receipt.pdf', mimeType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4').toString('base64') },
  list_vat_returns: {},
};

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(sageToolCatalog.map(entry => entry.name)).toEqual(sageGatewayTools.map(tool => tool.name));
    for (const entry of sageToolCatalog) {
      const { upstream, broad, change, requiresConfirmation, ...definition } = entry;
      expect(requiresConfirmation).toBe(false);
      if (entry.riskLevel === 'read') expect(change).toBeUndefined();
      else expect(change?.movesMoney).toBe(false);
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(sageGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        expect(operation.access === 'read' ? operation.method === 'GET' : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      sageToolCatalog.map(entry => `sage_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = sageToolCatalog.find(e => `sage_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(sageToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(sageToolCatalog);
    expect(() => {
      (sageToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.SAGE_ENABLE_WRITES = 'true';
    for (const entry of sageToolCatalog) {
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      const fetchImpl = vi.fn(sageFixture);
      const gw = testGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await gw.callTool(entry.name, input!);
      expect(result.isError, texts(result).join(' ')).toBeUndefined();

      // A `{name}` in a declared path stands for one path segment: an id from the input, or one the tool read.
      const declared = entry.upstream.map(op => ({ method: op.method, path: new RegExp(`^${op.path.replace(/\{\w+\}/g, '[^/]+')}$`) }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit | undefined]>).map(([url, init]) => ({
        method: init?.method ?? 'GET',
        path: new URL(url).pathname.slice(new URL(BASE).pathname.length),
      }));
      expect(made.length, entry.name).toBeGreaterThan(0);
      for (const request of made) {
        const found = declared.some(op => op.method === request.method && op.path.test(request.path));
        expect(found, `${entry.name} made ${request.method} ${request.path}`).toBe(true);
      }
    }
  });
});
