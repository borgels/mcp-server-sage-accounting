/**
 * Errors and redaction.
 *
 * The rule: no text the upstream API controls ever reaches a host, a result
 * or an audit record through an error. An HTTP error carries the status, our
 * own hint for it, and a parsed Retry-After; never the response body, the
 * vendor's error code or message, or a redirect's Location. Upstream text can
 * quote the request, personal data, or part of the key, and no redactor
 * recognises every fragment.
 *
 * Redaction is the second line: every instance redacts its key (the exact
 * value and its URL- and JSON-encoded forms) from everything it returns,
 * always on structured values before they are serialised, and before
 * anything is cut short.
 *
 * What goes back to the caller (a result, its data, an error text) is matched
 * against whole secrets only: the system's data is passed on as it came, and
 * a text that only shares some characters with a secret is ordinary data.
 * Pieces of FRAGMENT_LENGTH characters are redacted only in what never goes
 * back to the caller: audit records, log lines and construction errors
 * (SecretRedactor.forRecords).
 */

/** Configured secrets shorter than this are not redacted by value (too likely to hit normal text). */
export const MIN_SECRET_LENGTH = 8;
/**
 * In audit records, log lines and construction errors (SecretRedactor.forRecords), any piece of a secret this long or
 * longer is redacted. Never in what goes back to the caller.
 */
export const FRAGMENT_LENGTH = 6;
/** Values nested deeper than this are replaced by redactDeep, never passed on. */
export const MAX_REDACT_DEPTH = 64;
/**
 * What a redacted value is replaced by. Its brackets are not ASCII, so it cannot be a piece of a key typed or
 * issued as ASCII; a key that contains it or shares a FRAGMENT_LENGTH piece with it is refused (overlapsMarker).
 */
export const REDACTION_MARKER = '‹redacted›';

/** Whether a secret could survive its own redaction: it contains the marker, or shares a piece with it. */
export function overlapsMarker(value: string): boolean {
  if (value.includes(REDACTION_MARKER)) {
    return true;
  }
  for (let i = 0; i + FRAGMENT_LENGTH <= REDACTION_MARKER.length; i += 1) {
    if (value.includes(REDACTION_MARKER.slice(i, i + FRAGMENT_LENGTH))) {
      return true;
    }
  }
  return false;
}

/** Matches `<name>: <value>`, `<name>=<value>` and `"<name>": "<value>"` for one header (case-insensitive). */
function headerPattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`["']?${escaped}["']?\s*[:=]\s*["']?[^"',\s}]+`, 'gi');
}

/** Patterns that are always applied: credential-shaped key/value pairs. They hold no secret values. */
const BASE_PATTERNS: readonly RegExp[] = [
  headerPattern('x-api-key'),
  // Any scheme word (Bearer, Basic, Token, ...) followed by the credentials.
  /["']?authorization["']?\s*[:=]\s*["']?(?:[a-z][\w-]*\s+)?[^"',\s}]+/gi,
  /(SAGE_CLIENT_SECRET|SAGE_REFRESH_TOKEN|client_secret|refresh_token|access_token)["']?\s*[:=]\s*["']?[^"',\s}]+/gi,
];

/** What redaction and the sink check need of a redactor: a SecretRedactor, or its `forRecords` view. */
export interface Redactor {
  redact(value: string): string;
  matches(text: string): boolean;
}

/**
 * Redacts the secrets of one client, and so of one gateway or server
 * instance: the exact values (raw, URL-encoded and JSON-escaped) and the
 * values of named credential headers. Each instance owns its redactor, so a
 * host that runs several tenants in one process never mixes their keys, and a
 * tenant's key is released with its instance. There is no process-wide
 * registry.
 *
 * `redact` and `matches` look for whole secrets only, and are what every
 * result and error text passes through. `forRecords` also redacts every piece
 * of FRAGMENT_LENGTH characters of a secret; it is only for what never goes
 * back to the caller (audit records, log lines, construction errors).
 */
