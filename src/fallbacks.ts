/**
 * The fixed outputs of the sink check (src/key-admission.ts): what leaves a
 * gateway instead of a result that holds the key, or a record that holds a
 * piece of it. A small closed set; a key that shares a piece with any of
 * them is refused when the gateway is created, so a fallback never holds a
 * piece of the key.
 */

/** The text of a result that was withheld. */
export const RESULT_WITHHELD = 'Withheld: the answer held text that matches the key of this instance.';

/** The text of a batch's result that was withheld: its rows may have been carried out. */
export const BATCH_RESULT_WITHHELD =
  'Withheld: the answer held text that matches the key of this instance. This was a batch: its rows may have been carried out, so check them in the system before repeating any of them.';

/** The result a host gets instead of a batch's result that held the key. Never says that nothing changed. */
export function withheldBatchResult(): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text: BATCH_RESULT_WITHHELD }] };
}

/** The result a host gets instead of one that held the key. */
export function withheldResult(): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text: RESULT_WITHHELD }] };
}

/** The audit record written instead of one that held a piece of the key. */
export function withheldAuditRecord(): Record<string, unknown> {
  return { auditRecord: 'withheld' };
}

/** The stderr line written instead of one that held a piece of the key. */
export const STDERR_WITHHELD = '[example-mcp] audit log write failed.';

/** Names a host may log with a refusal: the error classes a gateway throws. */
const ERROR_NAMES = ['ConfigError', 'Error'];

/** Every fixed output, as a host or a log sees it. */
export function fixedOutputs(): unknown[] {
  return [
    withheldResult(),
    withheldBatchResult(),
    withheldAuditRecord(),
    `${JSON.stringify(withheldAuditRecord())}\n`,
    `${STDERR_WITHHELD}\n`,
    ...ERROR_NAMES,
  ];
}
