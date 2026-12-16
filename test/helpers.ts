import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SageClient } from '../src/sage/client.js';
import { createSageGateway, type SageGatewayOptions } from '../src/gateway.js';
import { createServer } from '../src/server.js';

export const BASE = 'https://api.accounting.sage.com/v3.1';
export const TOKEN_URL = 'https://oauth.accounting.sage.com/token';
/** The app's client id in tests (not a secret). */
export const CLIENT_ID = 'test-client-id-0001';
/** The app's client secret in tests. */
export const CLIENT_SECRET = 'cs-Wq9vLr3xTz7mNp2kHd5sYb8f'; // gitleaks:allow (a test value, not a key)

/** A Sage id made from a number: h(12) is 32 hex digits ending in 12. */
export function h(n: number | string): string {
  return String(n).replace(/[^0-9a-f]/gi, '').padStart(32, '0').slice(-32).toLowerCase();
}

/** The business in tests. */
export const BUSINESS = h('b0b');

/**
 * The access token the stand-in token endpoint hands out for a refresh token: its own per refresh token, so two
 * instances in one test never share one and a mix-up between tenants shows.
 */
export function accessTokenFor(refreshToken: string): string {
  return `at-${createHash('sha256').update(refreshToken).digest('hex').slice(0, 24)}`;
}

/** The refresh token the stand-in token endpoint rotates to. */
export function rotatedFor(refreshToken: string): string {
  return `rt-${createHash('sha256').update(`next:${refreshToken}`).digest('hex').slice(0, 24)}`;
}

/**
 * A fetch that answers the token endpoint itself (a refresh-token grant gets accessTokenFor(refresh token) for five
 * minutes and a rotated refresh token, as Sage does) and passes every other request to `inner`, so a test's own stub
 * sees only API requests.
 */
export function withToken(inner: unknown = async () => { throw new TypeError('fetch failed'); }): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === TOKEN_URL) {
      const refresh = new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '';
      return new Response(
        JSON.stringify({ access_token: accessTokenFor(refresh), expires_in: 300, token_type: 'bearer', refresh_token: rotatedFor(refresh) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return (inner as typeof fetch)(input, init);
  }) as typeof fetch;
}

/**
 * Options in the shape the shared tests were written in (`apiKey`, `baseUrl`, `fetchImpl`) as Sage options: the key
 * becomes the refresh token, the fetch answers the token endpoint. Options without `apiKey` are passed on as they are.
 */
type TestOptions = Omit<Partial<SageGatewayOptions>, 'fetchImpl'> & {
  apiKey?: string;
  baseUrl?: string;
  allowCustomBaseUrl?: boolean;
  fetchImpl?: unknown;
  credentialEnv?: Record<string, string | undefined>;
};

function sageOptions(options: TestOptions): Record<string, unknown> {
  if (!('apiKey' in options)) return options;
  const { apiKey, baseUrl, fetchImpl, ...rest } = options;
  return {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: apiKey,
    businessId: BUSINESS,
    fetchImpl: withToken(fetchImpl),
    ...(baseUrl === undefined || baseUrl === BASE ? {} : { baseUrl }),
    ...rest,
  };
}

export function testGateway(options: TestOptions) {
  return createSageGateway(sageOptions(options) as never);
}

export function testClient(options: TestOptions) {
  return new SageClient({ credentialEnv: {}, ...sageOptions(options) } as never);
}

export type Stub = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };

/** A fetch stub keyed by "METHOD URL" (URL without query string). Unknown routes answer 404. */
export function stubFetch(routes: Record<string, Stub>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).split('?')[0] ?? '';
    const stub = routes[`${init?.method ?? 'GET'} ${url}`];
    if (!stub) {
      return new Response(JSON.stringify({ message: `no stub for ${url}` }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (stub.raw !== undefined) {
      return new Response(stub.raw, { status: stub.status ?? 200, headers: { 'content-type': 'text/plain', ...stub.headers } });
    }
    return new Response(stub.status === 204 ? null : JSON.stringify(stub.body), {
      status: stub.status ?? 200,
      headers: { 'content-type': 'application/json', ...stub.headers },
    });
  });
}

/** The API requests a stub saw (the token requests are answered before it). */
export function requests(fetchImpl: { mock: { calls: unknown[][] } }): Array<{ method: string; url: string; headers: Record<string, string>; body?: unknown }> {
  return fetchImpl.mock.calls.map(([input, init]) => {
    const request = (init ?? {}) as RequestInit;
    const body = typeof request.body === 'string' ? (JSON.parse(request.body) as unknown) : undefined;
    return { method: request.method ?? 'GET', url: String(input), headers: (request.headers ?? {}) as Record<string, string>, body };
  });
}

export function makeClient(fetchImpl: unknown) {
  return testClient({ apiKey: 'test-refresh-token-0001', fetchImpl });
}

