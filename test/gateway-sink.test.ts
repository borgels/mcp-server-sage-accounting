// The sink check (README, "Threat model"): every output is checked in its final form. The tool list, audit records
// and construction errors hold no piece of 6 characters of the key; a result never holds the whole key (a result is
// matched against whole secrets only, see test/gateway-whole-secret.test.ts). The round-7 counterexamples and keys
// spliced from real outputs.
import { describe, expect, it } from 'vitest';
import { createSageGateway } from '../src/gateway.js';
import { visibleTexts } from '../src/key-admission.js';
import { BASE, iid, testGateway } from './helpers.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A vendor-like value that our texts do not share. */
const PLAIN = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';

function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
  return out;
}

/** The pieces of the key found in any text a host or a log could see. */
function leaked(key: string, outputs: unknown[]): string[] {
  const texts = outputs.flatMap(output => (typeof output === 'string' ? [output] : visibleTexts(output)));
  return pieces(key).filter(piece => texts.some(text => text.includes(piece)));
}

const upstream: typeof fetch = async input => {
  const path = (String(input).split('?')[0] ?? '').slice(BASE.length);
  if (path === `/contacts/${iid('i1')}`) return json({ id: 'i1', name: 'Item one', status: 'open', riskLevel: 'low' });
  if (path === '/contacts') return json({ id: iid('i2'), name: 'n' }, 201);
  return json({ message: 'no stub' }, 404);
};

/** Whether the whole key is found in any text a host could see. */
function holdsKey(key: string, outputs: unknown[]): boolean {
  return outputs.flatMap(output => visibleTexts(output)).some(text => text.includes(key));
}

/**
 * Every output of a normal session with this key, or the refusal when the key is not admitted. `outputs` are the
 * ones checked by piece (the tool list, audit records, a refusal); `results` are the tool results.
 */
async function outputs(apiKey: string): Promise<{ refused?: string; outputs: unknown[]; results: unknown[] }> {
  const records: unknown[] = [];
  let gw: ReturnType<typeof createSageGateway>;
  try {
    gw = testGateway({
      apiKey,
      baseUrl: BASE,
      fetchImpl: upstream,
      maxAttempts: 1,
      policy: { enableWrites: true, audit: record => void records.push(record) },
    });
  } catch (error) {
    return { refused: (error as Error).message, outputs: [(error as Error).message, (error as Error).name], results: [] };
  }
  const results = [
    await gw.callTool('get_contact', { contactId: iid('i1') }, { caller: 'person-1', requestId: 'r1' }),
    await gw.callTool('create_customer', { name: 'n' }, { caller: 'person-1', requestId: 'r2' }),
    await gw.callTool('get_contact', { contactId: iid('missing') }),
    await gw.callTool('no_such_tool', {}),
    await gw.callTool('get_contact', { unknown: 1 }),
  ];
  return { outputs: [gw.tools, ...records], results };
}

describe('the sink check', () => {
  it('holds for the round-7 counterexamples', async () => {
    for (const apiKey of [
      'riskLevelQz7pX2vK9mWb',
      'Zq7pX2visError9mWb4TnR',
      'qz7":"staV8k2mP9',
      'Zq7pX2-kind,p-Wb4TnR',
      'x"ok":y-0123456789',
      'URI malformedQz7pX2vK9mWb\uD800',
    ]) {
      const { refused, outputs: seen, results } = await outputs(apiKey);
      if (refused !== undefined) expect(refused, apiKey).toMatch(/key was refused/);
      expect(leaked(apiKey, seen), apiKey).toEqual([]);
      expect(holdsKey(apiKey, results), apiKey).toBe(false);
    }
  });

  it('refuses a key that is not printable ASCII before anything is built from it', () => {
    for (const apiKey of ['URI malformedQz7pX2vK9mWb\uD800', 'Zq7pX2vK9mWb4TnRé', 'Zq7pX2 vK9mWb4TnR8y']) {
      expect(() => testGateway({ apiKey, baseUrl: BASE }), apiKey).toThrow(/key was refused/);
    }
  });

  it('refuses a key that shares a piece with the tool list', () => {
    expect(() => testGateway({ apiKey: 'riskLevelQz7pX2vK9mWb', baseUrl: BASE })).toThrow(/key was refused/);
  });

  it('holds for keys spliced from the outputs of a normal session', async () => {
    const base = await outputs('Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU');
    expect(base.refused).toBeUndefined();
    const texts = [...base.outputs, ...base.results].flatMap(output => visibleTexts(output)).filter(text => text.length >= 6);
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const filler = (n: number) => Array.from({ length: n }, () => String.fromCharCode(0x30 + random(43))).join('');
    let admitted = 0;
    for (let round = 0; round < 600; round += 1) {
      const text = texts[random(texts.length)]!;
      const start = random(text.length - 5);
      const window = text.slice(start, start + 6);
      if (!/^[\x21-\x7E]{6}$/.test(window)) continue;
      const apiKey = `${filler(6)}${window}${filler(6)}`;
      const { refused, outputs: seen, results } = await outputs(apiKey);
      if (refused === undefined) admitted += 1;
      expect(leaked(apiKey, seen), apiKey).toEqual([]);
      expect(holdsKey(apiKey, results), apiKey).toBe(false);
    }
    expect(admitted).toBeGreaterThan(0);
  });
});

