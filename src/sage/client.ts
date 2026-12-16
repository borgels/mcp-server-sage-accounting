import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import {
  SageChangeUnknownError,
  SageHttpError,
  SageTokenError,
  describeUrl,
  parseRetryAfterMs,
  requestIdFrom,
  SecretRedactor,
  UpstreamRedirectError,
  sageErrorCode,
  sageErrorSource,
  knownSageMessage,
  type SageErrorCode,
} from '../errors.js';
import { USER_AGENT } from '../version.js';
import { currentRetryKey } from './retry-key.js';
import { isBusinessId } from './values.js';

/**
 * Access to Sage Accounting: OAuth 2.0 with the app's client id and secret and the refresh token one person's
 * consent gave. Every person signs in with their own Sage login, so the changes made through a client carry that
 * person's initials in Sage, and Sage's own user access (Full, Restricted, Read Only, Custom) applies on top of
 * anything a host allows. The client renews the five-minute access token from the refresh token; Sage hands out a
 * new refresh token at every renewal and the old one stops working, so the host saves the new one (`onRefreshToken`).
 * A refresh token not used for 31 days expires.
 */
export interface SageClientOptions {
  /** The app's client id. When omitted, read from SAGE_CLIENT_ID in `credentialEnv`. */
  clientId?: string;
  /** The app's client secret. A secret. When omitted, read from SAGE_CLIENT_SECRET. */
  clientSecret?: string;
  /** The refresh token the person's consent gave. A secret. When omitted, read from SAGE_REFRESH_TOKEN. */
  refreshToken?: string;
  /**
   * Called when the token endpoint answers with a new refresh token. Sage rotates it at every renewal and the old one
   * stops working at once. The client waits for it before anything else is sent; when it throws or rejects, the call
   * fails with REFRESH_NOT_KEPT, nothing is sent to Sage and the new access token is not taken into use.
   */
  onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  /**
   * An access token the host kept from an earlier instance (from `onAccessToken`), used until shortly before
   * `accessTokenExpiresAt` (epoch milliseconds) instead of renewing. A secret. Lets a host that makes an instance per
   * call renew only every few minutes, not at every call.
   */
  accessToken?: string;
  accessTokenExpiresAt?: number;
  /**
   * Called with each new access token and when it expires (epoch milliseconds), after the refresh token is kept.
   * A host stores it and passes it back as `accessToken`. A failing callback does not fail the call.
   */
  onAccessToken?: (accessToken: string, expiresAt: number) => void | Promise<void>;
  /**
   * The business (X-Business) every request is made in: Sage's 32-character id from GET /businesses. When omitted,
   * read from SAGE_BUSINESS_ID; without it the client picks the person's only business, or Sage's lead business when
   * there are several, on the first call, and sends that id explicitly from then on.
   */
  businessId?: string;
  /**
   * The businesses `select_business` may switch to. Undefined: any business the person can open in Sage (the
   * standalone server). The gateway passes the host's list, by default only `businessId`.
   */
  allowedBusinessIds?: readonly string[];
  /** API base URL. Default https://api.accounting.sage.com/v3.1 (env SAGE_BASE_URL). */
  baseUrl?: string;
  /** Token endpoint. Default https://oauth.accounting.sage.com/token (env SAGE_TOKEN_URL). */
  tokenUrl?: string;
  /**
   * Where omitted credentials are read from. Defaults to process.env for the standalone server. The gateway passes
   * `{}`, so an embedded instance only ever uses the credentials it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout covering headers and body (default 30 s, env SAGE_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Maximum number of concurrent upstream requests from this client (default 4, env SAGE_MAX_CONCURRENCY). */
  maxConcurrency?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env SAGE_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts on 429, and for reads (and changes that carry an idempotency id) on 502/503/504 and network errors (default 3). */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 500 ms). */
  retryBaseDelayMs?: number;
  /** Total time one call may spend waiting between retries (default 10 s). */
  retryBudgetMs?: number;
  /** Allow a base or token URL outside Sage's own hosts (env SAGE_ALLOW_CUSTOM_BASE_URL=true). */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests. */
  now?: () => number;
}

