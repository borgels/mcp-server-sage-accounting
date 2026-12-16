/**
 * Values as Sage Accounting writes them, and the conventions of the answers in a fixed form:
 * - amounts are decimal strings with two decimals ("1840.00"), next to an ISO 4217 code; sums are made in whole
 *   minor units (pence), never in floating point, and never rounded silently;
 * - dates are ISO 8601 (YYYY-MM-DD); `null` is a value Sage did not give;
 * - ids are Sage's own 32-character hex ids, as strings.
 */

/** A Sage record id: 32 hexadecimal characters. */
export const SAGE_ID = /^[0-9a-f]{32}$/i;

export function isSageId(value: unknown): value is string {
  return typeof value === 'string' && SAGE_ID.test(value);
}

/** A business id (X-Business): a Sage id. */
export const isBusinessId = isSageId;

/** A calendar date written YYYY-MM-DD that exists. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** The business's day: Sage Accounting serves the UK and Ireland, both on London time. */
const LONDON_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Today's date in the UK and Ireland (Europe/London), YYYY-MM-DD: just after midnight in London it is already tomorrow. */
export function today(now: number = Date.now()): string {
  return LONDON_DAY.format(new Date(now));
}

/** The date `days` days after `date` (before, when negative). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The date `months` months after `date`, kept within the month: 31 January plus one month is 28 or 29 February.
 */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = index - year * 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(d, last))).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * An amount as Sage gives it (a number such as 1840 or 1840.5, or a numeric text such as "804.39") in whole minor
 * units. Undefined for anything else. Sage's amounts have at most two decimals; a third decimal is rounded half away
 * from zero, as Sage rounds.
 */
export function toMinor(value: unknown): number | undefined {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    text = value.toFixed(6);
  } else if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) {
    text = value.trim();
  } else {
    return undefined;
  }
  const negative = text.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const padded = `${fraction}000`;
  let minor = Number(whole) * 100 + Number(padded.slice(0, 2));
  if (Number(padded[2]) >= 5) minor += 1;
  if (!Number.isSafeInteger(minor)) return undefined;
  return negative ? -minor : minor;
}

/** Minor units as a decimal string with two decimals: 184000 is "1840.00". */
export function fromMinor(minor: number): string {
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const text = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  return negative && abs !== 0 ? `-${text}` : text;
}

/** An amount from Sage as a decimal string with two decimals, or null when Sage gave none. */
export function money(value: unknown): string | null {
  const minor = toMinor(value);
  return minor === undefined ? null : fromMinor(minor);
}

/** A text field from Sage, or null. */
export function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** A date field from Sage (a date or a date-time), as YYYY-MM-DD, or null. */
export function date(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const head = value.slice(0, 10);
  return isIsoDate(head) ? head : null;
}

/** A link to another record (`{ id, displayed_as }`), as `{ id, name }`, or null. */
export function link(value: unknown): { id: string; name: string | null } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' ? { id: record.id, name: text(record.displayed_as) } : null;
}

/** The id of a linked record, or null. */
export function linkId(value: unknown): string | null {
  return link(value)?.id ?? null;
}

/** The nominal code in a ledger account's name as Sage shows it ("Sales Type A (4000)"), or null. */
export function codeInName(name: string | null): string | null {
  const match = name ? /\((\d{1,8})\)\s*$/.exec(name) : null;
  return match ? (match[1] as string) : null;
}

/** Financial settings, as far as the financial year is concerned. */
export interface FinancialYearSettings {
  /** The end of the current financial year (financial_settings.year_end_date). */
  readonly yearEnd: string;
  /** When the accounts start (financial_settings.accounts_start_date), or null. */
  readonly accountsStart: string | null;
}

export interface FinancialYear {
  readonly start: string;
  readonly end: string;
  /**
   * True when the year is taken to start when the accounts in Sage start (a short or long first year). Sage gives the
   * day the business started in Sage, not necessarily the start of its first accounting period.
   */
  readonly fromAccountsStart: boolean;
}

/** The longest first financial year: in the UK and Ireland a first accounting period can run to 18 months. */
export const LONGEST_FIRST_YEAR_MONTHS = 18;

/** A year end moved by whole months; a year end on the last day of a month stays on the last day (28/29 February). */
export function shiftYearEnd(end: string, months: number): string {
  const moved = addMonths(end, months);
  return isMonthEnd(end) ? monthEnd(moved) : moved;
}

function isMonthEnd(day: string): boolean {
  return addDays(day, 1).slice(8, 10) === '01';
}

function monthEnd(day: string): string {
  return addDays(addMonths(`${day.slice(0, 8)}01`, 1), -1);
}

/**
 * The financial year that ends on `end`. A year runs twelve months back from its end, unless the accounts start
 * inside that year (a short first year) or start before it but no more than 18 months before the end (a long first
 * year): then it starts when the accounts start, and says so. Never the calendar year.
 */
export function yearEndingOn(end: string, accountsStart: string | null): FinancialYear {
  const twelve = addDays(shiftYearEnd(end, -12), 1);
  if (accountsStart && isIsoDate(accountsStart) && accountsStart <= end && accountsStart !== twelve) {
    const earliestLong = addDays(shiftYearEnd(end, -LONGEST_FIRST_YEAR_MONTHS), 1);
    if (accountsStart >= earliestLong) return { start: accountsStart, end, fromAccountsStart: true };
  }
  return { start: twelve, end, fromAccountsStart: false };
}

/**
 * The financial year that holds `day`, counted from the year ending on the business's year end: later years run
 * twelve months each, earlier ones as yearEndingOn says. Undefined for a day before the accounts start.
 */
export function financialYearOf(day: string, settings: FinancialYearSettings): FinancialYear | undefined {
  if (settings.accountsStart && day < settings.accountsStart) return undefined;
  let year = yearEndingOn(settings.yearEnd, settings.accountsStart);
  for (let guard = 0; guard < 200 && day > year.end; guard += 1) {
    year = { start: addDays(year.end, 1), end: shiftYearEnd(year.end, 12), fromAccountsStart: false };
  }
  for (let guard = 0; guard < 200 && day < year.start; guard += 1) {
    year = yearEndingOn(addDays(year.start, -1), settings.accountsStart);
  }
  return day >= year.start && day <= year.end ? year : undefined;
}

/** The current financial year: the one that holds today (Sage's year end may already be past). */
export function currentFinancialYear(settings: FinancialYearSettings, now: number = Date.now()): FinancialYear {
  return financialYearOf(today(now), settings) ?? yearEndingOn(settings.yearEnd, settings.accountsStart);
}

/** The financial year before the current one; null when the current one is the first (the accounts start in it). */
export function previousFinancialYear(settings: FinancialYearSettings, now: number = Date.now()): FinancialYear | null {
  const current = currentFinancialYear(settings, now);
  if (settings.accountsStart && current.start <= settings.accountsStart) return null;
  return yearEndingOn(addDays(current.start, -1), settings.accountsStart);
}
