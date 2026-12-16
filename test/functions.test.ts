// The shared business function list (src/functions.ts) and the check of a server's labels. Shared with every server.
import { describe, expect, it } from 'vitest';
import { FUNCTIONS, FUNCTIONS_VERSION, functionLabelProblems, isFunctionId } from '../src/functions.js';

describe('the business function list', () => {
  it('has unique ids, a description each, and no version newer than the list', () => {
    expect(new Set(FUNCTIONS.map(f => f.id)).size).toBe(FUNCTIONS.length);
    for (const f of FUNCTIONS) {
      expect(f.id).toMatch(/^[a-z_]+\.[a-z_]+$/);
      expect(f.description.trim().length, f.id).toBeGreaterThan(0);
      expect(f.since, f.id).toBeLessThanOrEqual(FUNCTIONS_VERSION);
      if (f.deprecated) {
        expect(f.deprecated.version, f.id).toBeLessThanOrEqual(FUNCTIONS_VERSION);
        if (f.deprecated.replacedBy) expect(isFunctionId(f.deprecated.replacedBy), f.id).toBe(true);
      }
    }
  });

  it('starts at version 1 with the thirteen functions every server labels against', () => {
    expect(FUNCTIONS.filter(f => f.since === 1).map(f => f.id)).toEqual([
      'supplier.create',
      'supplier.bank_details',
      'payment.approve',
      'payment.execute',
      'payment.refund',
      'payment.register',
      'ledger.post',
      'invoice.issue',
      'credit_note.issue',
      'payroll.change',
      'user.create',
      'user.assign_role',
      'user.grant_admin',
    ]);
  });
});

describe('functionLabelProblems', () => {
  const ok = [
    { name: 'list_bills', riskLevel: 'read', functions: [] },
    { name: 'create_supplier', riskLevel: 'write', functions: ['supplier.create', 'supplier.bank_details'] },
    { name: 'add_note', riskLevel: 'write', functions: [] },
  ];

  it('accepts labels that hold', () => {
    expect(functionLabelProblems(ok, FUNCTIONS_VERSION)).toEqual([]);
  });

  it('fails for a write tool without functions', () => {
    expect(functionLabelProblems([{ name: 'pay', riskLevel: 'write' }], FUNCTIONS_VERSION)).toEqual([
      'pay: no functions (use [] when it carries out none)',
    ]);
  });

  it('fails for an unknown id', () => {
    expect(functionLabelProblems([{ name: 'pay', riskLevel: 'write', functions: ['payment.send'] }], FUNCTIONS_VERSION)).toEqual([
      'pay: unknown function payment.send',
    ]);
  });

  it('fails for functions on a read tool and for a repeated id', () => {
    expect(
      functionLabelProblems(
        [
          { name: 'list_bills', riskLevel: 'read', functions: ['ledger.post'] },
          { name: 'pay', riskLevel: 'destructive', functions: ['payment.execute', 'payment.execute'] },
        ],
        FUNCTIONS_VERSION,
      ),
    ).toEqual(['list_bills: a read tool carries out no function', 'pay: a function is named twice']);
  });

  it('fails for a functionsVersion that is not a version of the list', () => {
    for (const version of [undefined, 0, FUNCTIONS_VERSION + 1, 1.5, '1']) {
      expect(functionLabelProblems(ok, version), String(version)).toHaveLength(1);
    }
  });
});
