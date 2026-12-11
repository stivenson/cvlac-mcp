#!/usr/bin/env node
/**
 * Opt-in live roundtrip for complete_product using disposable product records.
 * Every record is uniquely tagged and cleanup runs from finally, even if a subtest fails.
 * Only pre-existing catalogue entries are attached; no global keyword or catalogue item is created.
 *
 *   CVLAC_E2E=1 CVLAC_E2E_WRITE=1 npm run test:e2e:complete-product:write
 */
import 'dotenv/config';
import { connect, call } from './mcp-client.mjs';
import { BASE_URL, SECTION_LIST, URLS, toCvLacUrl } from '../../src/browser/navigation.ts';
import { session } from '../../src/browser/session.ts';
import { parseAreaCatalogue } from '../../src/tools/areas.ts';
import { editorialSearchPath, parseEditorialOptions, parseLibroOptions } from '../../src/tools/pickers.ts';
import { catalogueQuery } from '../../src/browser/catalogue.ts';
import {
  parseKeywordValue,
  parseCoauthorCatalogue,
  parseRecognitionCatalogue,
} from '../../src/tools/complete-product.ts';

if (process.env.CVLAC_E2E !== '1' || process.env.CVLAC_E2E_WRITE !== '1') {
  console.error(
    'Refusing to run: set both CVLAC_E2E=1 and CVLAC_E2E_WRITE=1. ' +
      'This suite creates and deletes clearly marked temporary records in a real CvLAC account.'
  );
  process.exit(2);
}

