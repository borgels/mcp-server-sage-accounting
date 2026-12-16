/**
 * Business functions: the small, shared, versioned list every borgels mcp-server-* labels its tools against.
 *
 * This file is the same in every server. Copy it unchanged from mcp-server-template
 * (`node scripts/sync-shared.mjs <server checkout>` does it) and change the list there.
 *
 * Each tool says which of these functions it carries out against the vendor's API (`functions` on the tool, published
 * in the gateway catalog). A host uses the labels to warn about segregation of duties, such as one person who can
 * both create a supplier and pay it. The label lives in the server because the server knows what the tool does against
 * the vendor's API, and changes together with it.
 *
 * Rules for the list:
 * - An id never changes meaning. When a function changes, it gets a new id and the old one is marked `deprecated`.
 * - The list only grows. Every change raises FUNCTIONS_VERSION and is noted in the CHANGELOG.
 * - A read tool carries out none of them (`functions: []`). A write tool that carries out none of them also has
 *   `functions: []`, with a comment saying so.
 */

/** The version of the list. A server publishes the version it is labelled against (`functionsVersion`). */
export const FUNCTIONS_VERSION = 1;

export type FunctionId =
  | 'supplier.create'
  | 'supplier.bank_details'
  | 'payment.approve'
  | 'payment.execute'
  | 'payment.refund'
  | 'payment.register'
  | 'ledger.post'
  | 'invoice.issue'
  | 'credit_note.issue'
  | 'payroll.change'
  | 'user.create'
  | 'user.assign_role'
  | 'user.grant_admin';

export interface BusinessFunction {
  readonly id: FunctionId;
  readonly description: string;
  /** The version of the list the id was added in. */
  readonly since: number;
  /** Set when the id is no longer to be used; `replacedBy` is the id to use instead, if any. */
  readonly deprecated?: { readonly version: number; readonly replacedBy: FunctionId | null };
}

export const FUNCTIONS: readonly BusinessFunction[] = Object.freeze(
  (
    [
      { id: 'supplier.create', description: 'Create a supplier.', since: 1 },
      { id: 'supplier.bank_details', description: "Change a supplier's bank details.", since: 1 },
      { id: 'payment.approve', description: 'Approve or attest a payment or a bill.', since: 1 },
      { id: 'payment.execute', description: 'Carry out a payment (money leaves an account).', since: 1 },
      { id: 'payment.refund', description: 'Pay money back to a customer.', since: 1 },
      { id: 'payment.register', description: 'Register a payment in the books.', since: 1 },
      { id: 'ledger.post', description: 'Post to the ledger.', since: 1 },
      { id: 'invoice.issue', description: 'Issue or send a sales invoice.', since: 1 },
      { id: 'credit_note.issue', description: 'Issue a credit note.', since: 1 },
      { id: 'payroll.change', description: 'Change pay or payroll details.', since: 1 },
      { id: 'user.create', description: 'Create a user.', since: 1 },
      { id: 'user.assign_role', description: 'Assign a role, licence or group.', since: 1 },
      { id: 'user.grant_admin', description: 'Make a user an administrator.', since: 1 },
    ] satisfies BusinessFunction[]
  ).map(f => Object.freeze(f)),
);

const IDS: ReadonlySet<string> = new Set(FUNCTIONS.map(f => f.id));

/** Whether the id is on the list (deprecated ids included). */
export function isFunctionId(id: string): id is FunctionId {
  return IDS.has(id);
}

/** A tool as the label check sees it: its name, risk level and labels, as in the gateway catalog. */
export interface LabelledTool {
  readonly name: string;
  readonly riskLevel: string;
  readonly functions?: readonly string[];
}

/**
 * The problems with a server's labels, one sentence each; empty when they hold. Every tool has `functions`, every id
 * is on the list and not deprecated, no id repeats, a read tool has none, and `functionsVersion` is a version of this
 * list. Run by the conformance test in every server that publishes its server info.
 */
export function functionLabelProblems(tools: readonly LabelledTool[], functionsVersion: unknown): string[] {
  const problems: string[] = [];
  if (!Number.isInteger(functionsVersion) || (functionsVersion as number) < 1 || (functionsVersion as number) > FUNCTIONS_VERSION) {
    problems.push(`functionsVersion must be a version of the list, 1 to ${FUNCTIONS_VERSION}`);
  }
  const byId = new Map(FUNCTIONS.map(f => [f.id as string, f]));
  for (const tool of tools) {
    if (!Array.isArray(tool.functions)) {
      problems.push(`${tool.name}: no functions (use [] when it carries out none)`);
      continue;
    }
    if (new Set(tool.functions).size !== tool.functions.length) problems.push(`${tool.name}: a function is named twice`);
    for (const id of tool.functions) {
      const known = byId.get(id);
      if (!known) problems.push(`${tool.name}: unknown function ${id}`);
      else if (known.deprecated) {
        const instead = known.deprecated.replacedBy ? `; use ${known.deprecated.replacedBy}` : '';
        problems.push(`${tool.name}: deprecated function ${id}${instead}`);
      }
    }
    if (tool.riskLevel === 'read' && tool.functions.length > 0) problems.push(`${tool.name}: a read tool carries out no function`);
  }
  return problems;
}