/**
 * The URL-encoded form of a value. encodeURIComponent throws on a lone
 * surrogate (text that is not valid UTF-16); such a value is encoded as its
 * well-formed copy instead, so registering a secret never throws.
 */
function uriForm(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return encodeURIComponent(value.replace(/[\uD800-\uDFFF]/g, '\uFFFD'));
  }
}

export class SecretRedactor implements Redactor {
  /** Each value added, and whether its pieces are redacted in records (false for a derived value). */
  private readonly values = new Map<string, boolean>();
  private readonly secrets = new Set<string>();
  /** The secrets, longest first, so that a secret that contains another is replaced whole. */
  private ordered: string[] = [];
  private readonly fragments = new Set<string>();
  private readonly patterns: RegExp[] = [...BASE_PATTERNS];

  /**
   * For audit records, log lines and construction errors only: whole secrets and every piece of FRAGMENT_LENGTH
   * characters of one. Never for anything that goes back to the caller.
   */
  readonly forRecords: Redactor = {
    redact: value => applyPatterns(this.redactFragments(this.redactWhole(value)), this.patterns),
    matches: text => this.matches(text) || this.matchesFragment(text),
  };

  /** Redact this value. Values shorter than MIN_SECRET_LENGTH are ignored. */
  addSecret(value: string | undefined): this {
    return this.add(value, true);
  }

  /**
   * Redact a value derived from a secret and something that is not secret (base64 of `id:secret`, say). Its
   * beginning is known to others, so it is only ever matched whole: no piece of it is redacted, in records either.
   */
  addDerived(value: string | undefined): this {
    return this.add(value, false);
  }

  private add(value: string | undefined, pieces: boolean): this {
    if (!value || value.length < MIN_SECRET_LENGTH) {
      return this;
    }
    // A value added both ways keeps its pieces.
    this.values.set(value, pieces || this.values.get(value) === true);
    for (const form of new Set([value, uriForm(value), JSON.stringify(value).slice(1, -1)])) {
      this.secrets.add(form);
      if (!pieces) continue;
      for (let i = 0; i + FRAGMENT_LENGTH <= form.length; i += 1) {
        this.fragments.add(form.slice(i, i + FRAGMENT_LENGTH));
      }
    }
    this.ordered = [...this.secrets].sort((a, b) => b.length - a.length);
    return this;
  }

  /**
   * Stop redacting a value that is no longer a secret of this instance (an
   * access token that was replaced). The other secrets stay, each as it was
   * added (a derived value as derived).
   */
  removeSecret(value: string): this {
    if (!this.values.delete(value)) return this;
    const remaining = [...this.values];
    this.values.clear();
    this.secrets.clear();
    this.fragments.clear();
    this.ordered = [];
    for (const [secret, pieces] of remaining) this.add(secret, pieces);
    return this;
  }

  /** Redact the value of this header wherever it appears as `<name>: <value>` or `<name>=<value>`. */
  addHeader(name: string): this {
    const pattern = headerPattern(name);
    if (!this.patterns.some(existing => existing.source === pattern.source)) {
      this.patterns.push(pattern);
    }
    return this;
  }

  /** Whether this exact value is one of this instance's secrets. */
  hasSecret(value: string): boolean {
    return this.secrets.has(value);
  }

  /** Whether the text contains one of the secrets whole, in any of its forms. */
  matches(text: string): boolean {
    for (const secret of this.ordered) {
      if (text.includes(secret)) return true;
    }
    return false;
  }

  /** Every whole secret, in any of its forms, and every credential header value becomes ‹redacted›. */
  redact(value: string): string {
    return applyPatterns(this.redactWhole(value), this.patterns);
  }

  private redactWhole(value: string): string {
    let result = value;
    for (const secret of this.ordered) {
      result = result.split(secret).join('‹redacted›');
    }
    return result;
  }