export async function connect(routes: Record<string, Stub> = {}) {
  const fetchImpl = stubFetch(routes);
  const server = createServer({ client: makeClient(fetchImpl) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  return { mcpClient, fetchImpl };
}

export function gateway(routes: Record<string, Stub> = {}) {
  const fetchImpl = stubFetch(routes);
  const gw = testGateway({ apiKey: 'tttt-gggg-wwww-vvvv-1', fetchImpl });
  return { gw, fetchImpl };
}

export function texts(result: unknown): string[] {
  return (((result as { content?: unknown }).content ?? []) as Array<{ text: string }>).map(c => c.text);
}

export function auditLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

/** A contact as Sage answers it. */
export const CONTACT = { id: h(1), displayed_as: 'Harwick Joinery Ltd (HAR001)', name: 'Harwick Joinery Ltd', reference: 'HAR001', contact_types: [{ id: 'CUSTOMER' }] };

/** A Sage id for a name used in the shared tests ('i1', 'echo'): the same name always gives the same id. */
export function iid(name: string): string {
  return createHash('sha256').update(`id:${name}`).digest('hex').slice(0, 32);
}

/** Invoice ids by status in the fixtures: a draft, and an open (unpaid) one. */
export const DRAFT_ID = h('d1');
export const OPEN_ID = h('a1');

/**
 * Plausible Sage answers for every request a tool makes, enough for each handler to run: settings, businesses, the
 * user, lists (empty unless a handler needs a row), records by id (a draft for DRAFT_ID, an open invoice for OPEN_ID),
 * 201 for a POST and 204 for a DELETE.
 */
export function sageFixture(input: unknown, init?: RequestInit): Response {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v3\.1/, '');
  const method = init?.method ?? 'GET';
  const list = (items: unknown[]) => json({ $total: items.length, $page: 1, $next: null, $items: items });
  if (method === 'DELETE') return new Response(null, { status: 204 });
  if (method !== 'GET') return json({ id: h(99), displayed_as: 'New', status: { id: 'UNPAID' }, contact: { id: h(1), displayed_as: 'Harwick Joinery Ltd' } }, 201);
  if (path === '/financial_settings') return json({ year_end_date: '2026-12-31', accounts_start_date: null, base_currency: { id: 'GBP' }, tax_scheme: { id: 'STANDARD' } });
  if (path === '/business_settings') return json({ default_ledger_accounts: { sales_ledger_account: { id: h(40) }, purchase_ledger_account: { id: h(50) } } });
  if (path === '/businesses') return list([{ id: BUSINESS, displayed_as: 'Test Business Ltd' }]);
  if (path === '/businesses/lead') return json({ id: BUSINESS });
  if (path.startsWith('/businesses/')) return json({ id: BUSINESS, name: 'Test Business Ltd', subscriptions: [{ id: 'ACCOUNTING', active: true }] });
  if (path === '/user') return json({ id: 'u1', email: 'owner@test-business.example', initials: 'TB' });
  if (path === '/trial_balance') return json({ ledger_accounts: [] });
  if (path === '/ledger_accounts') {
    const code = url.searchParams.get('search') ?? '4000';
    return list([{ id: h(`4${code}`), displayed_as: `Account (${code})`, nominal_code: Number(code) }]);
  }
  if (path === '/tax_rates') return list([{ id: 'GB_STANDARD', percentage: '20.0' }]);
  if (path.startsWith('/tax_rates/')) return json({ id: 'GB_STANDARD', percentage: '20.0' });
  if (path === '/bank_accounts') return list([{ id: h(60), displayed_as: 'Current (1200)', is_business_default_bank_account: true, ledger_account: { id: h(61) } }]);
  if (path === '/product_sales_price_types') return list([{ id: h(70) }]);
  const record = /^\/([a-z_]+)\/([0-9a-z_]+)$/.exec(path);
  if (record) {
    const [, collection, id] = record as unknown as [string, string, string];
    const status = id === DRAFT_ID ? 'DRAFT' : id === OPEN_ID ? 'UNPAID' : collection.includes('quote') || collection.includes('estimate') ? 'PENDING' : 'UNPAID';
    return json({
      id,
      displayed_as: 'Record',
      status: { id: status },
      contact: { id: h(1), displayed_as: 'Harwick Joinery Ltd' },
      contact_types: [{ id: id === h(3) ? 'VENDOR' : 'CUSTOMER' }],
      credit_days: 30,
      outstanding_amount: '1000.0',
      currency: { id: 'GBP' },
      quote_lines: [{ description: 'Work', quantity: 1, unit_price: 100, ledger_account: { id: h(40) }, net_amount: 100, tax_amount: 20, total_amount: 120 }],
      sales_ledger_account: { id: h(40) },
      sales_prices: [],
    });
  }
  return list([]);
}