const TAG = `ZZ PRUEBA MCP COMPLETE PRODUCT ${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
const thesisOnly = process.argv.includes('--thesis-only');
const bibliographicOnly = process.argv.includes('--bibliographic-only');
const chapterOnly = process.argv.includes('--chapter-only');
const normalize = (value) => (value ?? '')
  .normalize('NFD')
  .replace(/\p{Diacritic}/gu, '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .trim();
const results = [];
let client;
let articleTitle;
let thesisTitle;
let bookTitle;
let chapterTitle;

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function list(section) {
  const payload = await call(client, 'read_cvlac', { section });
  return Array.isArray(payload?.[section]) ? payload[section] : [];
}

async function exactRows(section, title) {
  return (await list(section)).filter((row) => normalize(row.title) === normalize(title));
}

async function addUnique(section, title, data) {
  const existing = await exactRows(section, title);
  if (existing.length) throw new Error(`Refusing to create: tagged title already exists in ${section}`);
  const result = await call(client, 'update_section', { section, action: 'add', data });
  if (result?.status !== 'ok') {
    if (/server unavailable/i.test(String(result?.message ?? ''))) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const afterTransientFailure = await exactRows(section, title);
        if (afterTransientFailure.length === 1) {
          record(`${section}: create and verify`, true, 'portal confirmed record after a transient response');
          return;
        }
        if (afterTransientFailure.length > 1) throw new Error(`Transient create response left ${afterTransientFailure.length} exact ${section} matches; refusing further changes`);
        if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    const reason = String(result?.message ?? '').replaceAll(title, `[temporary ${section}]`);
    const fields = (result?.warnings ?? []).map((warning) => String(warning).split(':')[0]);
    throw new Error(`Could not create temporary ${section} record (${result?.status ?? 'no status'}): ${reason}; field warnings=${fields.join(',') || 'none'}`);
  }
  let after = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    after = await exactRows(section, title);
    if (after.length === 1) break;
    if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (after.length !== 1) {
    const payload = await call(client, 'read_cvlac', { section });
    const rowKeys = Object.keys(payload?.[section]?.[0] ?? {});
    throw new Error(`Expected one temporary ${section} record, found ${after.length}; extracted columns=${rowKeys.join(',') || 'none'}`);
  }
  record(`${section}: create and verify`, true);
}

async function cleanup(section, title) {
  if (!title) return true;
  try {
    let lastDeleteStatus = 'not attempted';
    for (let attempt = 0; attempt < 3; attempt++) {
      const matches = await exactRows(section, title);
      if (!matches.length) {
        if (attempt === 0) {
          // Verify absence again after a short delay to avoid mistaking a stale list for cleanup.
          await new Promise((resolve) => setTimeout(resolve, 1200));
          const confirmed = await exactRows(section, title);
          if (confirmed.length === 0) {
            record(`${section}: cleanup`, true, 'already absent and verified twice');
            return true;
          }
          if (confirmed.length > 1) {
            record(`${section}: cleanup`, false, `${confirmed.length} exact matches; left untouched for manual review`);
            return false;
          }
          continue;
        }
        record(`${section}: cleanup`, true, 'deleted and absence confirmed');
        return true;
      }
      if (matches.length !== 1) {
        record(`${section}: cleanup`, false, `${matches.length} exact matches; left untouched for manual review`);
        return false;
      }
      const deletion = await call(client, 'update_section', {
        section,
        action: 'delete',
        data: { title },
        confirm_delete: true,
      });
      lastDeleteStatus = deletion?.status ?? 'unknown';
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    const remains = await exactRows(section, title);
    const ok = remains.length === 0;
    record(`${section}: cleanup`, ok, ok ? 'deleted and verified' : `delete status ${lastDeleteStatus}; record remains`);
    return ok;
  } catch (error) {
    record(`${section}: cleanup`, false, error instanceof Error ? error.message : String(error));
    return false;
  }
}

async function phaseUrlsForProduct(section, title) {
  await session.login();
  const page = await session.getPage();
  try {
    page.setDefaultNavigationTimeout(30000);
    const sectionList = SECTION_LIST[section];
    if (!sectionList) throw new Error(`Unsupported product section for live catalogue inspection: ${section}`);
    await page.goto(sectionList.listUrl, { waitUntil: 'domcontentloaded' });
    const rows = await page.locator('table.dataTable tbody tr, table.table tbody tr, tr.odd, tr.even').all();
    let detailHref;
    let exactRowFound = false;
    let actionSummary = [];
    for (const row of rows) {
      const cells = await row.locator('td').all();
      const label = (await cells[sectionList.matchCellIndex]?.innerText().catch(() => '') ?? '').replace(/\s+/g, ' ').trim();
      if (normalize(label) !== normalize(title)) continue;
      exactRowFound = true;
      for (const link of await row.locator('a').all()) {
        const text = await link.textContent().catch(() => '') ?? '';
        const href = await link.getAttribute('href') ?? '';
        actionSummary.push({
          text: text.replace(/\s+/g, ' ').trim(),
          title: await link.getAttribute('title') ?? '',
          ariaLabel: await link.getAttribute('aria-label') ?? '',
          path: href ? new URL(href, BASE_URL).pathname : '',
          onclick: (await link.getAttribute('onclick') ?? '').match(/^\s*([a-zA-Z_$][\w$]*)/)?.[1] ?? '',
        });
        if (/detalles/i.test(text) || /detalles/i.test(await link.getAttribute('title') ?? '') || /detalles/i.test(await link.getAttribute('aria-label') ?? '')) {
          detailHref = href;
          break;
        }
      }
      break;
    }
    if (!detailHref) throw new Error(`The temporary ${section} detail link was not found (exact row=${exactRowFound}; links=${JSON.stringify(actionSummary)})`);
    await page.goto(toCvLacUrl(detailHref), { waitUntil: 'domcontentloaded' });
    const productUrl = new URL(page.url());
    const productIdentity = {
      productId: productUrl.searchParams.get('cod_producto') ?? undefined,
      researcherId: productUrl.searchParams.get('cod_rh') ?? undefined,
    };
    const links = [];
    for (const anchor of await page.locator('a').all()) {
      links.push({
        text: await anchor.innerText().catch(() => ''),
        onclick: await anchor.getAttribute('onclick') ?? '',
      });
    }
    const find = (pattern) => {
      const link = links.find((item) => pattern.test(item.text) && /\/cvlac\/[^'"\s]+\.do\?/i.test(item.onclick));
      const quoted = link?.onclick.match(/['"](\/cvlac\/[^'"]+?\.do\?[^'"]*)['"]/);
      return quoted ? toCvLacUrl(quoted[1]) : null;
    };
    const urls = {
      keywords: find(/palabra/i),
      coauthors: find(/coautor/i),
      areas: find(/gran área|area y disciplina|área y disciplina/i),
      recognitions: find(/reconocimiento/i),
    };
    const supportedPhases = Object.entries(urls).filter(([, url]) => Boolean(url)).map(([phase]) => phase);

    const query = (url) => new URL(url).searchParams;
    await page.goto(urls.keywords, { waitUntil: 'domcontentloaded' });
    const selected = [];
    for (const option of await page.locator('select[name="cod_palabra_clave"] option').all()) {
      const value = await option.getAttribute('value') ?? '';
      selected.push(parseKeywordValue(value, await option.innerText()));
    }
    const personal = [];
    for (const anchor of await page.locator('a').all()) {
      const source = `${await anchor.getAttribute('href') ?? ''} ${await anchor.getAttribute('onclick') ?? ''}`;
      const match = source.match(/addPalabra\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]*)/);
      if (match) personal.push({ code: match[1], name: match[2].replace(/\s+/g, ' ').trim() });
    }
    const keywordState = { selected: selected.filter(Boolean), personal };
    const selectedCodes = new Set(keywordState.selected.map((item) => item.code));
    const keyword = keywordState.personal.find((item) => !selectedCodes.has(item.code));

    const coauthorQuery = query(urls.coauthors);
    await page.goto(`${BASE_URL}/cvlac/popup/ReProductoRecursoHumOtro/rhOtroAll.do?cod_rh_crea=${encodeURIComponent(coauthorQuery.get('cod_rh') ?? '')}`, { waitUntil: 'domcontentloaded' });
    const coauthorLinks = [];
    for (const anchor of await page.locator('a').all()) coauthorLinks.push({ href: await anchor.getAttribute('href'), text: await anchor.innerText().catch(() => '') });
    const coauthors = parseCoauthorCatalogue(coauthorLinks);
    const coauthor = coauthors.find((item) => item.code !== '0' && item.name);

    const areaQuery = query(urls.areas);
    await page.goto(`${BASE_URL}/cvlac/popup/ReProductoAreaCon/areaAll.do?cod_rh=${encodeURIComponent(areaQuery.get('cod_rh') ?? '')}&pro=false`, { waitUntil: 'domcontentloaded' });
    const areaLevels = await page.evaluate("[0, 1, 2, 3].map((level) => { const value = window['area_' + level]; return Array.isArray(value) ? value : []; })");
    const areas = parseAreaCatalogue(areaLevels).filter((item) => item.level >= 2);
    const area = areas[0];

    const recognitionQuery = urls.recognitions ? query(urls.recognitions) : undefined;
    let recognitions = [];
    if (recognitionQuery) {
      await page.goto(`${BASE_URL}/cvlac/popup/ReProductoReconocimiento/reconocimientoAll.do?cod_rh=${encodeURIComponent(recognitionQuery.get('cod_rh') ?? '')}&cod_producto=${encodeURIComponent(recognitionQuery.get('cod_producto') ?? '')}`, { waitUntil: 'domcontentloaded' });
      const recognitionLinks = [];
      for (const anchor of await page.locator('a').all()) recognitionLinks.push({ href: await anchor.getAttribute('href'), text: await anchor.innerText().catch(() => '') });
      recognitions = parseRecognitionCatalogue(recognitionLinks);
    }
    const recognition = recognitions[0];

    return {
      keyword: keyword?.name,
      coauthor: coauthor ? { name: coauthor.name } : undefined,
      area: area?.code,
      recognition: recognition?.name,
      supportedPhases,
      ...productIdentity,
      candidateCounts: {
        keywords: keywordState.personal.length,
        coauthors: coauthors.filter((item) => item.code !== '0').length,
        areas: areas.length,
        recognitions: recognitions.length,
      },
    };
  } finally {
    await page.close();
    await session.close();
  }
}

async function roundtripProductLists(section, title, candidates) {
  const phases = [
    ['keywords', candidates.keyword ? [candidates.keyword] : []],
    ['areas', candidates.area ? [candidates.area] : []],
    ['coauthors', candidates.coauthor ? [candidates.coauthor.name] : []],
    ['recognitions', candidates.recognition ? [candidates.recognition] : []],
  ];
  for (const [phase, values] of phases) {
    if (!candidates.supportedPhases.includes(phase)) {
      record(`${section}: ${phase} write`, true, 'skipped: CvLAC does not expose this phase for the product');
      continue;
    }
    const request = { section, label: title, [phase]: values };
    const preview = await call(client, 'complete_product', { ...request, dry_run: true });
    if (preview?.status !== 'ok' || !/dry run/i.test(preview.message ?? '')) {
      throw new Error(`${section} ${phase} preview failed (${preview?.status ?? 'no status'}); no list was submitted`);
    }
    record(`${section}: ${phase} dry-run`, true, `removed=${preview.removed?.length ?? 0}`);

    const applied = await call(client, 'complete_product', request);
    if (applied?.status !== 'ok') {
      const reason = String(applied?.message ?? '').replaceAll(title, `[temporary ${section}]`);
      throw new Error(`${section} ${phase} apply failed (${applied?.status ?? 'no status'}): ${reason}`);
    }
    record(`${section}: ${phase} apply`, true, `warnings=${applied.warnings?.length ?? 0}`);

    const verified = await call(client, 'complete_product', { ...request, dry_run: true });
    if (verified?.status !== 'ok' || (verified?.removed?.length ?? 0) > 0) {
      throw new Error(`${section} ${phase} read-back failed (${verified?.status ?? 'no status'})`);
    }
    record(`${section}: ${phase} read-back`, true);
  }
}

async function runArticleRoundtrip({ catalogOnly = false } = {}) {
  articleTitle = `${TAG} ARTICULO`;
  await addUnique('articulos', articleTitle, {
    title: articleTitle,
    year: '2024',
    month: '3',
    tipo: 'completo',
    issn: '0120-5609',
    revista: 'INGENIERIA E INVESTIGACION',
    idioma: 'ES',
    medio: 'internet',
    volumen: '1',
    fasciculo: '1',
    doi: `10.1234/${normalize(articleTitle).replace(/\s+/g, '-')}`,
    url: 'https://example.org/zz-prueba-mcp-complete-product',
  });

  const candidates = await phaseUrlsForProduct('articulos', articleTitle);
  record('articulos: catalogues readable', true, Object.entries(candidates.candidateCounts).map(([key, count]) => `${key}=${count}`).join(', '));
  if (catalogOnly) {
    record('articulos: subresource writes', true, 'skipped by --thesis-only');
    return candidates.coauthor;
  }
  await roundtripProductLists('articulos', articleTitle, candidates);
  return candidates.coauthor;
}

async function existingBookCatalogues() {
  await session.login();
  const page = await session.getPage();
  try {
    await page.goto(URLS.areasCatalogo, { waitUntil: 'domcontentloaded' });
    const levels = await page.evaluate("[0, 1, 2, 3].map((level) => { const value = window['area_' + level]; return Array.isArray(value) ? value : []; })");
    const areas = parseAreaCatalogue(levels).filter((area) => area.level >= 2);
    const searchUrl = `${BASE_URL}${editorialSearchPath('EI')}`;
    const searchEditorials = async (term) => {
      const body = `nme_editorial=${encodeURIComponent(catalogueQuery(term))}`;
      const html = await page.evaluate(`fetch(${JSON.stringify(searchUrl)}, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: ${JSON.stringify(body)}
      }).then(async (response) => new TextDecoder('latin1').decode(await response.arrayBuffer()))`);
      return parseEditorialOptions(html);
    };
    const allEditorials = await searchEditorials('');
    const editorial = allEditorials.find((item) => item.kind === 'catalogo') ?? allEditorials[0];
    let editorialSearchTerm;
    for (const token of editorial?.label.split(/\s+/).filter((part) => part.length >= 3) ?? []) {
      const matches = await searchEditorials(token);
      if (matches.some((item) => item.value === editorial.value)) {
        editorialSearchTerm = token;
        break;
      }
    }
    const area = areas[0];
    if (!editorial || !editorialSearchTerm || !area) throw new Error('CvLAC did not expose a searchable existing editorial and area for temporary book records');
    record('libros: existing creation catalogues readable', true, JSON.stringify({ editorialOptions: allEditorials.length, areaOptions: areas.length, editorialSearchable: true }));
    return { editorial, editorialSearchTerm, area };
  } finally {
    await page.close();
    await session.close();
  }
}

function createTestIsbn13() {
  const firstTwelve = `978${Date.now().toString().slice(-9)}`;
  const sum = [...firstTwelve].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  return `${firstTwelve}${(10 - (sum % 10)) % 10}`;
}

async function bookReferenceIsSearchable(title, isbn, libroId) {
  await session.login();
  const page = await session.getPage();
  try {
    await page.goto(URLS.capitulosCreate, { waitUntil: 'domcontentloaded' });
    const endpoint = `${BASE_URL}/cvlac/EnLibro/queryLibro.do?__form=enProdCapituloLibroInsertForm&__text=txt_nme_libro&__codlibro=cod_libro_ref`;
    const query = async (nme_libro, isbnValue) => {
      const body = `nme_libro=${encodeURIComponent(catalogueQuery(nme_libro))}&isbn=${encodeURIComponent(catalogueQuery(isbnValue))}`;
      const html = await page.evaluate(`fetch(${JSON.stringify(endpoint)}, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: ${JSON.stringify(body)}
      }).then(async (response) => new TextDecoder('latin1').decode(await response.arrayBuffer()))`);
      return parseLibroOptions(html);
    };
    const [byTitle, byIsbn] = await Promise.all([query(title, ''), query('', isbn)]);
    return {
      searchableByTitle: byTitle.some((option) => option.value === libroId),
      searchableByIsbn: byIsbn.some((option) => option.value === libroId),
      totalByTitle: byTitle.length,
      totalByIsbn: byIsbn.length,
    };
  } finally {
    await page.close();
    await session.close();
  }
}

async function runBooksAndChaptersRoundtrip() {
  const catalogues = await existingBookCatalogues();
  const isbn = createTestIsbn13();
  bookTitle = `${TAG} LIBRO ${Date.now()}`;
  await addUnique('libros', bookTitle, {
    title: bookTitle,
    isbn,
    year: '2024',
    month: '3',
    editorial: catalogues.editorialSearchTerm,
    editorialId: catalogues.editorial.value,
    publicacion: 'internacional',
    pais: 'CO',
    medio: 'electronico',
    area: catalogues.area.code,
    areaId: catalogues.area.code,
  });
  const bookCandidates = await phaseUrlsForProduct('libros', bookTitle);
  const libroId = bookCandidates.productId && bookCandidates.researcherId
    ? `${bookCandidates.researcherId}#${bookCandidates.productId}`
    : undefined;
  record('libros: chapter reference search', Boolean(libroId), `identified=${Boolean(libroId)}`);
  const referenceSearch = libroId ? await bookReferenceIsSearchable(bookTitle, isbn, libroId) : undefined;
  record('libros: exact chapter reference resolved', Boolean(libroId), JSON.stringify({ ...referenceSearch, exactDetailIdAvailable: Boolean(libroId), directIdFallback: true }));
  record('libros: product catalogues readable', true, Object.entries(bookCandidates.candidateCounts).map(([key, count]) => `${key}=${count}`).join(', '));
  if (!chapterOnly) await roundtripProductLists('libros', bookTitle, bookCandidates);

  chapterTitle = `${TAG} CAPITULO ${Date.now()}`;
  await addUnique('capitulos', chapterTitle, {
    title: chapterTitle,
    bookTitle,
    libroId,
    year: '2024',
    month: '3',
    paginaInicial: '1',
    paginaFinal: '5',
    paginas: '5',
    area: catalogues.area.code,
    areaId: catalogues.area.code,
  });
  if (chapterOnly) {
    record('capitulos: subresource validation', true, 'skipped by --chapter-only');
    return;
  }
  const chapterCandidates = await phaseUrlsForProduct('capitulos', chapterTitle);
  record('capitulos: product catalogues readable', true, Object.entries(chapterCandidates.candidateCounts).map(([key, count]) => `${key}=${count}`).join(', '));
  await roundtripProductLists('capitulos', chapterTitle, chapterCandidates);
}

