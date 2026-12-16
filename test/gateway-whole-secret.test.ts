// What goes back to the caller is matched against whole secrets only (README, "Threat model"). The system's data is
// passed on as it came: a text that only shares some characters with the key is ordinary data, so nothing in it is
// replaced and nothing is withheld, and the answer is the same whatever the key of the instance. The whole key, in
// each of its forms, is still removed, and audit records still have every piece of it redacted.
import { describe, expect, it } from 'vitest';
import { FRAGMENT_LENGTH, redactDeep, SecretRedactor } from '../src/errors.js';
import { createSageGateway } from '../src/gateway.js';
import { BASE, iid, testGateway } from './helpers.js';

/** Vendor-like keys that our own texts share nothing with. The second has a quote, a backslash and a slash. */
const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';
const OTHER_KEY = 'Hd3Lc8yRn4TbWm9Kv2Xp7qZUeQ1sGf6J';
const ODD_KEY = 'Zq7"pX2\\vK9/mWb4+TnR8=yLc3';
const MARKER = '‹redacted›';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function gatewayFor(apiKey: string, body: unknown, records?: unknown[]) {
  return testGateway({
    apiKey,
    baseUrl: BASE,
    maxAttempts: 1,
    fetchImpl: async () => json(body),
    policy: { enableWrites: true, ...(records ? { audit: record => void records.push(record) } : {}) },
  });
}

/** Every piece of FRAGMENT_LENGTH characters of a value. */
function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + FRAGMENT_LENGTH <= value.length; i += 1) out.push(value.slice(i, i + FRAGMENT_LENGTH));
  return out;
}

describe('an answer that holds a piece of the key', () => {
  it('is passed on unchanged, as data and as text', async () => {
    const body = {
      id: 'i1',
      name: `${KEY.slice(0, 6)} ${KEY.slice(5, 17)} ${KEY.slice(0, -1)}`,
      [KEY.slice(3, 9)]: KEY.slice(10, 16),
      lines: pieces(KEY),
    };
    const result = await gatewayFor(KEY, body).callTool('get_contact', { contactId: iid('i1') });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(body);
    expect(result.content[0]?.text.endsWith(JSON.stringify(body))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it('is the same answer whatever the key of the instance', async () => {
    // Many short values that share five characters with the key; one of them shares six.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const values = [...alphabet].map(next => `${KEY.slice(0, 5)}${next}`);
    expect(values.filter(value => KEY.includes(value))).toHaveLength(1);
    const body = { id: 'i1', name: values.join(' '), values };
    const result = await gatewayFor(KEY, body).callTool('get_contact', { contactId: iid('i1') });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(body);
    expect(result).toEqual(await gatewayFor(OTHER_KEY, body).callTool('get_contact', { contactId: iid('i1') }));
  });

  it('is not changed in an error text either: an unknown tool and an unknown field are named as they came', async () => {
    const piece = KEY.slice(4, 12);
    for (const call of [
      (gw: ReturnType<typeof gatewayFor>) => gw.callTool(`get_item_${piece}`, {}),
      (gw: ReturnType<typeof gatewayFor>) => gw.callTool('get_contact', { contactId: iid('i1'), [piece]: 1 }),
    ]) {
      const result = await call(gatewayFor(KEY, {}));
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(result).toEqual(await call(gatewayFor(OTHER_KEY, {})));
    }
  });
});

describe('the whole key', () => {
  it('is still removed in each of its forms, from values, keys and texts', async () => {
    for (const key of [KEY, ODD_KEY]) {
      const encoded = encodeURIComponent(key);
      const escaped = JSON.stringify(key).slice(1, -1);
      const body = {
        raw: `before ${key} after`,
        url: `https://shop.example/?k=${encoded}`,
        json: JSON.stringify({ k: key }),
        [key]: 1,
        deeper: [{ value: key }],
      };
      const result = await gatewayFor(key, body).callTool('get_contact', { contactId: iid('i1') });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        raw: `before ${MARKER} after`,
        url: `https://shop.example/?k=${MARKER}`,
        json: `{"k":"${MARKER}"}`,
        [MARKER]: 1,
        deeper: [{ value: MARKER }],
      });
      const serialised = JSON.stringify(result);
      for (const form of [key, encoded, escaped]) expect(serialised).not.toContain(form);
    }
  });

  it('is still removed from an error text', async () => {
    const result = await gatewayFor(KEY, {}).callTool(`get_item ${KEY}`, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(MARKER);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe('audit records', () => {
  it('still have every piece of the key redacted: they never go back to the caller', async () => {
    const records: unknown[] = [];
    const piece = KEY.slice(4, 12);
    const gw = gatewayFor(KEY, { id: 'i1' }, records);
    await gw.callTool('get_contact', { contactId: iid('i1') }, { caller: `person ${piece}`, requestId: 'r1' });
    await gw.callTool(`get_item_${piece}`, {}, { caller: 'person-1', requestId: 'r2' });
    expect(records.length).toBeGreaterThan(2);
    const written = JSON.stringify(records);
    expect(written).toContain(MARKER);
    expect(pieces(KEY).filter(part => written.includes(part))).toEqual([]);
  });
});

describe('SecretRedactor', () => {
  it('matches and redacts whole secrets only; forRecords also takes every piece', () => {
    const redactor = new SecretRedactor().addSecret(KEY);
    const piece = KEY.slice(0, 12);
    expect(redactor.matches(piece)).toBe(false);
    expect(redactor.redact(`a ${piece} b`)).toBe(`a ${piece} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor)).toEqual({ [piece]: [piece] });
    expect(redactor.matches(`a ${KEY} b`)).toBe(true);
    expect(redactor.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);

    expect(redactor.forRecords.matches(piece)).toBe(true);
    expect(redactor.forRecords.redact(`a ${piece} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.forRecords.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor.forRecords)).toEqual({ [MARKER]: [MARKER] });
  });

  it('replaces the longer of two secrets first, so one that contains another is removed whole', () => {
    const redactor = new SecretRedactor().addSecret(KEY.slice(0, 16)).addSecret(KEY);
    expect(redactor.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.redact(`a ${KEY.slice(0, 16)} b`)).toBe(`a ${MARKER} b`);
  });

  it('matches a derived value whole and never by piece, in records either', () => {
    // Base64 of a public id and the secret: its beginning is known to anyone who knows the id.
    const derived = Buffer.from(`public-client-id:${KEY}`).toString('base64');
    const redactor = new SecretRedactor().addSecret(KEY).addDerived(derived);
    expect(redactor.matches(derived)).toBe(true);
    expect(redactor.redact(`Basic ${derived}`)).toBe(`Basic ${MARKER}`);
    for (const view of [redactor, redactor.forRecords]) {
      for (const part of [derived.slice(0, 12), derived.slice(8, 30), derived.slice(-12)]) {
        expect(view.matches(part), part).toBe(false);
        expect(view.redact(`a ${part} b`), part).toBe(`a ${part} b`);
      }
    }
    // The secret itself is still taken by piece in records.
    expect(redactor.forRecords.matches(KEY.slice(0, 8))).toBe(true);
  });
});