  private matchesFragment(text: string): boolean {
    if (this.fragments.size === 0) return false;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) return true;
    }
    return false;
  }

  /** Every run of text covered by a FRAGMENT_LENGTH-character piece of a secret becomes one ‹redacted›. */
  private redactFragments(text: string): string {
    if (this.fragments.size === 0 || text.length < FRAGMENT_LENGTH) {
      return text;
    }
    let covered: Uint8Array | undefined;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) {
        covered ??= new Uint8Array(text.length);
        covered.fill(1, i, i + FRAGMENT_LENGTH);
      }
    }
    if (!covered) {
      return text;
    }
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (covered[i]) {
        out += '‹redacted›';
        while (i < text.length && covered[i]) i += 1;
      } else {
        out += text[i];
        i += 1;
      }
    }
    return out;
  }
}

function applyPatterns(value: string, patterns: readonly RegExp[]): string {
  return patterns.reduce(
    (current, pattern) =>
      current.replace(pattern, match => {
        // Split at the first separator only: the value may itself contain `:` or `=`.
        const [, key = 'secret', separator = ':'] = /^(.*?)\s*([:=])/.exec(match) ?? [];
        return `${key.trim()}${separator} ‹redacted›`;
      }),
    value,
  );
}

/** Our own guidance per HTTP status, from Sage's documented response codes. */
const STATUS_HINTS: Record<number, string> = {
  401: 'Sage did not accept the access: it may have been withdrawn, the business may have no active subscription, or the user may no longer have access to the business. The person connects Sage again.',
  403: 'The Sage user has no access to this in Sage itself (their own user access is read only or limited). Retrying will not help; the business owner or a system manager can change the user access in Sage.',
  404: 'Not found in this business, or the user has no access to it. Check the ids.',
  409: 'Sage refused the change because the record changed or is in use. Read it again and retry.',
  422: 'Sage did not accept the values. Check the ids, dates, amounts and required fields, and that the contact is of the right type (customer or supplier).',
  429: 'Sage is throttling requests. Wait and retry later.',
  500: 'Sage had an internal error. A change may or may not have been made: read it back before repeating it.',
};

/**
 * Sage's own error codes (`$dataCode`) that this server recognises: a fixed list we wrote down. Any other code is
 * dropped unread; the message and source of Sage's error are never kept.
 */
export const SAGE_ERROR_CODES = [
  'MultiUserAccessDenied',
  'AccessTokenExpiredError',
  'AuthorizationFailure',
  'IdempotencyResourceMismatch',
  'RecordInvalid',
  'RecordNotFound',
  'PathNotFound',
  'MethodNotAllowed',
] as const;
export type SageErrorCode = (typeof SAGE_ERROR_CODES)[number];

const CODE_HINTS: Record<SageErrorCode, string> = {
  MultiUserAccessDenied:
    "Sage's own user access does not allow this (MultiUserAccessDenied): the user's access in Sage is read only, restricted or has no access to this area. The business owner or a system manager can change it in Sage.",
  AccessTokenExpiredError: 'The access had expired (AccessTokenExpiredError).',
  AuthorizationFailure: 'Sage refused the access (AuthorizationFailure): often the business has no active subscription.',
  IdempotencyResourceMismatch: 'The idempotency id was used before for another kind of record (IdempotencyResourceMismatch).',
  RecordInvalid: 'Sage found the record invalid (RecordInvalid).',
  RecordNotFound: 'Sage did not find the record (RecordNotFound).',
  PathNotFound: 'Sage does not have that address (PathNotFound).',
  MethodNotAllowed: 'Sage does not allow that kind of request there (MethodNotAllowed).',
};

/**
 * The field names this server sends to Sage: a fixed list we wrote down. Sage's `$source` of an error is named in our
 * text only when every part of it (dotted, numbers allowed between) is on this list.
 */
