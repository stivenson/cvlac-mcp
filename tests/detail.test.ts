import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import { extractDetailFields } from '../src/tools/read-cvlac-detail.js';
import { findRowActionHref } from '../src/tools/update-section.js';
import { SECTION_LIST } from '../src/browser/navigation.js';
import { SECTION_SCHEMAS } from '../src/schemas.js';
import { session } from '../src/browser/session.js';
import { readCvlacDetailsTool } from '../src/tools/read-cvlac-detail.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cvlac');

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  page = await browser.newPage();
}, 60000);

afterAll(async () => {
  await browser?.close();
});

async function load(name: string): Promise<void> {
  await page.setContent(readFileSync(join(FIXTURES, `${name}.html`), 'utf-8'));
}

describe('extractDetailFields', () => {
  it('pairs every caption cell with the cell that follows it', async () => {
    await load('detalle-reconocimiento');
    const fields = await extractDetailFields(page);
    const byLabel = Object.fromEntries(fields.map((f) => [f.label, f.value]));

    expect(byLabel['Nombre']).toBe('Mención de Honor en Innovación');
    expect(byLabel['Año']).toBe('2024');
    expect(byLabel['Ámbito']).toBe('Nacional');
    expect(byLabel['Institución']).toBe('Universidad Ficticia del Norte');
    expect(byLabel['Descripción']).toBe('Texto de descripción del reconocimiento.');
  });

  it('strips the trailing colon, so callers can look a field up by its name', async () => {
    await load('detalle-reconocimiento');
    const fields = await extractDetailFields(page);
    for (const f of fields) expect(f.label).not.toMatch(/:$/);
  });

  it('drops full-width rows and empty values instead of inventing fields', async () => {
    await load('detalle-reconocimiento');
    const fields = await extractDetailFields(page);
    expect(fields.map((f) => f.label)).not.toContain('Vacío');
    expect(fields.some((f) => f.label.includes('ocupa toda la fila'))).toBe(false);
  });

  it('returns nothing rather than guessing when the layout has no pairs', async () => {
    await load('detalle-sin-pares');
    expect(await extractDetailFields(page)).toEqual([]);
  });
});

