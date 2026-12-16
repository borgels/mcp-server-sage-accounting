import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import {
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../example/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../example/audit.js';
import { readOnlyClient, type UpstreamClient } from '../example/client.js';
import type { ActAs } from '../act-as.js';
import { formatUnknownError, type SecretRedactor } from '../errors.js';
import { getInvoice, invoiceOutputShape } from '../example/invoices.js';
import { createItem, createItems, getItem, itemPriceRow, PRICE_BATCH_CHUNK, setItemPrices } from '../example/items.js';
import type { FunctionId } from '../functions.js';
import { batchChangedNothing, batchItems, batchOutputShape, batchSummary, type BatchOutcome } from '../batch.js';
import { checkInputPolicy, checkToolPolicy, isToolDisabled, redactInScope, runInCallScope, validatePolicyConfig } from '../example/policy.js';

const MAX_ID_LENGTH = 200;
const idSchema = z.string().trim().min(1).max(MAX_ID_LENGTH);

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (ExampleClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`example_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps the vendor's response
   * into exactly this shape (src/example/invoices.ts has the conventions for amounts and dates). Declared on the MCP
   * server's tool and in the gateway catalog; an answer that does not fit is never refused, it goes on as text only
   * (mcpToolResult). Leave it out for a tool that passes the vendor's data on as it is.
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /**
   * True when the tool can read more than its name says: anything in the
   * system, chosen by the input (a generic get-by-path, a raw query).
   * Published as `broad` in the gateway catalog, so a host that grants tools
   * per role gives it only to roles that may read everything. Default false.
   */
  broad?: boolean;
  /**
   * A batch tool (src/batch.ts): its input has `items` with 1 to `maxItems` rows, and its answer one outcome per row.
   * `itemLogFields` names the fields of a row that a host may log per row before the call (ids and numbers, never
   * free text). Published as `batch` in the gateway catalog.
   */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /**
   * The business functions the tool carries out against the vendor's API (src/functions.ts), published as `functions`
   * in the gateway catalog so a host can warn about segregation of duties. A read tool has `[]`. A write tool that
   * carries out none of them also has `[]`, with a comment saying so. A tool that does two (creates a supplier and sets
   * its bank details) names both.
   */
  functions: readonly FunctionId[];
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

export const EXAMPLE_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'example_get_item',
    title: 'Get Item (Example)',
    description: 'Fetch one item by id, optionally with its history.',
    inputShape: {
      itemId: idSchema.describe('Item id.'),
      includeHistory: z.boolean().optional().describe('Also read the item history. A failed history read is reported in the result.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched item.',
    upstream: [
      { access: 'read', method: 'GET', path: '/items/{itemId}' },
      { access: 'read', method: 'GET', path: '/items/{itemId}/history' },
    ],
    functions: [],
    handler: async (client, input) => getItem(client, input),
  }),
  defineTool({
    name: 'example_get_invoice',
    title: 'Get Invoice (Example)',
    description: 'Fetch one invoice by id: number, dates, currency and total, in a fixed form.',
    inputShape: {
      invoiceId: idSchema.describe('Invoice id.'),
    },
    outputShape: invoiceOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched invoice.',
    upstream: [{ access: 'read', method: 'GET', path: '/invoices/{invoiceId}' }],
    functions: [],
    handler: async (client, input) => getInvoice(client, input),
  }),
  defineTool({
    name: 'example_create_item',
    title: 'Create Item (Example)',
    description:
      'Create a new item. Requires write access on this instance; confirm with the user before creating.',
    inputShape: {
      name: z.string().trim().min(1).max(200).describe('Item name.'),
      description: z.string().trim().max(2000).optional().describe('Optional description.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created item.',
    upstream: [{ access: 'write', method: 'POST', path: '/items' }],
    // Creating an item is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createItem(client, input),
  }),
  defineTool({
    name: 'example_create_items',
    title: 'Create Items (Example)',
    description:
      'Create up to 200 items in one call. Every row is checked before anything is sent; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been created). Repeat only rows that failed. Requires write access on this instance; confirm with the user before creating.',
    inputShape: {
      items: batchItems(
        z.strictObject({
          name: z.string().trim().min(1).max(200).describe('Item name.'),
          description: z.string().trim().max(2000).optional().describe('Optional description.'),
        }),
      ),
    },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created items.',
    upstream: [{ access: 'write', method: 'POST', path: '/items' }],
    batch: { maxItems: 200, itemLogFields: [] },
    // Creating items is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => createItems(client, input),
  }),
  defineTool({
    name: 'example_set_item_prices',
    title: 'Set Item Prices (Example)',
    description: `Set the price of up to 200 items in one call, through the API's batch endpoint (${PRICE_BATCH_CHUNK} rows per request). Every row is checked before anything is sent; the answer has one outcome per row (ok, failed with the reason, or unknown: may have been changed). Repeat only rows that failed. Requires write access on this instance; confirm with the user before changing prices.`,
    inputShape: { items: batchItems(itemPriceRow) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Set item prices.',
    upstream: [{ access: 'write', method: 'POST', path: '/items/batch' }],
    batch: { maxItems: 200, itemLogFields: ['itemId', 'price'] },
    // Setting prices is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => setItemPrices(client, input),
  }),
];

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

export function findTool(name: string): ToolDefinition | undefined {
  return EXAMPLE_TOOLS.find(tool => tool.name === name);
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(EXAMPLE_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (EXAMPLE_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return EXAMPLE_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          return mcpToolResult(tool, await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input)));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          return {
            isError: true,
            content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }],
          };
        }
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
  /**
   * Gateway only: the person to act as, as the host verified them (src/act-as.ts). Never written to audit events.
   * Without it the call runs as the key's own user.
   */
  actAs?: ActAs;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Normalise a host-supplied context; malformed values are ignored. */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  return {
    requestId: contextString(value.requestId, 200) ?? newRequestId(),
    caller: contextString(value.caller, 320),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  if (!inputPolicy.allowed) {
    await writeAuditEvent(
      { requestId, tool: tool.name, caller, action: 'policy_denied', target, reason: inputPolicy.reason },
      { redactor },
    );
    throw new Error(inputPolicy.reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    const result = await tool.handler(handlerClient, input as never);
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

const MAX_REJECTED_FIELDS = 20;
const MAX_REJECTED_FIELD_LENGTH = 64;

/** Audit a call rejected before execution (unknown tool or invalid input); field names only. */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  reason: string,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const fields =
    input && typeof input === 'object' && !Array.isArray(input)
      ? Object.keys(input)
          .sort()
          .slice(0, MAX_REJECTED_FIELDS)
          .map(key => redactInScope(key).slice(0, MAX_REJECTED_FIELD_LENGTH))
      : [];
  await writeAuditEvent({
    requestId,
    tool: redactInScope(toolName).slice(0, 100),
    caller,
    action: 'rejected',
    target: { fields },
    reason: redactInScope(reason).slice(0, 200),
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A tool with a fixed form returns its data as structuredContent too, after
 * checking it against the form; the JSON text stays first for clients that read only text. An answer that does not fit
 * is never refused: it goes on as text only, behind a note that the call succeeded, marked as an error for the protocol
 * only, because a client that has the form refuses a successful answer without structuredContent (and so does the
 * SDK's own server).
 */
export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  // A batch says first what happened to its rows (src/batch.ts). It is an error only when every row certainly failed.
  const batch = asBatchOutcome(tool, data);
  if (batch) {
    content.unshift({ type: 'text', text: batchSummary(batch) });
    if (batchChangedNothing(batch)) {
      if (tool.returnsUpstreamContent) content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
      return { isError: true, content };
    }
  }
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