const SAGE_FIELD_NAMES: ReadonlySet<string> = new Set([
  'contact_id', 'contact', 'date', 'due_date', 'expiry_date', 'reference', 'vendor_reference', 'notes', 'status_id', 'status',
  'invoice_lines', 'quote_lines', 'estimate_lines', 'credit_note_lines', 'line_items', 'description', 'quantity', 'unit_price',
  'ledger_account_id', 'ledger_account', 'tax_rate_id', 'tax_rate', 'net_amount', 'tax_amount', 'total_amount', 'discount_amount',
  'product_id', 'service_id', 'name', 'contact_type_ids', 'credit_days', 'credit_limit', 'tax_number', 'currency_id',
  'main_address', 'address_line_1', 'address_line_2', 'city', 'postal_code', 'region', 'country_id', 'main_contact_person',
  'email', 'telephone', 'transaction_type_id', 'bank_account_id', 'allocated_artefacts', 'artefact_id', 'amount',
  'payment_method_id', 'journal_lines', 'debit', 'credit', 'details', 'include_on_tax_return', 'file', 'file_name',
  'mime_type', 'file_extension', 'file_size', 'attachment_context_id', 'attachment_context_type_id', 'item_code',
  'sales_prices', 'price', 'price_includes_tax', 'product_sales_price_type_id', 'cost_price', 'active',
  'sales_ledger_account_id', 'purchase_ledger_account_id', 'original_quote_estimate_id', 'original_invoice_id',
  'idempotency_id', 'total_quantity',
]);

/**
 * Sage messages we recognise, compared whole: each is replaced by our own sentence. Any other message is never read
 * into a text.
 */
const KNOWN_MESSAGES: ReadonlyMap<string, string> = new Map([
  ['Invoice Address is required.', 'The contact has no address, and Sage needs one on an invoice: add it with update_contact.'],
  ['You cannot add tax, your business is not registered for tax', 'The business is not registered for VAT in Sage, so lines take no tax rate.'],
]);

/** Our sentence for a Sage message on the fixed list, else undefined. */
export function knownSageMessage(value: unknown): string | undefined {
  return typeof value === 'string' ? KNOWN_MESSAGES.get(value.trim()) : undefined;
}

/** Sage's `$source` when every part of it is one of our field names, else undefined. */
export function sageErrorSource(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 120) return undefined;
  const parts = value.split('.');
  return parts.every(part => SAGE_FIELD_NAMES.has(part) || /^\d{1,4}$/.test(part)) ? value : undefined;
}

/** The code if it is on our fixed list, else undefined. */
export function sageErrorCode(value: unknown): SageErrorCode | undefined {
  return typeof value === 'string' && (SAGE_ERROR_CODES as readonly string[]).includes(value) ? (value as SageErrorCode) : undefined;
}

/**
 * An HTTP error from the upstream API. It keeps the status, the parsed
 * Retry-After and the vendor's request id (only in the form such ids have,
 * see requestIdFrom), nothing from the response body: the message is our own.
 */
/**
 * A change whose outcome is not known: it timed out, the connection broke after it was sent, or Sage answered 408 or
 * 5xx. It may have been carried out. When it carried an idempotency id, repeating the call with the same retry key
 * sends the same id, and Sage carries it out at most once.
 */
export class SageChangeUnknownError extends Error {
  readonly status?: number;
  readonly requestId?: string;
  readonly retryKey?: string;

  constructor(input: { reason: string; retryKey?: string; status?: number; requestId?: string }) {
    const retry = input.retryKey && /^[0-9a-f]{32}$/.test(input.retryKey) ? input.retryKey : undefined;
    super(
      `The change may have been carried out in Sage: ${input.reason} Check in Sage before repeating it` +
        (retry ? `, or repeat the same call with retryKey "${retry}": Sage then carries it out at most once (for 7 days).` : '.'),
    );
    this.name = 'SageChangeUnknownError';
    this.status = input.status;
    this.requestId = vendorRequestId(input.requestId);
    this.retryKey = retry;
  }
}

export class SageHttpError extends Error {
  readonly status: number;
  readonly url: string;
  /** Seconds to wait, parsed from Retry-After; undefined when absent or malformed. */
  readonly retryAfter?: string;
  /** The vendor's own id for the request, when a response header gives one as a UUID or hex id. */
  readonly requestId?: string;