// The EnProd* sections (cursos, software, eventos) lay a record out as a row of
// bold captions followed by a row of values. Pairing cells inside a row there
// produced nonsense like "Ciudad = Disponibilidad", and made every check of what
// an update had stored fail.
describe('extractDetailFields on a record laid out in caption rows', () => {
  it('pairs a caption row with the values on the row below it', async () => {
    await load('detalle-software');
    const byLabel = Object.fromEntries(
      (await extractDetailFields(page)).map((f) => [f.label, f.value])
    );

    expect(byLabel['Ciudad']).toBe('Villa Ejemplo');
    expect(byLabel['Disponibilidad']).toBe('Restringido');
  });

  it('reads the nested table CvLAC uses for multi-column blocks', async () => {
    await load('detalle-software');
    const byLabel = Object.fromEntries(
      (await extractDetailFields(page)).map((f) => [f.label, f.value])
    );

    expect(byLabel['Año(*)']).toBe('2021');
    expect(byLabel['Mes']).toBe('Marzo');
  });

  it('pairs a caption that occupies its whole row with the value below', async () => {
    await load('detalle-software');
    const byLabel = Object.fromEntries(
      (await extractDetailFields(page)).map((f) => [f.label, f.value])
    );

    expect(byLabel['Nombre del software']).toBe('Catálogo de Rutas Urbanas');
    expect(byLabel['Tipo de software']).toBe('Computacional');
    expect(byLabel['Sitio web (URL)']).toBe('https://example.org/rutas');
  });

  it('never pairs one caption with another', async () => {
    await load('detalle-software');
    const fields = await extractDetailFields(page);

    expect(fields.map((f) => f.value)).not.toContain('Disponibilidad');
    expect(fields.map((f) => f.value)).not.toContain('Mes');
  });

  it('reads a caption row padded with spacer cells', async () => {
    await load('detalle-curso');
    const byLabel = Object.fromEntries(
      (await extractDetailFields(page)).map((f) => [f.label, f.value])
    );

    expect(byLabel['Tipo de producto']).toBe('Extensión extracurricular');
    expect(byLabel['Año']).toBe('2020');
    expect(byLabel['Mes']).toBe('Noviembre');
  });

  it('leaves out a caption whose value is empty', async () => {
    await load('detalle-software');
    const fields = await extractDetailFields(page);

    expect(fields.map((f) => f.label)).not.toContain('País(*)');
  });

  it('pairs plain-text caption rows from older record pages', async () => {
    await page.setContent(`
      <table>
        <tr><td>Año</td><td>Mes</td><td>Sitio web (URL)</td><td>DOI</td></tr>
        <tr><td>2020</td><td>Noviembre</td><td>https://example.org</td><td>10.1234/example</td></tr>
      </table>`);
    const byLabel = Object.fromEntries((await extractDetailFields(page)).map((f) => [f.label, f.value]));

    expect(byLabel).toMatchObject({
      Año: '2020',
      Mes: 'Noviembre',
      'Sitio web (URL)': 'https://example.org',
      DOI: '10.1234/example',
    });
    expect(Object.values(byLabel)).not.toContain('DOI');
  });

  it('separates an inline label and value in the same cell', async () => {
    await page.setContent('<table><tr><td>Municipio Cúcuta</td><td><b>País</b> Colombia</td></tr></table>');
    const byLabel = Object.fromEntries((await extractDetailFields(page)).map((f) => [f.label, f.value]));

    expect(byLabel).toMatchObject({ Municipio: 'Cúcuta', País: 'Colombia' });
  });

  it('does not split a value that starts with an inline caption without a separator', async () => {
    await page.setContent('<table><tr><td>MunicipioCúcuta</td></tr></table>');

    expect(await extractDetailFields(page)).toEqual([]);
  });

  it('keeps compound labels intact instead of splitting on a generic prefix', async () => {
    await page.setContent(`
      <table><tr>
        <td>Nombre Comercial del producto</td><td>Producto de prueba</td>
        <td>Título del artículo</td><td>Artículo de prueba</td>
      </tr></table>`);
    const byLabel = Object.fromEntries((await extractDetailFields(page)).map((f) => [f.label, f.value]));

    expect(byLabel).toMatchObject({
      'Nombre Comercial del producto': 'Producto de prueba',
      'Título del artículo': 'Artículo de prueba',
    });
    expect(byLabel).not.toHaveProperty('Nombre');
    expect(byLabel).not.toHaveProperty('Título');
  });

  it('recognizes project and event captions needed for field comparison', async () => {
    await page.setContent(`
      <table>
        <tr><td><b>Tipo de proyecto</b></td><td>Investigación y desarrollo</td></tr>
        <tr><td><b>Resumen del proyecto</b></td><td>Resumen del proyecto de ejemplo</td></tr>
        <tr><td><b>Lugar del evento</b></td><td>Auditorio de ejemplo</td></tr>
        <tr><td><b>Resumen del evento</b></td><td>Resumen del evento de ejemplo</td></tr>
        <tr><td><b>Ciudad del evento</b></td><td>Ciudad de ejemplo</td></tr>
      </table>`);
    const byLabel = Object.fromEntries((await extractDetailFields(page)).map((field) => [field.label, field.value]));

    expect(byLabel).toMatchObject({
      'Tipo de proyecto': 'Investigación y desarrollo',
      'Resumen del proyecto': 'Resumen del proyecto de ejemplo',
      'Lugar del evento': 'Auditorio de ejemplo',
      'Resumen del evento': 'Resumen del evento de ejemplo',
      'Ciudad del evento': 'Ciudad de ejemplo',
    });
  });
});

describe('finding the Detalles link', () => {
  it('resolves a row by its label, ignoring case and accents', async () => {
    await load('reconocimientos');
    const href = await findRowActionHref(page, 1, 'mencion de honor en innovacion', 'Detalles');
    expect(href).toMatch(/detalle\.do\?id=1/);
  });

  it('tells Detalles apart from Editar and Eliminar in the same row', async () => {
    await load('reconocimientos');
    expect(await findRowActionHref(page, 1, 'Beca de Excelencia Académica', 'Editar')).toMatch(
      /edit\.do\?id=2/
    );
    expect(await findRowActionHref(page, 1, 'Beca de Excelencia Académica', 'Eliminar')).toMatch(
      /confirmDelete\.do\?id=2/
    );
  });

  it('returns null when no row carries the label, so the tool can say so', async () => {
    await load('reconocimientos');
    expect(await findRowActionHref(page, 1, 'No existe este ítem', 'Detalles')).toBeNull();
  });
});

