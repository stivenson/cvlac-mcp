import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import { extractFormacionFromPage } from '../src/extractors/cvlac/formacion.js';
import { extractExperienciaFromPage } from '../src/extractors/cvlac/experiencia.js';
import { extractCursosFromPage } from '../src/extractors/cvlac/cursos.js';
import { extractReconocimientosFromPage } from '../src/extractors/cvlac/reconocimientos.js';
import { extractProyectosFromPage } from '../src/extractors/cvlac/proyectos.js';
import { extractSoftwareFromPage } from '../src/extractors/cvlac/software.js';
import { extractEventosFromPage } from '../src/extractors/cvlac/eventos.js';
import { readRowsByHeader, titleOf } from '../src/extractors/cvlac/productos.js';
import { readRows, extractList } from '../src/extractors/cvlac/rows.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cvlac');

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, `${name}.html`), 'utf-8');
}

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  page = await browser.newPage();
}, 60000);

afterAll(async () => {
  await browser?.close();
});

/** Loads a fixture into the page so the extractor sees the same DOM CvLAC would produce. */
async function load(name: string): Promise<void> {
  await page.setContent(fixture(name));
}

describe('readRows', () => {
  it('reads only tr.odd/tr.even, skipping the header row', async () => {
    await load('formacion');
    const rows = await readRows(page);
    expect(rows).toHaveLength(3);
    expect(rows[0][0]).toBe('1');
  });

  it('collapses whitespace inside cells', async () => {
    await page.setContent('<table><tr class="odd"><td>1</td><td>  Un\n  ítem  </td></tr></table>');
    const rows = await readRows(page);
    expect(rows[0][1]).toBe('Un ítem');
  });

  it('returns nothing when the row classes are not the ones CvLAC uses', async () => {
    await load('layout-cambiado');
    expect(await readRows(page)).toHaveLength(0);
  });
});

describe('extractFormacionFromPage', () => {
  it('reads institución from column 4 and programa from column 5', async () => {
    await load('formacion');
    const items = await extractFormacionFromPage(page);
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({
      institution: 'Universidad Nacional de Colombia',
      degree: 'Maestría en Ciencia de Datos',
      period: '2018-2020',
    });
  });

  it('builds the period from the start and graduation year columns', async () => {
    await load('formacion');
    const items = await extractFormacionFromPage(page);
    expect(items[1].period).toBe('2010-2015');
  });
});

describe('extractExperienciaFromPage', () => {
  it('reads the company and leaves role empty (the list view has no cargo column)', async () => {
    await load('experiencia');
    const items = await extractExperienciaFromPage(page);
    expect(items).toHaveLength(3);
    expect(items[0].company).toBe('Empresa Ejemplo S.A.S.');
    expect(items[0].role).toBe('');
    expect(items[0].period).toBe('2021-2025');
  });
});

describe('product list title mapping', () => {
  it('recognizes CvLAC thesis column "Trabajo/tutoría dirigida"', async () => {
    await page.setContent(`
      <table class="table">
        <thead><tr><th>Trabajo/tutoría dirigida</th><th>Tipo de producto</th><th>Año</th><th>Detalles</th><th>Editar</th><th>Eliminar</th></tr></thead>
        <tbody><tr class="odd"><td>Tesis ficticia de prueba</td><td>Trabajo de grado</td><td>2024</td><td>Detalles</td><td>Editar</td><td>Eliminar</td></tr></tbody>
      </table>`);

    const rows = await readRowsByHeader(page);
    expect(rows).toHaveLength(1);
    expect(titleOf(rows[0])).toBe('Tesis ficticia de prueba');
  });

  it('reads books from CvLAC DataTables without row classes and skips the generated index', async () => {
    await page.setContent(`
      <table class="dataTables dataTable">
        <thead><tr><th>Título del libro</th><th>Año</th><th>Categoría</th><th>Detalles</th><th>Editar</th><th>Eliminar</th></tr></thead>
        <tbody><tr><td>1</td><td>Libro ficticio de prueba</td><td>2024</td><td>Editorial internacional</td><td>Detalles</td><td>Editar</td><td>Eliminar</td></tr></tbody>
      </table>
    `);
    const rows = await readRowsByHeader(page);
    expect(rows).toEqual([{
      'titulo del libro': 'Libro ficticio de prueba',
      ano: '2024',
      categoria: 'Editorial internacional',
    }]);
    expect(titleOf(rows[0])).toBe('Libro ficticio de prueba');
  });
});