export type QueryValue = string | number | boolean | null | undefined;

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** Header that carries the access token. Error text redaction follows it. */
export const API_KEY_HEADER = 'Authorization';

/** The header that names the business a request is made in. */
export const BUSINESS_HEADER = 'X-Business';

export const DEFAULT_BASE_URL = 'https://api.accounting.sage.com/v3.1';
export const DEFAULT_TOKEN_URL = 'https://oauth.accounting.sage.com/token';

/** Hosts the tokens may be sent to (exact host or any subdomain). Loopback http is always allowed for local mocks. */
/** The call's error when the host could not keep Sage's new refresh token. */
export const REFRESH_NOT_KEPT =
  'Refused: the new refresh token from Sage could not be kept by the host, so nothing was sent to Sage. Retry the call.';

export const UPSTREAM_HOST_SUFFIXES: readonly string[] = ['accounting.sage.com'];

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;
/** Largest change body sent (an attachment is sent base64-encoded in the body). */
export const MAX_WRITE_BODY_BYTES = 15 * 1024 * 1024;

/** Renew the access token this long before Sage says it expires. */
const TOKEN_EARLY_RENEWAL_MS = 30_000;

// Sage answers a read with a passing 500 now and then; a read (or a change with an idempotency id) is sent again.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
/** Largest delay accepted by Node timers. */
const MAX_TIMER_MS = 2_147_483_647;
/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/** Paths outside a business: the person's businesses and the person's own user. No X-Business is sent there. */
const OUTSIDE_BUSINESS = /^\/(?:businesses(?:\/lead)?|user)$/;

/**
 * The changes this server sends: the method and the path, `{id}` a Sage id. Anything else is refused before any token
 * is put in a header. Not on the list, and so never sent: the chart of accounts (ledger_accounts, coa_accounts),
 * every setting (business_settings, financial_settings, invoice_settings, tax_profiles, tax_rates, hosted artefact
 * payment settings and the rest), bank accounts, users, and any delete that is not of a draft (a DELETE goes without
 * a query, so a `void_reason` can never be sent, and the handler checks the status right before).
 */
const ID = '[0-9a-f]{32}';
export const ALLOWED_WRITES: ReadonlyArray<{ method: HttpMethod; path: RegExp }> = [
  { method: 'POST', path: /^\/contacts$/ },
  { method: 'PUT', path: new RegExp(`^/contacts/${ID}$`) },
  { method: 'POST', path: /^\/sales_quotes$/ },
  { method: 'PUT', path: new RegExp(`^/sales_quotes/${ID}$`) },
  { method: 'DELETE', path: new RegExp(`^/sales_quotes/${ID}$`) },
  { method: 'POST', path: /^\/sales_estimates$/ },
  { method: 'PUT', path: new RegExp(`^/sales_estimates/${ID}$`) },
  { method: 'DELETE', path: new RegExp(`^/sales_estimates/${ID}$`) },
  { method: 'POST', path: /^\/sales_invoices$/ },
  { method: 'PUT', path: new RegExp(`^/sales_invoices/${ID}$`) },
  { method: 'POST', path: new RegExp(`^/sales_invoices/${ID}/release$`) },
  { method: 'DELETE', path: new RegExp(`^/sales_invoices/${ID}$`) },
  { method: 'POST', path: /^\/sales_credit_notes$/ },
  { method: 'POST', path: new RegExp(`^/sales_credit_notes/${ID}/release$`) },
  { method: 'DELETE', path: new RegExp(`^/sales_credit_notes/${ID}$`) },
  { method: 'POST', path: /^\/purchase_invoices$/ },
  { method: 'POST', path: new RegExp(`^/purchase_invoices/${ID}/release$`) },
  { method: 'DELETE', path: new RegExp(`^/purchase_invoices/${ID}$`) },
  { method: 'POST', path: /^\/purchase_credit_notes$/ },
  { method: 'POST', path: /^\/contact_payments$/ },
  { method: 'POST', path: /^\/journals$/ },
  { method: 'POST', path: /^\/attachments$/ },
  { method: 'POST', path: /^\/products$/ },
  { method: 'PUT', path: new RegExp(`^/products/${ID}$`) },
];

