// Act as a person (src/act-as.ts): the host's verified person reaches the handler through the call scope; a change is
// made only when the connection's Sage login is that person's (GET /user), a refusal comes back as `actAsRefused` with a fixed text, a malformed person refuses the call before anything is sent, and the
// email is never written to the audit or put in a result.
import { describe, expect, it } from 'vitest';
import { ActAsRefusedError, normaliseActAs } from '../src/act-as.js';
import { currentActAs } from '../src/sage/policy.js';
import { BASE, iid, testGateway } from './helpers.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';
const EMAIL = 'Mette.Hansen@Demobyg.example';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * A gateway whose upstream records the person in scope at each request. Sage's /user answers with the person's own
 * email (the connection is theirs), with another (`not_permitted`) or with none (`no_user`).
 */
function gateway(refuse?: ActAsRefusedError) {
  const seen: Array<string | undefined> = [];
  const records: Array<Record<string, unknown>> = [];
  const fetchImpl = async (input: unknown) => {
    const person = currentActAs()?.email;
    seen.push(person);
    if (String(input).endsWith('/user')) {
      if (refuse?.refusal === 'no_user') return json({ id: 'u1' });
      if (refuse?.refusal === 'not_permitted') return json({ id: 'u1', email: 'someone.else@demobyg.example' });
      return json({ id: 'u1', email: person?.toUpperCase() });
    }
    return json({ id: iid('i1'), name: 'n' });
  };
  const gw = testGateway({
    apiKey: KEY,
    baseUrl: BASE,
    fetchImpl,
    maxAttempts: 1,
    policy: { enableWrites: true, audit: record => void records.push({ ...record }) },
  });
  return { gw, seen, records };
}

describe('normaliseActAs', () => {
  it('takes a verified email, lowercased and trimmed, with an optional name', () => {
    expect(normaliseActAs(undefined)).toBeUndefined();
    expect(normaliseActAs({ email: `  ${EMAIL} ` })).toEqual({ email: EMAIL.toLowerCase() });
    expect(normaliseActAs({ email: EMAIL, name: ' Mette Hansen ' })).toEqual({ email: EMAIL.toLowerCase(), name: 'Mette Hansen' });
  });

  it('refuses anything that is not one', () => {
    for (const value of [{ email: 'a..b@sage.test' }, { email: '.a@sage.test' }, { email: 'a.@sage.test' }, { email: `${'a'.repeat(65)}@sage.test` }, null, 'x@y.dk', { email: 'no-at-sign' }, { email: 'a\u0000b@sage.test' }, { email: 'a b@sage.test' }, { email: EMAIL, name: null }, { email: 'a@b' }, { email: 7 }, { email: EMAIL, name: '' }, { email: EMAIL, name: 'a\nb' }, [EMAIL]]) {
      expect(() => normaliseActAs(value), JSON.stringify(value)).toThrow(ActAsRefusedError);
    }
  });
});

describe('a gateway call with actAs', () => {
  it('gives the handler the person through the call scope, and only for that call', async () => {
    const { gw, seen } = gateway();
    expect((await gw.callTool('create_customer', { name: 'n' }, { caller: 'p1', actAs: { email: EMAIL } })).isError).toBeUndefined();
    expect((await gw.callTool('create_customer', { name: 'n' }, { caller: 'p1' })).isError).toBeUndefined();
    // The change with a person first reads Sage's /user (the connection must be the person's own), then posts.
    expect(seen).toEqual([EMAIL.toLowerCase(), EMAIL.toLowerCase(), undefined]);
  });

  it('answers a refusal from the handler with actAsRefused and a fixed text, never the email', async () => {
    for (const refusal of ['no_user', 'not_permitted'] as const) {
      const { gw } = gateway(new ActAsRefusedError(refusal));
      const result = await gw.callTool('create_customer', { name: 'n' }, { caller: 'p1', actAs: { email: EMAIL } });
      expect(result.isError).toBe(true);
      expect(result.actAsRefused).toBe(refusal);
      expect(JSON.stringify(result).toLowerCase()).not.toContain(EMAIL.toLowerCase());
    }
  });

  it('refuses a malformed person before anything is sent, null included', async () => {
    for (const actAs of [{ email: 'not an email' }, null, { email: 'a\u0000b@sage.test' }]) {
      const { gw, seen } = gateway();
      const result = await gw.callTool('create_customer', { name: 'n' }, { caller: 'p1', actAs: actAs as never });
      expect(result, JSON.stringify(actAs)).toMatchObject({ isError: true, actAsRefused: 'invalid' });
      expect(seen).toEqual([]);
    }
  });

  it('keeps the person of each call to that call when calls run at the same time', async () => {
    const { gw, seen } = gateway();
    await Promise.all([
      gw.callTool('create_customer', { name: 'a' }, { actAs: { email: 'a@demobyg.example' } }),
      gw.callTool('create_customer', { name: 'b' }, { actAs: { email: 'b@demobyg.example' } }),
      gw.callTool('create_customer', { name: 'c' }),
    ]);
    expect([...seen].sort()).toEqual(['a@demobyg.example', 'a@demobyg.example', 'b@demobyg.example', 'b@demobyg.example', undefined].sort());
  });

  it('never writes the email to the audit', async () => {
    const { gw, records } = gateway();
    await gw.callTool('get_contact', { contactId: iid('i1') }, { caller: 'p1', actAs: { email: EMAIL } });
    await gw.callTool('create_customer', { name: 'n' }, { caller: 'p1', actAs: { email: EMAIL } });
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records).toLowerCase()).not.toContain(EMAIL.toLowerCase());
  });

  it('keeps actAsRefused only on an error result', async () => {
    const { gw } = gateway();
    const result = await gw.callTool('get_contact', { contactId: iid('i1') }, { actAs: { email: EMAIL } });
    expect(result.isError).toBeUndefined();
    expect('actAsRefused' in result).toBe(false);
  });
});

describe('the refusal of a malformed person', () => {
  it('is the same fixed result whatever the key, also for a key that shares a piece with a field name', async () => {
    // A key the first filter admits that shares a piece with the result's field name actAsRefused, and one that
    // shares nothing: the refusal is our own text, and it reads the same for both.
    const results = [];
    for (const apiKey of ['Zq7pactAsRK9mWb4TnR8yLc3Hd', 'Zq7pX2vK9mWb4TnR8yLc3HdJ6f']) {
      const gw = testGateway({ apiKey, baseUrl: BASE, fetchImpl: async () => json({}), maxAttempts: 1, policy: { enableWrites: true } });
      const result = await gw.callTool('create_customer', { name: 'n' }, { actAs: null as never });
      expect(result.isError).toBe(true);
      expect(result.actAsRefused).toBe('invalid');
      expect(JSON.stringify(result)).not.toContain(apiKey);
      results.push(result);
    }
    expect(results[0]).toEqual(results[1]);
  });

  it('keeps dotted addresses that are valid', () => {
    expect(normaliseActAs({ email: 'mette.k.hansen@demobyg.example' })).toEqual({ email: 'mette.k.hansen@demobyg.example' });
  });
});
