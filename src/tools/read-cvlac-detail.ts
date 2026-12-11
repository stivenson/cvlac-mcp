import type { Page } from 'playwright';
import { session } from '../browser/session.js';
import { toCvLacUrl, SECTION_LIST } from '../browser/navigation.js';
import { navigate } from '../browser/navigate.js';
import { lookupRow } from './update-section.js';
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

const DETAIL_LABELS = new Set(
  [
    'año', 'año(*)', 'mes', 'municipio', 'ciudad', 'país(*)', 'sitio web (url)', 'doi', 'ámbito',
    'nombre', 'nombre del producto', 'tipo de producto', 'tipo de software', 'tipo de evento',
    'participación de los autores', 'duración(semanas)', 'disponibilidad', 'fecha inicio',
    'fecha fin', 'institución', 'editorial', 'isbn', 'issn', 'volumen', 'fascículo',
    'idioma', 'lugar', 'resumen', 'descripción', 'título', 'título del proyecto',
    'nombre del libro', 'nombre del software', 'nombre comercial del producto',
    'nombre del reconocimiento', 'nombre del informe', 'nombre de la consultoría',
    'título del artículo', 'institución que otorgó el reconocimiento',
    'institución en la cual prestó el servicio',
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
      if (inline.some(Boolean)) {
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

export async function readCvlacDetailTool(
  section: CvLACSectionName,
  label: string
): Promise<CvLACDetail> {
  const cfg = SECTION_LIST[section];
  if (!cfg) {
    return { section, label, found: false, fields: [], message: `Section "${section}" not supported` };
  }

  await session.login();
  const pageRef = { page: await session.getPage() };
  try {
    // Reads every page of the list, not just the one it opens on: the row this
    // asks about could be past row 15, and a miss there used to read as "no
    // such item" rather than "did not look far enough".
    const row = await lookupRow(pageRef, cfg, label, 'Detalles');
    if (row.kind === 'many') {
      log.info('label matched several rows', { section, label, count: row.labels.length });
      return {
        section,
        label,
        found: false,
        fields: [],
        message:
          `${row.labels.length} filas de ${section} coinciden con "${label}" y no se pudo elegir una. ` +
          `Candidatas: ${row.labels.join(' | ')}`,
      };
    }
    if (row.kind === 'none' || !row.href) {
      log.info('no row matched', { section, label });
      return {
        section,
        label,
        found: false,
        fields: [],
        message: `No item matching "${label}" in ${section}`,
      };
    }

    const url = toCvLacUrl(row.href);
    await navigate(pageRef.page, url);

    const fields = await extractDetailFields(pageRef.page);
    log.info('detail read', { section, label, fields: fields.length });
    return {
      section,
      label,
      found: true,
      url,
      fields,
      // Only when pairing found nothing: otherwise this doubles the payload of
      // every successful read for no gain.
      text: fields.length === 0 ? await readDetailText(pageRef.page) : undefined,
    };
  } finally {
    await pageRef.page.close();
  }
}