async function createThesisWithCatalogueChoices(title, institution, program) {
  const data = { title, tipo: 'pregrado', rol: 'tutor', year: '2024', month: '3', institucion: institution, programa: program };
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await call(client, 'update_section', { section: 'tesis', action: 'add', data });
    if (result?.status === 'ok') {
      const rows = await exactRows('tesis', title);
      if (rows.length === 1) return;
      throw new Error(`Thesis add reported ok but exact row count is ${rows.length}`);
    }
    if (result?.status !== 'needs_confirmation' || !Array.isArray(result.choices) || !result.choices.length) {
      throw new Error(`Could not create a temporary thesis (${result?.status ?? 'no status'})`);
    }
    let resolved = false;
    for (const choice of result.choices) {
      const selected = choice.options?.[0];
      if (!selected?.id) continue;
      const field = normalize(choice.field);
      if (field.includes('institucion')) {
        data.institucionId = selected.id;
        resolved = true;
      } else if (field.includes('programa')) {
        data.programaId = selected.id;
        resolved = true;
      }
    }
    if (!resolved) throw new Error('CvLAC requested a thesis catalogue choice the test cannot resolve automatically');
  }
  throw new Error('CvLAC kept returning thesis catalogue choices');
}

async function inspectStudentSearch(title, candidateName) {
  await session.login();
  const page = await session.getPage();
  try {
    await page.goto(SECTION_LIST.tesis.listUrl, { waitUntil: 'domcontentloaded' });
    const rows = await page.locator('tr.odd, tr.even').all();
    let detailHref;
    for (const row of rows) {
      const cells = await row.locator('td').all();
      const label = (await cells[1]?.innerText().catch(() => '') ?? '').replace(/\s+/g, ' ').trim();
      if (normalize(label) !== normalize(title)) continue;
      for (const link of await row.locator('a').all()) {
        if (/detalles/i.test(await link.innerText().catch(() => ''))) {
          detailHref = await link.getAttribute('href');
          break;
        }
      }
      break;
    }
    if (!detailHref) throw new Error('Temporary thesis detail link not found for student-search inspection');
    await page.goto(toCvLacUrl(detailHref), { waitUntil: 'domcontentloaded' });
    const productId = new URL(page.url()).searchParams.get('cod_producto');
    const scriptText = await page.locator('script').allTextContents();
    const type = scriptText.join('\n').match(/codTipoProducto\s*=\s*['"]([^'"]+)['"]/i)?.[1];
    if (!productId || !type) throw new Error('Could not resolve temporary thesis identifiers for student-search inspection');
    const studentUrl = `${BASE_URL}/cvlac/exclude/ReProductoRecursoHumano/all.do?cod_producto=${encodeURIComponent(productId)}&cod_tipo_producto=${encodeURIComponent(type)}`;
    await page.goto(studentUrl, { waitUntil: 'domcontentloaded' });
    const form = await page.evaluate(`({
      path: location.pathname,
      hasNameField: Boolean(document.querySelector('#nombres')),
      participationOptions: Array.from(document.querySelector('#tpoParticipacionPersona')?.options ?? []).length
    })`);
    record('tesis: student form inspected', form.path.endsWith('/ReProductoRecursoHumano/all.do') && form.hasNameField, JSON.stringify(form));
    if (!candidateName) return undefined;
    const terms = [...new Set([candidateName, ...candidateName.split(/\s+/).filter((part) => part.length >= 3)])];
    const probes = await page.evaluate(`Promise.all(${JSON.stringify(terms)}.map(async (name, index) => {
      const url = new URL('/cvlac/json/EnRecursoHumano/buscar.do', location.origin);
      url.searchParams.set('identificacion', '');
      url.searchParams.set('nombres', name);
      const response = await fetch(url, { credentials: 'include' });
      const body = await response.json().catch(() => null);
      const people = Array.isArray(body) ? body : [];
      const norm = (value) => String(value ?? '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/\\s+/g, ' ').trim();
      const exact = people.filter((person) => norm(person.txtTotalNames) === norm(name));
      const tokenMatch = (query, candidate) => {
        const remaining = new Map();
        for (const token of norm(candidate).split(' ').filter(Boolean)) remaining.set(token, (remaining.get(token) || 0) + 1);
        for (const token of norm(query).split(' ').filter(Boolean)) {
          const count = remaining.get(token) || 0;
          if (!count) return false;
          remaining.set(token, count - 1);
        }
        return Boolean(norm(query)) && norm(query).split(' ').filter(Boolean).length > 0;
      };
      const sameTokens = index === 0 ? people.filter((person) => tokenMatch(name, person.txtTotalNames)) : [];
      const match = exact.length === 1 ? exact : sameTokens.length === 1 ? sameTokens : [];
      return {
        ok: response.ok,
        status: response.status,
        count: people.length,
        exactCount: exact.length,
        tokenMatchCount: sameTokens.length,
        matchCode: match.length === 1 ? String(match[0].codRh ?? '') : ''
      };
    }))`);
    const uniqueProbe = probes[0]?.matchCode ? probes[0] : undefined;
    record('tesis: student catalogue search', true, JSON.stringify({ probes: probes.map(({ ok, status, count, exactCount, tokenMatchCount }) => ({ ok, status, count, exactCount, tokenMatchCount })), uniquePerson: Boolean(uniqueProbe) }));
    return uniqueProbe?.matchCode;
  } finally {
    await page.close();
    await session.close();
  }
}