  /** Sage's own error code, when it is on our fixed list (SAGE_ERROR_CODES). */
  readonly code?: SageErrorCode;
  /** The field Sage named, when it is one of ours (sageErrorSource). */
  readonly source?: string;

  constructor(input: { status: number; url: string; retryAfter?: string; requestId?: string; code?: SageErrorCode; source?: string; known?: string }) {
    super(httpErrorMessage(input.status, input.retryAfter, input.code, sageErrorSource(input.source), input.known));
    this.name = 'SageHttpError';
    this.code = sageErrorCode(input.code);
    this.source = sageErrorSource(input.source);
    this.status = input.status;
    this.url = describeUrl(input.url);
    const retryMs = parseRetryAfterMs(input.retryAfter);
    this.retryAfter = retryMs === undefined ? undefined : String(Math.ceil(retryMs / 1000));
    this.requestId = vendorRequestId(input.requestId);
  }
}

/**
 * Response headers that carry the vendor's own id for a request, most specific first. Add the vendor's documented
 * header in front when it has one.
 */
export const REQUEST_ID_HEADERS: readonly string[] = [
  'x-request-id',
  'request-id',
  'x-correlation-id',
  'correlation-id',
  'x-ms-request-id',
  'x-amzn-requestid',
];

/**
 * A hex id: one run of hex digits, or groups of at least four hex digits joined by single hyphens (a UUID is one),
 * 8 to 64 characters in all. A name, a sentence or an e-mail address never fits.
 */
const REQUEST_ID_FORM = /^[0-9A-Fa-f]{4,}(?:-[0-9A-Fa-f]{4,})*$/;
/** Six digits and four more: the shape of a Danish personal number. An id that holds it is dropped. */
const PERSONAL_NUMBER_SHAPE = /\d{6}-?\d{4}/;

/**
 * The vendor's request id, only in the form such ids have (a UUID or a hex id of 8 to 64 characters), or
 * undefined. Anything else, and an id that holds the shape of a personal number, is dropped: the value comes from
 * the vendor and is kept only when it cannot be text.
 */
export function vendorRequestId(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return id.length >= 8 && id.length <= 64 && REQUEST_ID_FORM.test(id) && !PERSONAL_NUMBER_SHAPE.test(id) ? id : undefined;
}

/** The vendor's request id from the first of REQUEST_ID_HEADERS a response has in the right form, or undefined. */
export function requestIdFrom(headers: Headers, names: readonly string[] = REQUEST_ID_HEADERS): string | undefined {
  for (const name of names) {
    const id = vendorRequestId(headers.get(name));
    if (id !== undefined) return id;
  }
  return undefined;
}

/**
 * Metadata about a failed call, for a host that counts failures: the HTTP status the upstream API answered with
 * and its request id. Never the response body, the vendor's error code or message, or the input.
 */
export interface FailureMetadata {
  /** The HTTP status of the upstream API's answer (100-599). */
  httpStatus: number;
  /** The vendor's own id for the request, as a UUID or hex id only. */
  requestId?: string;
}

/**
 * A redirect the upstream API answered with, refused by the client. The message is our own (method and status,
 * never the Location, which is the vendor's text); the status and request id are kept for failureMetadata.
 */
export class UpstreamRedirectError extends Error {
  readonly status: number;
  /** The vendor's own id for the request, when a response header gives one as a UUID or hex id. */
  readonly requestId?: string;

  constructor(message: string, input: { status: number; requestId?: string }) {
    super(message);
    this.name = 'UpstreamRedirectError';
    this.status = input.status;
    this.requestId = vendorRequestId(input.requestId);
  }
}

/**
 * The token endpoint refused the refresh token (HTTP 400 or 401: invalid_grant, invalid_client). Our own text only:
 * the token service's answer is never read.
 */