/**
 * Field names never sent in a change, at any depth: bank details (a contact's or the business's), so no tool can set
 * or change where money is paid. `bank_account_id`, which names one of the business's own bank accounts in the books,
 * is not bank details.
 */
export const FORBIDDEN_WRITE_KEY = /^(?:bank_account_details|iban|bic|swift|account_number|sort_code|account_name|bank_account_name)$/i;

/** A change body that sets bank details: our own refusal, or undefined. */
export function writeBodyRefusal(body: unknown, depth = 0): string | undefined {
  if (depth > 32 || body === null || typeof body !== 'object') return undefined;
  if (Array.isArray(body)) {
    for (const entry of body) {
      const refusal = writeBodyRefusal(entry, depth + 1);
      if (refusal) return refusal;
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(body)) {
    if (FORBIDDEN_WRITE_KEY.test(key)) return 'Refused: bank details are never set or changed through this server. Nothing was sent.';
    const refusal = writeBodyRefusal(value, depth + 1);
    if (refusal) return refusal;
  }
  return undefined;
}

/** One business the person can open, from GET /businesses. */
export interface SageBusinessRef {
  readonly id: string;
  readonly name: string | null;
}

/**
 * The client as handed to tool handlers. Read-only tools get a view whose
 * non-GET methods throw (see readOnlyClient), so the write gate does not
 * depend on tool annotations alone.
 */
export interface UpstreamClient {
  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T>;
  post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  delete(path: string): Promise<void>;
  /** The business every request is made in (resolved on first use when none was configured). */
  businessId(): Promise<string>;
  /** The businesses the person can open (GET /businesses, no X-Business). */
  listBusinesses(): Promise<SageBusinessRef[]>;
  /** Make the calls that follow in another of the person's businesses; refused when it is not allowed. */
  selectBusiness(businessId: string): Promise<SageBusinessRef>;
  /** Whether select_business may switch to this business on this instance (before asking Sage). */
  mayUseBusiness(businessId: string): boolean;
}

/**
 * A view of the client that only allows reads: GET, and choosing the business the reads are made in (which changes
 * nothing in Sage).
 */
export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  const refuse = (method: string) => async () => {
    throw new Error(`Read-only tool ${toolName} attempted an upstream ${method}; refused.`);
  };
  return {
    get: (path, query) => client.get(path, query),
    post: refuse('POST'),
    put: refuse('PUT'),
    delete: refuse('DELETE'),
    businessId: () => client.businessId(),
    listBusinesses: () => client.listBusinesses(),
    selectBusiness: id => client.selectBusiness(id),
    mayUseBusiness: id => client.mayUseBusiness(id),
  };
}

/**
 * Client for the Sage Accounting API v3.1.
 *
 * Every request in a business carries `X-Business`, also when Sage would fall back to the lead business without it.
 * Redirects are never followed, so no token can be forwarded to another origin. A 429 is waited for and sent again
 * (Sage did nothing with it); reads, and changes that carry an `idempotency_id`, are also sent again on 502, 503, 504
 * and transient network failures within the retry budget. Any other change is sent exactly once. A 401 renews the
 * access token once and sends the request again (Sage did nothing with it). Missing credentials only fail when a
 * request is made, so the tool list can be read without credentials.
 *
 * Each client owns a SecretRedactor holding its client secret, its refresh tokens and the access token in use; errors
 * raised by the client, and the audit and tool results of calls made through it, are redacted with it.
 */
