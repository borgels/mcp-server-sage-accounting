// Answers in a fixed form (outputSchema): a tool that declares one maps the vendor's response into it, lists it on the
// MCP server and in the gateway catalog, and returns its data as structuredContent in that form. An answer that does
// not fit is never refused: it goes on as text only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exampleGatewayTools, exampleToolCatalog } from '../src/gateway.js';
import { decimalString, isoDate } from '../src/example/invoices.js';
import { EXAMPLE_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/example.js';
import { BASE, connect, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('EXAMPLE_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

const INVOICE = {
  id: 9001,
  number: 'F-1042',
  issueDate: '2026-11-27T00:00:00Z',
  dueDate: '2026-12-11',
  currency: 'dkk',
  total: '12400.5',
  internalNote: 'not part of the form',
};
const IN_FORM = { id: '9001', number: 'F-1042', date: '2026-11-27', dueDate: '2026-12-11', currency: 'DKK', total: '12400.50' };
const ROUTES = { [`GET ${BASE}/invoices/9001`]: { body: INVOICE } };

describe('the form', () => {
  it('is declared as an object schema on the tools that have one, without format or $schema', () => {
    const invoice = exampleGatewayTools.find(t => t.name === 'get_invoice')!;
    expect(invoice.outputSchema?.type).toBe('object');
    expect(invoice.outputSchema?.additionalProperties).toBe(false);
    expect(JSON.stringify(invoice.outputSchema)).not.toMatch(/"format"|\$schema/);
    expect(exampleGatewayTools.find(t => t.name === 'get_item')).not.toHaveProperty('outputSchema');
    expect(exampleToolCatalog.find(t => t.name === 'get_invoice')?.outputSchema).toEqual(invoice.outputSchema);
  });

  it('has an object root on every tool that declares one', () => {
    for (const tool of exampleGatewayTools.filter(t => t.outputSchema)) expect(tool.outputSchema?.type, tool.name).toBe('object');
  });

  it('writes amounts as decimal strings without a float, and dates as ISO dates', () => {
    expect(decimalString('12400.5')).toBe('12400.50');
    expect(decimalString('-3')).toBe('-3.00');
    expect(decimalString(19.9)).toBe('19.90');
    expect(decimalString(0.1 + 0.2)).toBe('0.30');
    expect(decimalString(19.999)).toBeNull();
    expect(decimalString(1e21)).toBeNull();
    expect(decimalString('1.005')).toBeNull();
    expect(decimalString('12.400,50')).toBeNull();
    expect(isoDate('2026-11-27T10:00:00+01:00')).toBe('2026-11-27');
    expect(isoDate('27.11.2026')).toBeNull();
  });
});

describe('the gateway', () => {
  it('returns the data in the form as structuredContent and as text', async () => {
    const { gw } = gateway(ROUTES);
    const result = await gw.callTool('get_invoice', { invoiceId: '9001' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(IN_FORM);
    const tool = EXAMPLE_TOOLS.find(t => t.name === 'example_get_invoice')!;
    expect(tool.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
    expect(texts(result)[0]).toContain(JSON.stringify(IN_FORM));
  });

  it('keeps the form for a field the vendor did not give: null, never left out', async () => {
    const { gw } = gateway({ [`GET ${BASE}/invoices/9002`]: { body: { id: 9002 } } });
    const result = await gw.callTool('get_invoice', { invoiceId: '9002' });
    expect(result.structuredContent).toEqual({ id: '9002', number: null, date: null, dueDate: null, currency: null, total: null });
  });
});

describe('the MCP server', () => {
  it('lists the form and returns structuredContent the SDK client checks against it', async () => {
    const { mcpClient } = await connect(ROUTES);
    const { tools } = await mcpClient.listTools();
    expect(tools.find(t => t.name === 'example_get_invoice')?.outputSchema?.type).toBe('object');
    expect(tools.find(t => t.name === 'example_get_item')?.outputSchema).toBeUndefined();
    const result = await mcpClient.callTool({ name: 'example_get_invoice', arguments: { invoiceId: '9001' } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(IN_FORM);
    expect(texts(result)[0]).toBe(JSON.stringify(IN_FORM));
  });

  it('passes an answer that does not fit on as text only, never refused', () => {
    const tool = EXAMPLE_TOOLS.find(t => t.name === 'example_get_invoice')!;
    const wrong = { ...IN_FORM, total: 12400.5 };
    const result = mcpToolResult(tool, wrong);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(texts(result)[1]).toBe(JSON.stringify(wrong));
  });

  it('leaves a tool without a form as it was: text only', () => {
    const tool = EXAMPLE_TOOLS.find(t => t.name === 'example_get_item')!;
    expect(mcpToolResult(tool, { id: 'i1' })).not.toHaveProperty('structuredContent');
  });
});