export class SageTokenError extends Error {
  readonly status: number;
  /** The token service's own id for the request, when a response header gives one as a UUID or hex id. */
  readonly requestId?: string;
  constructor(status: number, requestId?: string) {
    super(
      `Sage refused the app's access (HTTP ${status}). The consent may have been withdrawn, or the refresh token has ` +
        'expired (31 days unused) or was already used; the person connects Sage again.',
    );
    this.name = 'SageTokenError';
    this.status = status;
    this.requestId = vendorRequestId(requestId);
  }
}

/**
 * The failure metadata of an error: an HTTP error from the upstream API, or a redirect it answered with that was
 * refused, gives its status and request id.
 */
export function failureMetadata(error: unknown): FailureMetadata | undefined {
  if (!(error instanceof SageHttpError) && !(error instanceof UpstreamRedirectError) && !(error instanceof SageTokenError) && !(error instanceof SageChangeUnknownError)) return undefined;
  const status = error.status;
  if (status === undefined) return undefined;
  if (!Number.isInteger(status) || status < 100 || status > 599) return undefined;
  const requestId = vendorRequestId(error.requestId);
  return requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId };
}

/** The whole text of an HTTP error: status, our hint, and a parsed Retry-After in seconds. */
export function httpErrorMessage(status: number, retryAfter?: string, code?: SageErrorCode, source?: string, knownMessage?: string): string {
  const retryMs = parseRetryAfterMs(retryAfter);
  const known = sageErrorCode(code);
  const field = sageErrorSource(source);
  // Only a sentence of ours from KNOWN_MESSAGES: anything else is dropped.
  const sentence = knownMessage !== undefined && [...KNOWN_MESSAGES.values()].includes(knownMessage) ? knownMessage : undefined;
  return [
    `Sage API request failed with HTTP ${status}`,
    known ? CODE_HINTS[known] : undefined,
    sentence,
    field ? `Sage did not accept the value of ${field}.` : undefined,
    Object.hasOwn(STATUS_HINTS, status) ? STATUS_HINTS[status] : undefined,
    retryMs === undefined ? undefined : `retry-after=${Math.ceil(retryMs / 1000)}s`,
  ]
    .filter(Boolean)
    .join(' | ');
}

export function formatUnknownError(error: unknown, redactor?: Redactor): string {
  if (error instanceof Error) {
    return redactSecrets(error.message, redactor);
  }
  return redactSecrets(String(error), redactor);
}

/**
 * Redact with an instance's redactor. Without one, only the credential-shaped
 * patterns are applied: no secret values are known outside an instance.
 */
export function redactSecrets(value: string, redactor?: Redactor): string {
  return redactor ? redactor.redact(value) : applyPatterns(value, BASE_PATTERNS);
}

/** Origin and path of a URL, without query string or fragment (which may carry signatures). */
export function describeUrl(url: string | URL): string {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid URL]';
  }
}

/**
 * Copy of a JSON-like value with every string, object keys included, passed
 * through redactSecrets, and every number, boolean or bigint whose string form
 * would be redacted replaced by the string "‹redacted›" (so the copy still
 * serialises to valid JSON). Redact a value with this before it is serialised:
 * a serialised secret is escaped, and the escaped form is easy to miss.
 * Anything nested deeper than MAX_REDACT_DEPTH is replaced, never passed on,
 * so a deep value cannot exhaust the stack when the copy is serialised.
 */
export function redactDeep(value: unknown, redactor?: Redactor, depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) {
    return '[nested too deep]';
  }
  if (typeof value === 'string') {
    return redactSecrets(value, redactor);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    const text = String(value);
    if (redactSecrets(text, redactor) !== text) return '‹redacted›';
    return typeof value === 'bigint' ? text : value;
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const json = (value as { toJSON?: unknown }).toJSON;
  if (typeof json === 'function') {
    // A Date and the like: redact what JSON.stringify would write.
    return redactDeep(json.call(value), redactor, depth + 1);
  }
  if (Array.isArray(value)) {
    return value.map(entry => redactDeep(entry, redactor, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactSecrets(key, redactor),
      redactDeep(entry, redactor, depth + 1),
    ]),
  );
}