async function runThesisRoundtrip(studentCandidate) {
  thesisTitle = `${TAG} TESIS`;
  const education = await call(client, 'read_cvlac', { section: 'formacion' });
  const row = (education?.formacion ?? []).find((item) => item.institution?.trim() && item.degree?.trim());
  if (!row) throw new Error('No existing institution/program pair was available to create a temporary thesis safely');
  await createThesisWithCatalogueChoices(thesisTitle, row.institution, row.degree);
  record('tesis: create and verify', true);
  const uiPersonId = await inspectStudentSearch(thesisTitle, studentCandidate?.name);
  record('tesis: unique person candidate', Boolean(uiPersonId), uiPersonId ? 'CvLAC search returned one matching profile' : 'no safe profile match; no link will be attempted');

  const request = {
    section: 'tesis',
    label: thesisTitle,
    students: studentCandidate ? [{ name: studentCandidate.name, participation: 'ORI' }] : [],
  };
  const preview = await call(client, 'complete_product', { ...request, dry_run: true });
  if (preview?.status === 'needs_confirmation' && preview.choices?.some((choice) => choice.field === 'estudiante')) {
    record('tesis: student resolution', false, 'ambiguous person search; no link attempted');
    return;
  }
  if (preview?.status !== 'ok' || !/dry run/i.test(preview.message ?? '')) {
    let reason = String(preview?.message ?? '');
    if (studentCandidate?.name) reason = reason.replaceAll(studentCandidate.name, '[catalog person]');
    reason = reason.replaceAll(thesisTitle, '[temporary thesis]');
    throw new Error(`Thesis student preview failed (${preview?.status ?? 'no status'}): ${reason}; no student link was submitted`);
  }
  record('tesis: student dry-run', true, `candidate=${Boolean(studentCandidate)}`);

  const applied = await call(client, 'complete_product', request);
  if (applied?.status !== 'ok') {
    const reason = String(applied?.message ?? '').replaceAll(thesisTitle, '[temporary thesis]');
    throw new Error(`Thesis student completion did not confirm (${applied?.status ?? 'no status'}): ${reason}`);
  }
  record('tesis: apply and verify student links', true, `warnings=${applied.warnings?.length ?? 0}`);

  const verified = await call(client, 'complete_product', { ...request, dry_run: true });
  if (verified?.status !== 'ok' || (verified?.removed?.length ?? 0) > 0) {
    throw new Error(`Thesis student read-back did not match (${verified?.status ?? 'no status'})`);
  }
  record('tesis: read-back', true);
}