describe('failure texts', () => {
  it('replaces texts in failure lists of a successful answer, for reads and writes', async () => {
    const gw = testGateway({
      apiKey: PLAIN,
      baseUrl: BASE,
      maxAttempts: 1,
      policy: { enableWrites: true },
      fetchImpl: async () => json({ data: { failures: ['Vendor diagnostic'], errors: ['Vendor diagnostic'] } }),
    });
    const read = await gw.callTool('get_contact', { contactId: iid('x') });
    expect(JSON.stringify(read)).not.toContain('Vendor');
    expect(read.structuredContent).toMatchObject({
      data: { failures: [{ message: 'Sage API request failed.' }], errors: [{ message: 'Sage API request failed.' }] },
    });
    // A change answers in its own form: nothing of the body but the fields it names.
    expect(JSON.stringify(await gw.callTool('create_customer', { name: 'n' }))).not.toContain('Vendor');
  });
});

describe('round 8', () => {
  it('throws construction errors in final form: no frames or paths in the stack, no cause', () => {
    for (const [apiKey, baseUrl] of [
      ['scratchpadQz7pX2vK9mWb', ''],
      ['scratchpadQz7pX2vK9mWb', 'bad'],
      ['Zq7pX2-node:i-Wb4TnR', 'bad'],
      ['short', 'bad'],
    ] as const) {
      let caught: Error | undefined;
      try {
        testGateway({ apiKey, baseUrl });
      } catch (error) {
        caught = error as Error;
      }
      expect(caught, apiKey).toBeInstanceOf(Error);
      const stack = String(caught!.stack);
      expect(stack).toBe(`${caught!.name}: ${caught!.message}`);
      expect(stack).not.toMatch(/\n\s+at /);
      expect((caught as { cause?: unknown }).cause).toBeUndefined();
      expect(leaked(apiKey, [stack, caught!.message, caught!.name, caught])).toEqual([]);
    }
  });

  it('reduces every element of a failure list, whatever its fields, also below a wrapper', async () => {
    for (const body of [
      { data: { failures: [{ reason: 'Vendor diagnostic' }], errors: [{ code: 'Vendor diagnostic' }] } },
      { failures: [{ code: 'Vendor diagnostic' }] },
    ]) {
      const gw = testGateway({
        apiKey: PLAIN,
        baseUrl: BASE,
        maxAttempts: 1,
        policy: { enableWrites: true },
        fetchImpl: async () => json(body),
      });
      const read = await gw.callTool('get_contact', { contactId: iid('x') });
      expect(JSON.stringify(read)).not.toContain('Vendor');
      expect(JSON.stringify(read.structuredContent)).toContain('"message":"Sage API request failed."');
      expect(JSON.stringify(await gw.callTool('create_customer', { name: 'n' }))).not.toContain('Vendor');
    }
  });

  it('quotes no configured address in network, timeout or redirect errors', async () => {
    const ADDRESS = 'https://api.vendor-name.invalid/v1';
    for (const fetchImpl of [
      async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) });
      },
      async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid/' } }),
    ] as Array<typeof fetch>) {
      const gw = testGateway({ apiKey: PLAIN, baseUrl: ADDRESS, allowCustomBaseUrl: true, maxAttempts: 1, fetchImpl });
      const result = await gw.callTool('get_contact', { contactId: iid('x') });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('vendor-name');
    }
  });
});