describe('extractCursosFromPage', () => {
  it('reads name and year', async () => {
    await load('cursos');
    const items = await extractCursosFromPage(page);
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({ name: 'Taller de Introducción a la Programación', date: '2024' });
  });
});

describe('extractReconocimientosFromPage', () => {
  it('reads column 2 as the year, not as a description', async () => {
    await load('reconocimientos');
    const items = await extractReconocimientosFromPage(page);
    expect(items).toEqual([
      { title: 'Mención de Honor en Innovación', year: '2024' },
      { title: 'Beca de Excelencia Académica', year: '2018' },
    ]);
  });
});

describe('project, software and event list extractors', () => {
  it('extractProyectosFromPage reads the fields shown in the list', async () => {
    await load('proyectos');
    const items = await extractProyectosFromPage(page);
    expect(items).toEqual([
      { title: 'Plataforma de Analítica Regional', startYear: '2023', category: 'Investigación y desarrollo' },
      { title: 'Sistema de Monitoreo Ambiental', startYear: '2021', category: 'Extensión y responsabilidad social' },
    ]);
  });

  it('extractSoftwareFromPage reads the fields shown in the list', async () => {
    await load('software');
    const items = await extractSoftwareFromPage(page);
    expect(items).toEqual([
      { name: 'Biblioteca de Componentes Accesibles', year: '2024', category: 'Computacional' },
      { name: 'Simulador de Rutas Urbanas', year: '2022', category: 'Multimedia' },
    ]);
  });

  it('extractEventosFromPage reads names and start dates', async () => {
    await load('eventos');
    const items = await extractEventosFromPage(page);
    expect(items).toEqual([
      { name: 'Congreso Nacional de Ingeniería', startDate: '10/05/2024' },
      { name: 'Simposio de Biología Andina', startDate: '02/09/2022' },
    ]);
  });
});

describe('degenerate pages', () => {
  it('returns an empty list for a section with no records', async () => {
    await load('vacio');
    expect(await extractCursosFromPage(page)).toEqual([]);
  });

  it('returns an empty list when the markup changed, rather than throwing', async () => {
    await load('layout-cambiado');
    expect(await extractFormacionFromPage(page)).toEqual([]);
    expect(await extractEventosFromPage(page)).toEqual([]);
  });

  it('drops rows whose label cell is empty', async () => {
    await page.setContent(
      '<table>' +
        '<tr class="odd"><td>1</td><td></td><td>2024</td></tr>' +
        '<tr class="even"><td>2</td><td>Curso real</td><td>2023</td></tr>' +
        '</table>'
    );
    const items = await extractCursosFromPage(page);
    expect(items).toEqual([{ name: 'Curso real', date: '2023' }]);
  });
});

describe('extractList across pages', () => {
  // No gap between navigations here: real pacing is irrelevant to whether
  // paging is read correctly, and would only slow the suite down.
  process.env.CVLAC_MIN_REQUEST_GAP_MS = '0';
  process.env.CVLAC_REQUEST_JITTER_MS = '0';

  it('returns rows beyond the first 15', async () => {
    const TOTAL = 40;
    await page.route('https://scienti.minciencias.gov.co/cvlac/EnPaged/**', (route) => {
      const url = new URL(route.request().url());
      const mr = Number(url.searchParams.get('paged_all_mr_') ?? 15);
      const p = Number(url.searchParams.get('paged_all_p_') ?? 1);
      const from = (p - 1) * mr + 1;
      const to = Math.min(p * mr, TOTAL);
      let rows = '';
      for (let n = from; n <= to; n++) rows += `<tr class="odd"><td>${n}</td><td>Obra ${n}</td><td>2020</td></tr>`;
      return route.fulfill({
        contentType: 'text/html',
        body: `<table class="table" id="paged_all">${rows}<tr class="statusBar"><td>Resultados ${from} - ${to} de ${TOTAL}.</td></tr></table>`,
      });
    });
    const items = await extractList(
      page,
      'test',
      'https://scienti.minciencias.gov.co/cvlac/EnPaged/all.do',
      3,
      (cells) => ({ name: cells[1] })
    );
    expect(items).toHaveLength(40);
    expect(items[39]).toEqual({ name: 'Obra 40' });
  });
});
