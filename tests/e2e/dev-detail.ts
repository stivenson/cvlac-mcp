/** Regression for Playwright callbacks transformed by esbuild through `tsx`. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { extractDetailFields } from '../../src/tools/read-cvlac-detail.js';

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setContent(`
    <table>
      <tr><td>Año</td><td>Mes</td><td>Sitio web (URL)</td><td>DOI</td></tr>
      <tr><td>2020</td><td>Noviembre</td><td>https://example.org</td><td>10.1234/example</td></tr>
      <tr><td>Municipio Cúcuta</td><td><b>País</b> Colombia</td></tr>
    </table>`);
  const fields = Object.fromEntries((await extractDetailFields(page)).map(({ label, value }) => [label, value]));
  assert.deepEqual(fields, {
    Año: '2020',
    Mes: 'Noviembre',
    'Sitio web (URL)': 'https://example.org',
    DOI: '10.1234/example',
    Municipio: 'Cúcuta',
    País: 'Colombia',
  });
  console.log('ok: dev-mode detail extraction in Chromium');
} finally {
  await browser.close();
}