export class SageClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  readonly baseUrl: string;
  private readonly tokenUrl: string;
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private refreshToken?: string;
  private readonly onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  private readonly onAccessToken?: (accessToken: string, expiresAt: number) => void | Promise<void>;
  private business?: string;
  private pendingBusiness?: Promise<string>;
  private readonly allowedBusinesses?: ReadonlySet<string>;
  private access?: { token: string; expiresAt: number };
  private readonly retired: string[] = [];
  private pendingToken?: Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly semaphore: Semaphore;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: SageClientOptions = {}) {
    const credentialEnv = options.credentialEnv ?? process.env;
    this.clientId = options.clientId ?? readEnvString('SAGE_CLIENT_ID', credentialEnv);
    this.clientSecret = options.clientSecret ?? readEnvString('SAGE_CLIENT_SECRET', credentialEnv);
    this.refreshToken = options.refreshToken ?? readEnvString('SAGE_REFRESH_TOKEN', credentialEnv);
    this.onRefreshToken = options.onRefreshToken;
    this.onAccessToken = options.onAccessToken;
    this.redactor = new SecretRedactor().addHeader(API_KEY_HEADER).addSecret(this.clientSecret).addSecret(this.refreshToken);
    if (options.accessToken !== undefined) {
      const given = options.accessToken.trim();
      const expiresAt = options.accessTokenExpiresAt;
      if (!/^[\x21-\x7e]{16,16384}$/.test(given)) throw new ConfigError('accessToken must be 16 or more printable ASCII characters.');
      if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) throw new ConfigError('accessTokenExpiresAt must be given with accessToken (epoch milliseconds).');
      this.redactor.addSecret(given);
      this.access = { token: given, expiresAt };
    }
    const business = options.businessId ?? readEnvString('SAGE_BUSINESS_ID', credentialEnv);
    if (business !== undefined) {
      if (!isBusinessId(business.trim())) throw new ConfigError('SAGE_BUSINESS_ID must be a Sage business id (32 hexadecimal characters).');
      this.business = business.trim().toLowerCase();
    }
    if (options.allowedBusinessIds !== undefined) {
      const ids = options.allowedBusinessIds.map(id => (typeof id === 'string' ? id.trim().toLowerCase() : ''));
      if (ids.some(id => !isBusinessId(id))) throw new ConfigError('allowedBusinessIds must hold Sage business ids (32 hexadecimal characters).');
      this.allowedBusinesses = new Set([...ids, ...(this.business ? [this.business] : [])]);
    }
    const allowCustom = options.allowCustomBaseUrl ?? readEnvBoolean('SAGE_ALLOW_CUSTOM_BASE_URL', false);
    this.baseUrl = trimTrailingSlash(options.baseUrl ?? readEnvString('SAGE_BASE_URL', credentialEnv) ?? DEFAULT_BASE_URL);
    assertSafeUrl(this.baseUrl, 'SAGE_BASE_URL', allowCustom);
    this.tokenUrl = options.tokenUrl ?? readEnvString('SAGE_TOKEN_URL', credentialEnv) ?? DEFAULT_TOKEN_URL;
    assertSafeUrl(this.tokenUrl, 'SAGE_TOKEN_URL', allowCustom);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'SAGE_TIMEOUT_MS', 30_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'SAGE_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.semaphore = new Semaphore(intOption('maxConcurrency', options.maxConcurrency, 'SAGE_MAX_CONCURRENCY', 4, 1, 64));
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 500, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 10_000, 0, 600_000);
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  async get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('GET', path, query);
  }

  async post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('POST', path, query, body ?? {});
  }

  async put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PUT', path, undefined, body ?? {});
  }

  async delete(path: string): Promise<void> {
    await this.request<unknown>('DELETE', path);
  }

  mayUseBusiness(businessId: string): boolean {
    const id = businessId.trim().toLowerCase();
    return isBusinessId(id) && (this.allowedBusinesses === undefined || this.allowedBusinesses.has(id));
  }

  /** The business requests are made in: the configured one, or the person's only (or lead) business, found once. */
  async businessId(): Promise<string> {
    if (this.business) return this.business;
    this.pendingBusiness ??= this.findDefaultBusiness().finally(() => {
      this.pendingBusiness = undefined;
    });
    return this.pendingBusiness;
  }

  async listBusinesses(): Promise<SageBusinessRef[]> {
    const refs: SageBusinessRef[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const answer = await this.request<{ $items?: unknown; $next?: unknown }>('GET', '/businesses', { page, items_per_page: 200 });
      for (const item of Array.isArray(answer?.$items) ? answer.$items : []) {
        const record = item as Record<string, unknown>;
        if (isBusinessId(record?.id)) {
          refs.push({ id: record.id.toLowerCase(), name: typeof record.displayed_as === 'string' ? record.displayed_as : null });
        }
      }
      if (!answer?.$next) break;
    }
    return refs;
  }

  async selectBusiness(businessId: string): Promise<SageBusinessRef> {
    const id = businessId.trim().toLowerCase();
    if (!this.mayUseBusiness(id)) {
      throw new Error('Refused: this connection may not work in that business. Nothing was changed.');
    }
    const found = (await this.listBusinesses()).find(business => business.id === id);
    if (!found) throw new Error('The signed-in Sage user has no access to that business. Nothing was changed.');
    this.business = id;
    return found;
  }

  private async findDefaultBusiness(): Promise<string> {
    const businesses = (await this.listBusinesses()).filter(business => this.mayUseBusiness(business.id));
    let chosen: string | undefined;
    if (businesses.length === 1) {
      chosen = (businesses[0] as SageBusinessRef).id;
    } else if (businesses.length > 1) {
      const lead = await this.request<{ id?: unknown }>('GET', '/businesses/lead');
      const id = isBusinessId(lead?.id) ? lead.id.toLowerCase() : undefined;
      chosen = id && businesses.some(business => business.id === id) ? id : undefined;
    }
    if (!chosen) {
      throw new Error('No Sage business could be chosen for this connection. Set SAGE_BUSINESS_ID, or use select_business.');
    }
    this.business ??= chosen;
    return this.business;
  }

  buildUrl(path: string, query?: Record<string, QueryValue>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      if (!/^[a-z_]{1,40}$/.test(key)) throw new Error('Refused: that is not a query name of the Sage Accounting API.');
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /** The access token in use, renewed when it is about to expire. One renewal at a time per client. */
  private async accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt - TOKEN_EARLY_RENEWAL_MS > this.now()) return this.access.token;
    this.pendingToken ??= this.renewAccessToken().finally(() => {
      this.pendingToken = undefined;
    });
    return this.pendingToken;
  }

  /** Forget the access token (after a 401), so the next request renews it. */
  private dropAccessToken(token: string): void {
    if (this.access?.token === token) this.access = undefined;
  }

  /** The token request: a refresh-token grant, form-encoded, with the app's client id and secret in the body. */
  private tokenRequest(): RequestInit {
    if (!this.clientId) throw new Error('Missing SAGE_CLIENT_ID. Set it in the MCP server environment.');
    if (!this.clientSecret) throw new Error('Missing SAGE_CLIENT_SECRET. Set it in the MCP server environment.');
    if (!this.refreshToken) throw new Error('Missing SAGE_REFRESH_TOKEN. Set it in the MCP server environment.');
    return {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }).toString(),
    };
  }

  /**
   * POST to the token endpoint. The answer must hold an access_token; expires_in (seconds) sets its lifetime (300
   * seconds when absent). A new refresh_token replaces the one in use and is handed to onRefreshToken.
   */
  private async renewAccessToken(): Promise<string> {
    const init = this.tokenRequest();
    const answer = await this.execute('POST', this.tokenUrl, init, 'token', async response => {
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(redirectRefusedMessage(response, 'POST'), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }
      if (!response.ok) {
        // The body is the token service's text: never read into an error.
        await discardBody(response);
        if (response.status === 400 || response.status === 401) {
          throw new SageTokenError(response.status, requestIdFrom(response.headers));
        }
        throw new SageHttpError({
          status: response.status,
          url: describeUrl(this.tokenUrl),
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
        });
      }
      return readResponseBody(response, this.maxResponseBytes);
    });
    const value = answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {};
    const token = value.access_token;
    if (typeof token !== 'string' || !/^[\x21-\x7e]{16,16384}$/.test(token)) {
      throw new Error('Sage answered the token request without an access token. Nothing in the answer was used.');
    }
    if (value.token_type !== undefined && (typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer')) {
      throw new Error('Sage answered the token request with another token type than Bearer. Nothing in the answer was used.');
    }
    const given = typeof value.expires_in === 'string' && /^\d{1,6}$/.test(value.expires_in) ? Number(value.expires_in) : value.expires_in;
    const expiresIn = typeof given === 'number' && Number.isInteger(given) && given > 0 && given <= 86_400 ? given : 300;
    // The new access token is redacted from now on, also when it is never taken into use.
    this.redactor.addSecret(token);
    const rotated = value.refresh_token;
    if (typeof rotated === 'string' && /^[\x21-\x7e]{16,8192}$/.test(rotated) && rotated !== this.refreshToken) {
      // Sage rotates refresh tokens: the new one is used from now on, and both stay redacted. The host keeps the new
      // one before anything else is sent: a change carried out while the host lost the token it now depends on would
      // leave the connection unusable. A host that cannot keep it gets an error, nothing is sent, and the access token
      // is not taken into use.
      this.redactor.addSecret(rotated);
      this.refreshToken = rotated;
      if (this.onRefreshToken) {
        try {
          await this.onRefreshToken(rotated);
        } catch {
          throw new Error(REFRESH_NOT_KEPT);
        }
      }
    }
    // Only a token taken into use retires the one before it. Earlier access tokens stay redacted for two renewals: one
    // dropped after a 401 may still be valid, and errors in flight may hold it. Older ones have expired and are let go.
    const previous = this.access?.token;
    if (previous && previous !== token) {
      this.retired.push(previous);
      while (this.retired.length > 2) this.redactor.removeSecret(this.retired.shift() as string);
    }
    const expiresAt = this.now() + expiresIn * 1000;
    this.access = { token, expiresAt };
    if (this.onAccessToken) {
      try {
        await this.onAccessToken(token, expiresAt);
      } catch {
        // Keeping the access token only saves renewals; the call goes on with it.
      }
    }
    return token;
  }

  private async request<T>(method: HttpMethod, path: string, query?: Record<string, QueryValue>, json?: unknown): Promise<T> {
    // Only paths of ours: a leading slash, no dot segment, no query or fragment of its own.
    if (!/^\/[a-z0-9_/]+$/i.test(path) || path.split('/').some(segment => segment === '.' || segment === '..')) {
      throw new Error('Refused: that is not a path of the Sage Accounting API.');
    }
    if (method !== 'GET') {
      if (!ALLOWED_WRITES.some(entry => entry.method === method && entry.path.test(path))) {
        throw new Error(`Refused: ${method} to that Sage Accounting path is not among the changes this server sends.`);
      }
      if (method === 'DELETE' && query && Object.values(query).some(value => value !== undefined && value !== null && value !== '')) {
        throw new Error('Refused: a delete is sent without parameters (a void reason is never sent). Nothing was sent.');
      }
      const refusal = json === undefined ? undefined : writeBodyRefusal(json);
      if (refusal) throw new Error(refusal);
    }
    const url = this.buildUrl(path, query);
    let body: string | undefined;
    if (json !== undefined) {
      body = JSON.stringify(json);
      if (Buffer.byteLength(body, 'utf8') > MAX_WRITE_BODY_BYTES) {
        throw new Error(`Refused: a change sent to Sage may be at most ${MAX_WRITE_BODY_BYTES} bytes. Nothing was sent.`);
      }
    }
    const business = OUTSIDE_BUSINESS.test(path) ? undefined : await this.businessId();
    // A change carrying an idempotency id may be sent again: Sage answers a repeat with the first result.
    const idempotent = method === 'GET' || (body !== undefined && /"idempotency_id":"[0-9a-f]{32}"/.test(body));
    // A 401 means the access token was not accepted and nothing was done: renew it once and send again.
    for (let attempt = 1; ; attempt += 1) {
      const token = await this.accessToken();
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        [API_KEY_HEADER]: `Bearer ${token}`,
      };
      if (business) headers[BUSINESS_HEADER] = business;
      const init: RequestInit = { method, headers };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = body;
      }
      const sending = this.execute(method, url, init, idempotent ? 'retry' : 'once', async response => {
        if (isRedirect(response.status)) {
          await discardBody(response);
          throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response, method)), {
            status: response.status,
            requestId: requestIdFrom(response.headers),
          });
        }
        if (response.status === 401 && attempt === 1) {
          await discardBody(response);
          return { unauthorised: true as const };
        }
        if (!response.ok) {
          // Sage's error body is read only for its code, compared with a fixed list; its text is never kept.
          const { code, source, known } = await readErrorCode(response);
          throw new SageHttpError({
            status: response.status,
            url: describeUrl(url),
            retryAfter: response.headers.get('retry-after') ?? undefined,
            requestId: requestIdFrom(response.headers),
            code,
            source,
            known,
          });
        }
        return { body: (await readResponseBody(response, this.maxResponseBytes)) as T };
      });
      const result = method === 'GET' ? await sending : await sending.catch((error: unknown) => Promise.reject(asChangeOutcome(error, idempotent)));
      if ('unauthorised' in result) {
        this.dropAccessToken(token);
        continue;
      }
      return result.body;
    }
  }

  /**
   * Run one logical request: limit concurrency, apply the timeout, and retry within the retry budget. `mode`:
   * `retry` (a read, or a change with an idempotency id) is sent again on 429, 502-504 and transient network errors;
   * `once` (any other change) only on 429, which Sage sends before doing anything; `token` (the token request) only
   * when it never left this machine, since Sage may have rotated the refresh token we hold.
   */
  private async execute<R>(
    method: HttpMethod,
    url: string,
    init: RequestInit,
    mode: 'retry' | 'once' | 'token',
    handle: (response: Response) => Promise<R>,
  ): Promise<R> {
    let slept = 0;
    for (let attempt = 1; ; attempt += 1) {
      const canRetry = attempt < this.maxAttempts;
      let delayMs: number | undefined;
      const release = await this.semaphore.acquire();
      try {
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response | undefined;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          const neverSent = isConnectionRefused(error);
          const mayRepeat = mode === 'retry' || ((mode === 'token' || mode === 'once') && neverSent);
          // A read, or a change with an idempotency id, is also sent again after a timeout: Sage carries a repeated
          // idempotency id out at most once.
          const transient = isTransientNetworkError(error) || (mode === 'retry' && isTimeoutError(error));
          delayMs = canRetry && mayRepeat && transient ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) throw this.transportError(method, error, neverSent);
        }

        if (response) {
          const retryable = response.status === 429 || (mode === 'retry' && RETRYABLE_STATUS.has(response.status));
          if (canRetry && retryable) {
            delayMs = this.retryDelay(attempt, parseRetryAfterMs(response.headers.get('retry-after'), this.now()), slept);
          }
          if (delayMs === undefined) {
            try {
              return await handle(response);
            } catch (error) {
              const broken = isTransientNetworkError(error) || isTimeoutError(error);
              if (!broken) throw error;
              delayMs = canRetry && mode === 'retry' ? this.retryDelay(attempt, undefined, slept) : undefined;
              if (delayMs === undefined) throw this.transportError(method, error, false);
            }
          }
          await discardBody(response);
        }
      } finally {
        release();
      }
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  /**
   * Delay before the next attempt: exponential backoff with jitter, or the server's Retry-After if longer. Undefined
   * when the wait would exceed the remaining retry budget (the caller then gives up).
   */
  private retryDelay(attempt: number, retryAfterMs: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfterMs ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  // Our own words with the method only: the address is configuration and is not quoted.
  private transportError(method: HttpMethod, error: unknown, neverSent: boolean): Error {
    if (isTimeoutError(error)) {
      return new SageTransportError(this.redactor.redact(`Sage API request timed out after ${this.timeoutMs} ms (${method}).`), false);
    }
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    return new SageTransportError(this.redactor.redact(`Network error calling the Sage API (${method})${shown}.`), neverSent, error);
  }
}

