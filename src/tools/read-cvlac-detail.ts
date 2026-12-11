import type { Page } from 'playwright';
import { isLoginPage, session } from '../browser/session.js';
import { toCvLacUrl, SECTION_LIST } from '../browser/navigation.js';
import { navigate } from '../browser/navigate.js';
import { collectListPages } from '../browser/jmesa.js';
import { normalizeLabel, pickRow } from './row-match.js';
import { createLogger } from '../logger.js';
import type { CvLACSectionName, CvLACDetail, CvLACDetailField } from '../types.js';

const log = createLogger('read-detail');

interface DetailCellSnapshot {
  tagName: string;
  className: string;
  text: string;
  boldText: string;
  beforeBold: string;
  afterBold: string;
}

type DetailTableSnapshot = DetailCellSnapshot[][][];
type DetailComparisonSection = 'proyectos' | 'software' | 'eventos';

interface DetailLinkRow {
  label: string;
  href: string | null;
}

const DETAIL_LABELS = new Set(
  [
    'año', 'año(*)', 'mes', 'municipio', 'ciudad', 'país(*)', 'sitio web (url)', 'doi', 'ámbito',
    'nombre', 'nombre del producto', 'tipo de producto', 'tipo de software', 'tipo de evento', 'tipo de proyecto',
    'participación de los autores', 'duración(semanas)', 'disponibilidad', 'fecha inicio',
    'fecha fin', 'institución', 'editorial', 'isbn', 'issn', 'volumen', 'fascículo',
    'idioma', 'lugar', 'resumen', 'descripción', 'título', 'título del proyecto',
    'nombre del libro', 'nombre del software', 'nombre comercial del producto',
    'nombre del reconocimiento', 'nombre del informe', 'nombre de la consultoría',
    'título del artículo', 'institución que otorgó el reconocimiento',
    'institución en la cual prestó el servicio', 'lugar del evento', 'resumen del evento',
    'resumen del proyecto', 'ciudad del evento',
  ].map((label) => label.toLowerCase())
);

// Plain same-cell labels are inherently ambiguous with labels such as
// "Nombre Comercial del producto". Only split the concise captions observed
// in this layout; full labels and other same-cell cases must be bold or tagged.
const INLINE_TEXT_LABELS = new Set(['municipio', 'ciudad', 'doi', 'año', 'mes', 'país(*)', 'sitio web (url)']);

