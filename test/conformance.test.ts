// Shared conformance checks for every borgels mcp-server-* repository.
//
// This file is the same in every server. Copy it unchanged from mcp-server-template
// (`node scripts/sync-shared.mjs <server checkout>` in the template does it) and change the
// rules there, so that all servers keep the same security and quality baseline. A server that
// cannot meet a rule yet fixes the cause; it does not edit this file.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');
const exists = (path: string): boolean => existsSync(join(root, path));

interface PackageJson {
  name: string;
  version: string;
  type?: string;
  license?: string;
  engines?: { node?: string };
  exports?: Record<string, unknown>;
  scripts?: Record<string, string>;
}

const pkg = JSON.parse(read('package.json')) as PackageJson;
/** A server without src/gateway.ts is not embeddable; the gateway rules do not apply to it. */
const hasGateway = exists('src/gateway.ts');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** The lowest Node major the package accepts (`>=22`, `>=22.19.0`, `^22 || ^24`). */
function minNodeMajor(range: string | undefined): number {
  const majors = [...(range ?? '').matchAll(/(\d+)(?:\.\d+){0,2}/g)].map(m => Number(m[1]));
  return majors.length ? Math.min(...majors) : 0;
}

/** A product name that happens to contain the words, not a description of our license. */
const PRODUCT_NAMES = /\b(?:Magento|Mage-OS) Open Source\b/g;

