#!/usr/bin/env node
/**
 * Read-only live coverage for complete_product across existing product types.
 *
 * It reads each section, selects one uniquely named existing product, then
 * exercises every second-phase reader with dry_run:true. Empty replacement
 * lists deliberately preview removals, but the tool must never submit them.
 * Thesis also exercises the student-link reader. No report includes CVLAC data.
 *
 *   CVLAC_E2E=1 node tests/e2e/live-complete-product.mjs
 *   CVLAC_E2E=1 node tests/e2e/live-complete-product.mjs --sections=articulos,tesis
 */
import { connect, call } from './mcp-client.mjs';

if (process.env.CVLAC_E2E !== '1') {
  console.error(
    'Refusing to run without CVLAC_E2E=1. This suite connects to a real CvLAC account, ' +
      'but only reads records and calls complete_product with dry_run:true.'
  );
  process.exit(2);
}

const sections = [
  'articulos',
  'libros',
  'capitulos',
  'tesis',
  'jurados',
  'informesTecnicos',
  'innovacionesProceso',
  'productosTecnologicos',
  'consultorias',
  'prototipos',
];
const arg = process.argv.find((value) => value.startsWith('--sections='));
const selected = arg ? arg.slice('--sections='.length).split(',').map((value) => value.trim()).filter(Boolean) : sections;
const invalid = selected.filter((section) => !sections.includes(section));
if (invalid.length) {
  console.error(`Unknown section(s): ${invalid.join(', ')}`);
  process.exit(2);
}

const normalize = (value) => (value ?? '')
  .normalize('NFD')
  .replace(/\p{Diacritic}/gu, '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .trim();

const client = await connect();
const results = [];
try {
  for (const section of selected) {
    const listing = await call(client, 'read_cvlac', { section });
    const rows = listing?.[section];
    if (!Array.isArray(rows)) {
      results.push({ section, outcome: 'read-failed' });
      continue;
    }
    const counts = new Map();
    for (const row of rows) {
      const title = normalize(row.title);
      if (title) counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    const row = rows.find((item) => {
      const title = normalize(item.title);
      return title && counts.get(title) === 1;
    });
    if (!row) {
      results.push({ section, records: rows.length, outcome: rows.length ? 'no-unique-record' : 'empty' });
      continue;
    }

    const request = {
      section,
      label: row.title,
      keywords: [],
      areas: [],
      coauthors: [],
      recognitions: [],
      dry_run: true,
      // The requested empty arrays can preview removals on the chosen product.
      // With dry_run this only authorizes displaying that preview; no POST runs.
      confirm_delete: true,
      ...(section === 'tesis' ? { students: [] } : {}),
    };
    const result = await call(client, 'complete_product', request);
    const passed = result?.success === true && result?.status === 'ok' && /dry run/i.test(result.message ?? '');
    results.push({
      section,
      records: rows.length,
      outcome: passed ? 'dry-run-ok' : 'unexpected-result',
      removedPreviewCount: Array.isArray(result?.removed) ? result.removed.length : 0,
      warningCount: Array.isArray(result?.warnings) ? result.warnings.length : 0,
      choiceCount: Array.isArray(result?.choices) ? result.choices.length : 0,
    });
  }
} finally {
  await client.close();
}

for (const result of results) {
  const marker = result.outcome === 'dry-run-ok' ? '✅' : result.outcome === 'empty' ? 'ℹ️' : '⚠️';
  console.log(`${marker} ${result.section} — ${result.outcome}${result.records !== undefined ? ` (${result.records} rows)` : ''}`);
}
const failed = results.filter((result) => !['dry-run-ok', 'empty'].includes(result.outcome));
const checked = results.filter((result) => result.outcome === 'dry-run-ok').length;
const skipped = results.filter((result) => result.outcome === 'empty' || result.outcome === 'no-unique-record').length;
console.log(`\n${checked} live check(s) passed; ${skipped} section(s) skipped; ${failed.length} failure(s). No CvLAC records were changed.`);
if (failed.length) process.exitCode = 1;