function cleanDetailText(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizedDetailLabel(value: string): string {
  return cleanDetailText(value).replace(/\s*:\s*$/, '').toLowerCase();
}

function isDetailCaption(cell: DetailCellSnapshot): boolean {
  const label = normalizedDetailLabel(cell.text);
  return cell.tagName === 'TH' || cell.className.split(/\s+/).includes('celdaEtiqueta') ||
    (!!cell.boldText && cleanDetailText(cell.boldText) === cleanDetailText(cell.text)) ||
    DETAIL_LABELS.has(label);
}

function inlineDetail(cell: DetailCellSnapshot): { label: string; value: string } | null {
  if (cell.tagName === 'TH' || cell.className.split(/\s+/).includes('celdaEtiqueta')) return null;
  if (cell.boldText && cleanDetailText(cell.boldText) !== cleanDetailText(cell.text)) {
    const value = cleanDetailText(`${cell.beforeBold} ${cell.afterBold}`);
    if (value) return { label: cell.boldText, value };
  }
  if (cell.boldText && cleanDetailText(cell.boldText) === cleanDetailText(cell.text)) return null;

  const text = cleanDetailText(cell.text);
  if (DETAIL_LABELS.has(normalizedDetailLabel(text))) return null;
  for (const label of [...INLINE_TEXT_LABELS].sort((a, b) => b.length - a.length)) {
    if (text.slice(0, label.length).toLowerCase() !== label) continue;
    const suffix = text.slice(label.length);
    // Require a visible separator so a value that merely starts with a caption
    // (for example, "MunicipioCúcuta") is not split into a fabricated pair.
    if (!/^(?:\s+|\s*:\s*)/.test(suffix)) continue;
    const remainder = suffix.replace(/^\s*:?\s*/, '');
    if (remainder) return { label: text.slice(0, label.length).replace(/\s*:?\s*$/, ''), value: remainder };
  }
  return null;
}

/**
 * Parse CvLAC's label/value tables from a serializable DOM snapshot. Keeping
 * this work outside Playwright's page callback also makes it safe under `tsx`:
 * esbuild's dev transform must not inject `__name` helpers into code sent to
 * the browser.
 */
export function parseDetailTables(tables: DetailTableSnapshot): CvLACDetailField[] {
  const out: CvLACDetailField[] = [];
  const add = (label: string, value: string): void => {
    const cleanLabel = cleanDetailText(label).replace(/\s*:\s*$/, '');
    const cleanValue = cleanDetailText(value);
    if (cleanLabel && cleanLabel.length <= 120 && cleanValue) out.push({ label: cleanLabel, value: cleanValue });
  };

  for (const rows of tables) {
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
      const cells = rows[rowIndex];
      const inline = cells.map(inlineDetail);
      const hasSeparateCaption = cells.some((cell, index) => isDetailCaption(cell) && !inline[index]);
      if (inline.some(Boolean) && !hasSeparateCaption) {
        for (const pair of inline) if (pair) add(pair.label, pair.value);
        continue;
      }

      const captions = cells.map(isDetailCaption);
      const captionCount = captions.filter(Boolean).length;
      const captionRow = captionCount > 0 &&
        cells.every((cell, index) => captions[index] || cleanDetailText(cell.text) === '');

      // Captions and values are on separate rows. This covers both the bold
      // current layout and older tables whose plain-text headers lost <b>.
      if (captionRow) {
        const values = rows[rowIndex + 1] ?? [];
        if (values.length === cells.length && values.every((cell) => !isDetailCaption(cell))) {
          for (let index = 0; index < cells.length; index++) {
            if (captions[index]) add(cells[index].text, values[index].text);
          }
          rowIndex++;
        }
        continue;
      }

      // Other records put each caption beside its value on the same row.
      for (let index = 0; index + 1 < cells.length; index += 2) {
        if (isDetailCaption(cells[index])) add(cells[index].text, cells[index + 1].text);
      }
    }
  }
  return out;
}

/**
 * Reads the label/value pairs of a CvLAC record page.
 *
 * Every section renders its detail differently, so this stays deliberately
 * generic: it pairs the cells of every table row instead of hard-coding field
 * names per section. A section whose layout it cannot pair still returns its
 * text, which is more useful than an empty object.
 */
export async function extractDetailFields(page: Page): Promise<CvLACDetailField[]> {
  const tables = await page.$$eval('table', (elements) =>
    elements.map((table) =>
      Array.from(table.querySelectorAll(':scope > tr, :scope > tbody > tr')).map((row) =>
        Array.from(row.children)
          .filter((cell) => cell.tagName === 'TD' || cell.tagName === 'TH')
          .map((cell) => {
            const clone = cell.cloneNode(true) as Element;
            clone.querySelectorAll('table').forEach((nested) => nested.remove());
            const bold = clone.querySelector('b, strong');
            let beforeBold = '';
            let afterBold = '';
            if (bold) {
              const before = clone.ownerDocument.createRange();
              before.selectNodeContents(clone);
              before.setEndBefore(bold);
              beforeBold = before.toString();
              const after = clone.ownerDocument.createRange();
              after.selectNodeContents(clone);
              after.setStartAfter(bold);
              afterBold = after.toString();
            }
            return {
              tagName: cell.tagName,
              className: cell.className,
              text: clone.textContent ?? '',
              boldText: bold?.textContent ?? '',
              beforeBold,
              afterBold,
            };
          })
      )
    )
  );
  return parseDetailTables(tables);
}

/** The record page's own text, for sections whose layout has no pairable rows. */
async function readDetailText(page: Page): Promise<string> {
  const text = await page.evaluate(() => (document.body.textContent ?? '').replace(/\s+/g, ' ').trim());
  return text.slice(0, 4000);
}