describe('license', () => {
  it('is FSL-1.1-ALv2 everywhere', () => {
    expect(pkg.license).toBe('FSL-1.1-ALv2');
    expect(read('LICENSE')).toMatch(/^# Functional Source License, Version 1\.1, ALv2 Future License/);
  });

  it('is never described as open source', () => {
    const files = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md', 'package.json', 'server.json'];
    for (const file of files.filter(exists)) {
      expect(read(file).replace(PRODUCT_NAMES, ''), file).not.toMatch(/\bopen[- ]source\b/i);
    }
  });
});

describe('package', () => {
  it('is an ES module with the shared scripts, and the ./gateway export when it is embeddable', () => {
    expect(pkg.type).toBe('module');
    if (hasGateway) {
      const gateway = pkg.exports?.['./gateway'] as { types?: string; default?: string } | undefined;
      expect(gateway?.types).toBeTruthy();
      expect(gateway?.default).toBeTruthy();
    }
    for (const script of ['build', 'typecheck', 'test']) expect(pkg.scripts?.[script], script).toBeTruthy();
  });

  it('supports only maintained Node versions and has a lockfile', () => {
    expect(minNodeMajor(pkg.engines?.node)).toBeGreaterThanOrEqual(22);
    expect(exists('package-lock.json')).toBe(true);
  });

  it('type-checks strictly', () => {
    const tsconfig = read('tsconfig.json');
    expect(tsconfig).toMatch(/"strict"\s*:\s*true/);
    expect(tsconfig).toMatch(/"noUncheckedIndexedAccess"\s*:\s*true/);
  });

  it('has a changelog entry for the current version', () => {
    const headings = [...read('CHANGELOG.md').matchAll(/^##\s+\[?v?(\d+\.\d+\.\d+[^\]\s]*)/gm)].map(m => m[1]);
    expect(headings).toContain(pkg.version);
  });

  it('has the shared documents and README sections', () => {
    for (const file of ['README.md', 'CHANGELOG.md', 'LICENSE', 'SECURITY.md', 'CONTRIBUTING.md', '.env.example']) {
      expect(exists(file), file).toBe(true);
    }
    const sections = [...read('README.md').matchAll(/^## (.+)$/gm)].map(m => m[1]?.trim());
    for (const section of [
      'Tools',
      'Quick start',
      'Configuration',
      ...(hasGateway ? ['Embedding (`./gateway`)'] : []),
      'Threat model',
      'Security model',
      'Development',
      'Releasing',
      'License',
    ]) {
      expect(sections, `README section "${section}"`).toContain(section);
    }
  });
});

describe('continuous integration', () => {
  const workflows = exists('.github/workflows')
    ? readdirSync(join(root, '.github/workflows')).filter(f => /\.ya?ml$/.test(f))
    : [];

  it('tests, builds and audits on the oldest supported Node and on the image Node', () => {
    const ci = read('.github/workflows/ci.yml');
    for (const step of ['npm ci', 'npm run typecheck', 'npm test', 'npm run build', 'npm audit --omit=dev']) {
      expect(ci, step).toContain(step);
    }
    const matrix = /node:\s*\[([^\]]*)\]/.exec(ci)?.[1]?.split(',').map(v => Number(v.trim())) ?? [];
    expect(matrix).toContain(minNodeMajor(pkg.engines?.node));
    const image = exists('Dockerfile') ? /^FROM node:(\d+)/m.exec(read('Dockerfile'))?.[1] : undefined;
    if (image) expect(matrix).toContain(Number(image));
  });

  it('pins every action to a commit and never keeps the checkout token', () => {
    for (const file of workflows) {
      const text = read(`.github/workflows/${file}`);
      expect(text, file).toMatch(/^permissions:/m);
      expect(text, file).not.toContain('pull_request_target');
      for (const [, action] of text.matchAll(/uses:\s*([^\s#]+)/g)) {
        if (action?.startsWith('./')) continue;
        expect(action, `${file}: ${action}`).toMatch(/@[0-9a-f]{40}$/);
      }
      const checkouts = text.match(/uses:\s*actions\/checkout@/g)?.length ?? 0;
      const withoutToken = text.match(/persist-credentials:\s*false/g)?.length ?? 0;
      expect(withoutToken, `${file}: persist-credentials: false on every checkout`).toBeGreaterThanOrEqual(checkouts);
    }
  });

  it('keeps dependencies, actions and the base image up to date', () => {
    const dependabot = read('.github/dependabot.yml');
    const ecosystems = ['npm', 'github-actions', ...(exists('Dockerfile') ? ['docker'] : [])];
    for (const ecosystem of ecosystems) expect(dependabot, ecosystem).toMatch(new RegExp(`package-ecosystem:\\s*${ecosystem}\\b`));
  });
});

describe('source', () => {
  const sources = walk('src').filter(f => f.endsWith('.ts') && !f.endsWith('.generated.ts'));

  it('keeps no answers: no cache of what the system said, not even briefly in memory', () => {
    // Answers from the vendor's system are passed on and never kept. A line that holds something else (a schema, a
    // rate-limit counter) says so with `conformance: not an answer cache` and the reason.
    const patterns = [
      /\b\w*cache\w*\s*(?::[^=;]+)?=\s*new\s+(?:Weak)?Map\b/i,
      /\bclass\s+\w*Cache\b/,
      /\bCACHE_TTL\w*|\bcacheTtl\w*/i,
    ];
    const hits: string[] = [];
    for (const file of sources) {
      read(file)
        .split('\n')
        .forEach((line, index) => {
          if (line.includes('conformance: not an answer cache')) return;
          if (patterns.some(p => p.test(line))) hits.push(`${file}:${index + 1}: ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it.runIf(hasGateway)('describes every gateway tool in the catalog', async () => {
    // Not a literal, so a server without src/gateway.ts still type-checks this file.
    const specifier = '../src/gateway.js';
    const gateway = (await import(specifier)) as Record<string, unknown>;
    const catalogs = Object.entries(gateway).filter(([name, value]) => name.endsWith('ToolCatalog') && Array.isArray(value));
    expect(catalogs.map(([name]) => name)).toHaveLength(1);
    const catalog = catalogs[0]?.[1] as Array<Record<string, unknown>>;
    expect(catalog.length).toBeGreaterThan(0);
    const names = new Set<string>();
    for (const tool of catalog) {
      const name = String(tool.name);
      expect(name, 'tool name').toMatch(/^[a-z][a-z0-9_]*$/);
      expect(names.has(name), `duplicate ${name}`).toBe(false);
      names.add(name);
      const { title, description } = tool;
      expect(typeof title === 'string' && title.trim().length > 0, `${name}: title`).toBe(true);
      expect(typeof description === 'string' && description.trim().length > 0, `${name}: description`).toBe(true);
      expect(['read', 'write', 'destructive'], `${name}: riskLevel`).toContain(tool.riskLevel);
      expect((tool.inputSchema as { type?: string } | undefined)?.type, `${name}: inputSchema`).toBe('object');
      if (tool.outputSchema !== undefined) {
        expect((tool.outputSchema as { type?: string }).type, `${name}: outputSchema`).toBe('object');
      }
      expect(Array.isArray(tool.upstream), `${name}: upstream`).toBe(true);
    }
  });

  it.runIf(hasGateway)('labels every tool with business functions from the shared list, once the server says it does', async () => {
    // src/functions.ts is shared. A server says it labels by exporting `<name>ServerInfo` with `functionsVersion`;
    // from then on every tool has `functions`, every id is on the list and not deprecated, and a read tool has none.
    // A server that does not say so yet is not held to it: the host shows it as not labelled.
    const specifier = '../src/gateway.js';
    const gateway = (await import(specifier)) as Record<string, unknown>;
    const infos = Object.entries(gateway).filter(([name]) => name.endsWith('ServerInfo'));
    if (infos.length === 0) return;
    expect(infos.map(([name]) => name)).toHaveLength(1);
    const info = infos[0]?.[1] as { functionsVersion?: unknown; vendorApi?: unknown };
    expect(info.vendorApi === null || (typeof info.vendorApi === 'string' && info.vendorApi.trim() !== ''), 'vendorApi').toBe(true);
    const catalog = Object.entries(gateway).find(([name, value]) => name.endsWith('ToolCatalog') && Array.isArray(value))?.[1];
    const check = gateway.functionLabelProblems as (tools: unknown, functionsVersion: unknown) => string[];
    expect(typeof check, 'functionLabelProblems from src/functions.ts').toBe('function');
    expect(check(catalog, info.functionsVersion)).toEqual([]);
  });
});