describe('SECTION_LIST', () => {
  // update-section and read-cvlac-detail both locate rows through this map; a
  // section missing from it would make one of them fail at runtime only.
  it('covers every section the server accepts', () => {
    expect(Object.keys(SECTION_LIST).sort()).toEqual(Object.keys(SECTION_SCHEMAS).sort());
  });

  it('reads formación by its degree column, not the institution one', () => {
    expect(SECTION_LIST.formacion.matchCellIndex).toBe(5);
  });

  it('skips the generated DataTables index cell before the book title', () => {
    expect(SECTION_LIST.libros.matchCellIndex).toBe(1);
    expect(SECTION_LIST.capitulos.matchCellIndex).toBe(1);
  });
});

describe('batched detail reads used by diff', () => {
  it('walks a section list once and reads each requested detail page', async () => {
    const batchPage = await browser.newPage();
    const softwareList = readFileSync(join(FIXTURES, 'software.html'), 'utf8');
    let listVisits = 0;
    let detailVisits = 0;
    await batchPage.route('https://scienti.minciencias.gov.co/cvlac/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/EnProdSoftware/all.do')) {
        listVisits++;
        await route.fulfill({ status: 200, contentType: 'text/html', body: softwareList });
      } else if (url.pathname.endsWith('/EnProdSoftware/detalle.do')) {
        detailVisits++;
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<table><tr><td><b>Sitio web (URL)</b></td><td>https://example.org/software</td></tr></table>',
        });
      } else {
        await route.abort();
      }
    });
    const login = vi.spyOn(session, 'login').mockResolvedValue();
    const getPage = vi.spyOn(session, 'getPage').mockResolvedValue(batchPage);

    try {
      const result = await readCvlacDetailsTool('software', [
        'Biblioteca de Componentes Accesibles',
        'Simulador de Rutas Urbanas',
      ]);
      expect(listVisits).toBe(1);
      expect(detailVisits).toBe(2);
      expect(result['biblioteca de componentes accesibles']).toMatchObject({
        found: true,
        fields: [{ label: 'Sitio web (URL)', value: 'https://example.org/software' }],
      });
    } finally {
      login.mockRestore();
      getPage.mockRestore();
      await batchPage.close().catch(() => undefined);
    }
  });

  it('refuses duplicate labels and does not open either record page', async () => {
    const batchPage = await browser.newPage();
    let detailVisits = 0;
    await batchPage.route('https://scienti.minciencias.gov.co/cvlac/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/EnProdSoftware/all.do')) {
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<table><tr class="odd"><td>1</td><td>Duplicado</td><td>2024</td><td>Computacional</td><td><a href="/cvlac/EnProdSoftware/detalle.do?id=1">Detalles</a></td></tr><tr class="even"><td>2</td><td>Duplicado</td><td>2023</td><td>Multimedia</td><td><a href="/cvlac/EnProdSoftware/detalle.do?id=2">Detalles</a></td></tr></table>',
        });
      } else if (url.pathname.endsWith('/EnProdSoftware/detalle.do')) {
        detailVisits++;
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<p>should not open</p>' });
      } else {
        await route.abort();
      }
    });
    const login = vi.spyOn(session, 'login').mockResolvedValue();
    const getPage = vi.spyOn(session, 'getPage').mockResolvedValue(batchPage);

    try {
      const result = await readCvlacDetailsTool('software', ['Duplicado']);
      expect(result.duplicado.found).toBe(false);
      expect(result.duplicado.message).toMatch(/2 filas/);
      expect(detailVisits).toBe(0);
    } finally {
      login.mockRestore();
      getPage.mockRestore();
      await batchPage.close().catch(() => undefined);
    }
  });

  it('refuses a detail link outside CvLAC before navigating to it', async () => {
    const batchPage = await browser.newPage();
    const requestedHosts: string[] = [];
    batchPage.on('request', (request) => requestedHosts.push(new URL(request.url()).hostname));
    await batchPage.route('https://scienti.minciencias.gov.co/cvlac/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/EnProdSoftware/all.do')) {
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<table><tr class="odd"><td>1</td><td>Software seguro</td><td>2024</td><td>Computacional</td><td><a href="https://evil.example/detail">Detalles</a></td></tr></table>',
        });
      } else {
        await route.abort();
      }
    });
    const login = vi.spyOn(session, 'login').mockResolvedValue();
    const getPage = vi.spyOn(session, 'getPage').mockResolvedValue(batchPage);

    try {
      const result = await readCvlacDetailsTool('software', ['Software seguro']);
      expect(result['software seguro'].found).toBe(false);
      expect(requestedHosts).toEqual(['scienti.minciencias.gov.co']);
    } finally {
      login.mockRestore();
      getPage.mockRestore();
      await batchPage.close().catch(() => undefined);
    }
  });
});
