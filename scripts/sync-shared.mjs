#!/usr/bin/env node
/**
 * Template-only: keeps the shared files of a server repository equal to the template's.
 *
 *   node scripts/sync-shared.mjs <server checkout>            list the shared files that differ (exit 1 if any)
 *   node scripts/sync-shared.mjs <server checkout> --write    copy them into the checkout
 *
 * The shared files hold no server-specific text: CI and release workflows, Dependabot,
 * the pull request checklist, the path segment guard, changes in batch (src/batch.ts), the business function list (src/functions.ts) and the conformance test
 * (test/conformance.test.ts), which checks the rest of the baseline in every server's own CI.
 * Template-only blocks (`# template:start` ... `# template:end`) are left out of the copy.
 *
 * After --write, review the diff in the server checkout, run `npm ci && node scripts/fixed-corpus.mjs &&
 * npm run typecheck && npm test && npm run build` (the corpus lists the new shared texts), and open a pull request there. A server with a deliberate
 * difference keeps it and says why in the pull request; the conformance test is never edited
 * in a server. scripts/rename.mjs deletes this script, so it exists only in the template.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHARED = [
  '.github/CODEOWNERS',
  '.github/dependabot.yml',
  '.github/pull_request_template.md',
  '.github/scripts/placeholder-ready.sh',
  '.github/workflows/ci.yml',
  '.github/workflows/publish.yml',
  '.github/workflows/release.yml',
  'src/batch.ts',
  'src/functions.ts',
  'src/path-params.ts',
  'test/batch.test.ts',
  'test/functions.test.ts',
  'test/path-params.test.ts',
  'test/conformance.test.ts',
];

const TEMPLATE_BLOCK = /\n# template:start\n[\s\S]*?# template:end\n/g;

const args = process.argv.slice(2);
const write = args.includes('--write');
const [target] = args.filter(arg => !arg.startsWith('--'));
const template = resolve(dirname(fileURLToPath(import.meta.url)), '..');

if (!target || !existsSync(join(target, 'package.json'))) {
  console.error('Usage: node scripts/sync-shared.mjs <server checkout> [--write]');
  process.exit(2);
}
if (resolve(target) === template) {
  console.error('The target is the template itself.');
  process.exit(2);
}

let differing = 0;
for (const file of SHARED) {
  const wanted = readFileSync(join(template, file), 'utf8').replace(TEMPLATE_BLOCK, '\n');
  const path = join(target, file);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  if (current === wanted) continue;
  differing += 1;
  console.log(`${current === undefined ? 'missing ' : 'differs '} ${file}`);
  if (write) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, wanted);
  }
}

if (differing === 0) {
  console.log('All shared files match the template.');
} else if (write) {
  console.log(`\nWrote ${differing} file(s). Review the diff and run the checks before opening a pull request.`);
} else {
  console.log(`\n${differing} shared file(s) differ. Run again with --write to copy them.`);
  process.exit(1);
}
