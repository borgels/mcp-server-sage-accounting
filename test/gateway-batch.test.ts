// The batch tool through the gateway (src/batch.ts, src/sage/changes.ts): create_contacts, one POST per row.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sageToolCatalog, MAX_BATCH_ITEMS } from '../src/gateway.js';
import { BASE, gateway, texts, iid, testGateway } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.SAGE_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('batch tools through the gateway', () => {
  it('exports the limit', () => {
    expect(MAX_BATCH_ITEMS).toBe(200);
  });

  it('publishes the batch in the catalog, with the fields a host may log per row', () => {
    const contacts = sageToolCatalog.find(entry => entry.name === 'create_contacts');
    expect(contacts?.batch).toEqual({ itemsField: 'items', maxItems: 200, itemLogFields: ['type'] });
    expect(sageToolCatalog.find(entry => entry.name === 'create_contact')?.batch).toBeUndefined();
    for (const entry of sageToolCatalog.filter(e => e.batch)) {
      for (const field of entry.batch!.itemLogFields) {
        const items = (entry.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown> } }>).items;
        expect(items?.items.properties, `${entry.name}.${field}`).toHaveProperty(field);
      }
    }
  });

  it('refuses a bad row before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_contacts', { items: [{ name: 'A' }, { name: 'B', creditDays: -1 }] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('items[1].creditDays');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses duplicate rows before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_contacts', { items: [{ name: 'A' }, { name: 'A' }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('Nothing was sent');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('creates each row on its own and answers per row', async () => {
    const { gw, fetchImpl } = gateway({ [`POST ${BASE}/contacts`]: { status: 201, body: { id: 'n1' } } });
    const result = await gw.callTool('create_contacts', { items: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] });
    expect(result.isError).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({ total: 3, ok: 3, failed: 0, unknown: 0 });
    expect(texts(result)[0]).toContain('All 3 rows were carried out.');
  });

  it('sends one row at a time: Sage asks not to create contacts in parallel', async () => {
    let active = 0;
    let most = 0;
    const gw = testGateway({
      apiKey: 'tttt-gggg-wwww-vvvv-1',
      fetchImpl: async () => {
        active += 1;
        most = Math.max(most, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active -= 1;
        return Response.json({ id: iid('n') }, { status: 201 });
      },
    });
    const result = await gw.callTool('create_contacts', { items: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] });
    expect(result.isError).toBeUndefined();
    expect(most).toBe(1);
  });

  it('is an error, with the outcome per row, only when every row failed', async () => {
    const { gw } = gateway({ [`POST ${BASE}/contacts`]: { status: 422, body: { message: 'bad' } } });
    const result = await gw.callTool('create_contacts', { items: [{ name: 'A' }, { name: 'B' }] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 2, unknown: 0 });
    expect(texts(result)[0]).toContain('changed nothing');
  });

  it('is not an error when the system answered with a 5xx: the rows may have been carried out', async () => {
    const { gw } = gateway({ [`POST ${BASE}/contacts`]: { status: 500, body: {} } });
    const result = await gw.callTool('create_contacts', { items: [{ name: 'A' }] });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 0, unknown: 1 });
    expect(texts(result)[0]).not.toContain('changed nothing');
  });

});