/** A request that timed out or whose connection failed. `neverSent`: the connection was never opened. */
export class SageTransportError extends Error {
  constructor(
    message: string,
    readonly neverSent: boolean,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'Error';
  }
}

/** Statuses after which a change may still have been carried out. */
const UNKNOWN_OUTCOME_STATUS = new Set([408, 500, 502, 503, 504]);

/** The error of a change whose outcome is not known, or the error as it was. */
function asChangeOutcome(error: unknown, idempotent: boolean): unknown {
  const retryKey = idempotent ? currentRetryKey() : undefined;
  if (error instanceof SageTransportError && !error.neverSent) {
    return new SageChangeUnknownError({ reason: `${error.message}`, retryKey });
  }
  if (error instanceof SageHttpError && UNKNOWN_OUTCOME_STATUS.has(error.status)) {
    return new SageChangeUnknownError({ reason: `Sage answered HTTP ${error.status}.`, retryKey, status: error.status, requestId: error.requestId });
  }
  return error;
}

/** A connection that was refused or could not be opened: nothing reached Sage. */
function isConnectionRefused(error: unknown): boolean {
  return error instanceof TypeError && causeCodes(error.cause).some(code => ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code));
}

/**
 * The `$dataCode` and `$source` of Sage's error body, each only when it is on our fixed lists (SAGE_ERROR_CODES, the
 * field names we send); the rest of the body, the message above all, is never kept.
 */