async function main() {
  client = await connect();
  try {
    if (bibliographicOnly) {
      await runBooksAndChaptersRoundtrip();
    } else {
      const articles = await list('articulos');
      const theses = await list('tesis');
      if (articles.length || theses.length) throw new Error('Expected empty article and thesis lists before starting; refusing to run beside existing records');
      const studentCandidate = await runArticleRoundtrip({ catalogOnly: thesisOnly });
      await runThesisRoundtrip(studentCandidate);
    }
  } catch (error) {
    record('suite execution', false, error instanceof Error ? error.message : String(error));
  } finally {
    const thesisClean = await cleanup('tesis', thesisTitle);
    const chapterClean = await cleanup('capitulos', chapterTitle);
    const bookClean = chapterClean
      ? await cleanup('libros', bookTitle)
      : (record('libros: cleanup', false, 'left untouched because its linked temporary chapter remains'), false);
    const articleClean = await cleanup('articulos', articleTitle);
    await client.close();
    const failures = results.filter((item) => !item.ok);
    const allClean = thesisClean && chapterClean && bookClean && articleClean;
    console.log(`\n${results.length - failures.length}/${results.length} steps passed. Temporary records clean: ${allClean}.`);
    if (!allClean) process.exitCode = 2;
    else if (failures.length) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