/**
 * Text for a failure kept inside a result that is otherwise returned (one
 * part of a combined read that could not be fetched): the HTTP status, or a
 * fixed text. Never the error's own message.
 */
export function nestedFailureText(error: unknown): string {
  if (error instanceof SageHttpError) {
    return `Sage API request failed with HTTP ${error.status}`;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'Sage API request timed out.';
  }
  return 'Sage API request failed.';
}

/** Keys whose value is a failure context: anything inside that carries an error or a message is a failure. */
const FAILURE_CONTEXTS = new Set(['failures', 'failure', 'errors', 'error', 'metadata', 'warnings', 'amount']);
/** Fields that make an object in a failure context a failure. */
const FAILURE_FIELDS = ['error', 'errors', 'failures', 'warnings', 'message', 'detail', 'description'];
/** Failure lists: every element in one is a failure, whatever its fields. */
const FAILURE_LISTS = new Set(['failures', 'failure', 'errors', 'error', 'warnings']);

/** One element of a failure list, reduced to a numeric status (when it has one) and our own text. */
function failureEntry(value: unknown): { status?: number; message: string } {
  const status =
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? { status, message: `Sage API request failed with HTTP ${status}` }
    : { message: 'Sage API request failed.' };
}

/** A failure list: every element (an object with any fields, a text, a list) becomes a failureEntry. */
function failureList(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  return Array.isArray(value) ? value.map(failureEntry) : failureEntry(value);
}

/**
 * Copy of a successful body with every failure reported inside it reduced to
 * its HTTP status and our own text.
 *
 * - Every element of a failure list (`failures`, `failure`, `errors`,
 *   `error`, `warnings`), at any depth, becomes `{ status?, message }`: a
 *   numeric status is kept, and every other field, whatever its name, is
 *   dropped. Nothing below a failure list is kept.
 * - Elsewhere a failure is an object with a numeric `status` of 400 or
 *   more, an object with an `error` field, or an object in a failure
 *   context (`metadata`, `amount` and the like, also through wrappers such
 *   as `data` below them) with any of `error`, `errors`, `failures`,
 *   `warnings`, `message`, `detail` or `description`. It becomes
 *   `{ status?, error }` with our own text.
 *
 * A text outside a failure list, an amount among them, is kept.
 * Depth-limited.
 */
export function nestedFailuresAsStatus(value: unknown, depth = 0, context = false): unknown {
  if (depth > 64) {
    return '[nested too deep]';
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(entry => nestedFailuresAsStatus(entry, depth + 1, context));
  }
  const record = value as Record<string, unknown>;
  const status = record.status;
  const failedStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
  const present = (field: string) => Object.hasOwn(record, field) && record[field] !== null && record[field] !== undefined;
  if (failedStatus || present('error') || (context && FAILURE_FIELDS.some(present))) {
    return failedStatus
      ? { status, error: `Sage API request failed with HTTP ${status}` }
      : { error: 'Sage API request failed.' };
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [
      key,
      FAILURE_LISTS.has(key)
        ? failureList(entry)
        : // A failure context holds through wrappers such as `data` below it.
          nestedFailuresAsStatus(entry, depth + 1, context || FAILURE_CONTEXTS.has(key)),
    ]),
  );
}

/** IMF-fixdate, the HTTP date format used by Retry-After. */
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Parse a Retry-After header (delay in seconds or an HTTP date) into
 * milliseconds from `now`. Returns undefined when absent, malformed, zero or
 * in the past, so callers fall back to their own backoff.
 */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return ms > 0 && Number.isSafeInteger(ms) ? ms : undefined;
  }
  if (!HTTP_DATE.test(trimmed)) {
    return undefined;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date) || date <= now) {
    return undefined;
  }
  return date - now;
}