async function readErrorCode(response: Response): Promise<{ code?: SageErrorCode; source?: string; known?: string }> {
  try {
    const { bytes } = await readUpTo(response, 16_384);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const record = first && typeof first === 'object' ? (first as Record<string, unknown>) : {};
    return { code: sageErrorCode(record.$dataCode), source: sageErrorSource(record.$source), known: knownSageMessage(record.$message) };
  } catch {
    await discardBody(response);
    return {};
  }
}

/** Option value if given (validated), else the environment variable (if any), else the default. */
function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      // The value is not quoted: an option may hold a secret put there by mistake.
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next(); // hand the slot over directly
      } else {
        this.active -= 1;
      }
    };
  }
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The redirect's Location is the vendor's text and is never quoted; only the status and our own request. */
function redirectRefusedMessage(response: Response, method: HttpMethod): string {
  return `Sage API responded with a redirect (HTTP ${response.status}) for ${method}; redirects are not followed.`;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** fetch reports connection failures as TypeError with a coded cause; only those are retried. */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) {
    return [];
  }
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') {
    codes.push(code);
  }
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      codes.push(...causeCodes(entry, depth + 1));
    }
  }
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

/** Read at most `limit` bytes of the body; cancels the rest and reports whether it was longer. */
async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/** Successful bodies are read up to maxBytes; a larger response is an error, not a truncated result. */
async function readResponseBody(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`Sage API response of ${declared} bytes exceeds the ${maxBytes} byte limit (SAGE_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    // A timeout or a dropped connection goes on to execute(), which reports it as a transport error. Anything else
    // thrown while reading the body is replaced by a fixed text: its message is not ours.
    if (isTimeoutError(error) || isTransientNetworkError(error)) {
      throw error;
    }
    throw new Error('The Sage API response could not be read.');
  }
  const { bytes, exceeded } = read;
  if (exceeded) {
    throw new Error(`Sage API response exceeds the ${maxBytes} byte limit (SAGE_MAX_RESPONSE_BYTES).`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function assertSafeUrl(value: string, name: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a valid URL.`);
  }
  if (parsed.username || parsed.password || value.includes('?') || value.includes('#')) {
    throw new ConfigError(`${name} must not contain credentials, a query string or a fragment.`);
  }
  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return;
  }
  if (parsed.protocol !== 'https:') {
    // The scheme is not quoted: it is part of a configuration value.
    throw new ConfigError(`Refusing to send a token over a scheme other than https:// (${name}). Loopback http:// is allowed for local mocks.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (allowCustomHost || UPSTREAM_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))) {
    return;
  }
  // The host is not quoted: it is a configuration value.
  throw new ConfigError(
    `Refusing to send a token to that host: ${name} must be on ${UPSTREAM_HOST_SUFFIXES.join(', ')}. ` +
      'Set SAGE_ALLOW_CUSTOM_BASE_URL=true to allow another host.',
  );
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