function detailKey(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

async function readDetailLinkRows(page: Page, matchCellIndex: number): Promise<DetailLinkRow[]> {
  return page.evaluate((cellIndex) => Array.from(document.querySelectorAll('tr.odd, tr.even'))
    .map((row) => {
      const cells = row.querySelectorAll('td');
      const label = (cells[cellIndex]?.textContent ?? '').replace(/\s+/g, ' ').trim();
      const details = Array.from(row.querySelectorAll('a')).find((link) =>
        (link.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase().includes('detalles')
      );
      return { label, href: details?.getAttribute('href') ?? null };
    })
    .filter((row) => row.label.length > 0), matchCellIndex);
}

/**
 * Reads several matched record pages after walking a section list once.
 * Diff only asks for exact-name matches, so ambiguous row labels are omitted
 * instead of risking comparison against a neighbour.
 */
export async function readCvlacDetailsForDiff(
  section: DetailComparisonSection,
  labels: string[]
): Promise<Record<string, CvLACDetailField[]>> {
  const result: Record<string, CvLACDetailField[]> = {};
  for (const detail of Object.values(await readCvlacDetailsTool(section, labels))) {
    if (detail.found && detail.fields.length > 0) result[detailKey(detail.label)] = detail.fields;
  }
  return result;
}

async function navigateWithRelogin(pageRef: { page: Page }, url: string): Promise<void> {
  await navigate(pageRef.page, url);
  if (!(await isLoginPage(pageRef.page))) return;

  await pageRef.page.close();
  await session.login(true);
  pageRef.page = await session.getPage();
  await navigate(pageRef.page, url);
  if (await isLoginPage(pageRef.page)) throw new Error('CvLAC volvió a mostrar el login después de reautenticar.');
}

/** Reads several record pages after one complete, paginated section-list walk. */
export async function readCvlacDetailsTool(
  section: CvLACSectionName,
  labels: string[]
): Promise<Record<string, CvLACDetail>> {
  const results: Record<string, CvLACDetail> = {};
  const cfg = SECTION_LIST[section];
  if (!cfg) return results;

  const wanted = [...new Map(labels.map((label) => [detailKey(label), label.trim()])).values()].filter(Boolean);
  if (wanted.length === 0) return results;

  await session.login();
  const pageRef = { page: await session.getPage() };
  try {
    const rows = await collectListPages(cfg.listUrl, async (url) => {
      await navigateWithRelogin(pageRef, url);
      return pageRef.page;
    }, (page) => readDetailLinkRows(page, cfg.matchCellIndex));

    for (const label of wanted) {
      const key = detailKey(label);
      const pick = pickRow(rows.map((row) => row.label), label);
      if (pick.kind === 'many') {
        results[key] = {
          section, label, found: false, fields: [],
          message: `${pick.labels.length} filas de ${section} coinciden con "${label}" y no se pudo elegir una. Candidatas: ${pick.labels.join(' | ')}`,
        };
        continue;
      }
      if (pick.kind === 'none') {
        results[key] = { section, label, found: false, fields: [], message: `No item matching "${label}" in ${section}` };
        continue;
      }

      const row = rows[pick.index];
      if (!row?.href) {
        results[key] = { section, label, found: false, fields: [], message: `No Detalles link for "${label}" in ${section}` };
        continue;
      }

      try {
        const url = toCvLacUrl(row.href);
        await navigateWithRelogin(pageRef, url);
        const fields = await extractDetailFields(pageRef.page);
        results[key] = {
          section, label: row.label, found: true, url, fields,
          text: fields.length === 0 ? await readDetailText(pageRef.page) : undefined,
        };
        log.info('detail read', { section, label: row.label, fields: fields.length });
      } catch (err) {
        results[key] = { section, label, found: false, fields: [], message: `Could not read detail: ${String(err)}` };
        log.warn('could not read matched detail during diff', { section, label, error: String(err) });
      }
    }
    return results;
  } finally {
    await pageRef.page.close();
  }
}

export async function readCvlacDetailTool(
  section: CvLACSectionName,
  label: string
): Promise<CvLACDetail> {
  const result = await readCvlacDetailsTool(section, [label]);
  return result[detailKey(label)] ?? {
    section, label, found: false, fields: [], message: `Section "${section}" not supported`,
  };
}
