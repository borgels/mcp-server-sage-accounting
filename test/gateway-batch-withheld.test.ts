// A batch result withheld by the key check (src/gateway.ts) never reads as if nothing happened. The check itself is
// replaced here so that it finds a key in every batch answer; test/gateway-threat.test.ts tests the real check.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/key-admission.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/key-admission.js')>();
  return {
    ...actual,
    // Any result whose data has a `total`: a batch outcome (and the read below, whose item has one).
    leaksSecret: (value: unknown, guard: unknown) =>
      (typeof value === 'object' &&
        value !== null &&
        typeof (value as { structuredContent?: { total?: unknown } }).structuredContent?.total === 'number') ||
      actual.leaksSecret(value, guard as never),
  };
});

const { BASE, gateway, texts } = await import('./helpers.js');

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.EXAMPLE_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('a withheld batch', () => {
  it('says that its rows may have been carried out', async () => {
    const { gw } = gateway({ [`POST ${BASE}/items`]: { status: 201, body: { id: 'n1' } } });
    const result = await gw.callTool('create_items', { items: [{ name: 'A' }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('rows may have been carried out');
    expect(texts(result)[0]).not.toContain('changed nothing');
    expect(result.structuredContent).toBeUndefined();
  });

  it('keeps the plain text for any other tool', async () => {
    const { gw } = gateway({ [`GET ${BASE}/items/i1`]: { body: { id: 'i1', total: 1 } } });
    const result = await gw.callTool('get_item', { itemId: 'i1' });
    expect(texts(result)[0]).toContain('Withheld');
    expect(texts(result)[0]).not.toContain('batch');
  });
});
