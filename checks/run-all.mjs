/**
 * Every `check-*.mjs` in this directory, found by name rather than listed.
 *
 * There used to be two lists, one in `npm test` and one in `ci.yml`, and they drifted: three checks
 * ran for whoever remembered `npm test` and for no pull request. A check is now run by existing.
 *
 * All of them at once, since none depends on another, and every one is reported even when an
 * earlier one fails. Through tsx because `check-schemas-current.mjs` reads TypeScript source.
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const checks = readdirSync(here).filter((f) => /^check-.*\.mjs$/.test(f)).sort();
if (checks.length === 0) {
  console.error(`${here}: no check-*.mjs found — the naming changed and this runs nothing`);
  process.exit(1);
}

const run = (file) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(here, file)], {
      cwd: path.resolve(here, '..'),
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', (e) => resolve({ file, output: String(e), ok: false }));
    child.on('close', (code) => resolve({ file, output, ok: code === 0 }));
  });

const results = await Promise.all(checks.map(run));
for (const { file, output, ok } of results) {
  console.log(`${ok ? '✓' : '✗'} ${file}\n${output.trimEnd().replace(/^/gm, '    ')}`);
}

const failed = results.filter((r) => !r.ok).map((r) => r.file);
if (failed.length > 0) {
  console.error(`\n${failed.length} of ${checks.length} checks failed: ${failed.join(', ')}`);
  process.exit(1);
}
console.log(`\nall ${checks.length} checks passed`);
