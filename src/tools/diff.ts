import { readPortfolioTool } from './read-portfolio.js';
import { readCvlacTool } from './read-cvlac.js';
import { computeDiff, nameMatches, normalize, type ComparableDetailFields } from '../diff.js';
import type { CvLACData, CvLACSectionName, DiffResult } from '../types.js';
import type { NormalizedPortfolio } from '../schemas.js';
import { readCvlacDetailsForDiff } from './read-cvlac-detail.js';
import { createLogger } from '../logger.js';

const log = createLogger('diff');

export async function diffTool(
  section?: CvLACSectionName | 'all' | CvLACSectionName[],
  portfolioOverride?: NormalizedPortfolio
): Promise<DiffResult> {
  const [portfolio, cvlacPartial] = await Promise.all([
    portfolioOverride ? Promise.resolve(portfolioOverride) : readPortfolioTool(),
    readCvlacScope(section),
  ]);

  const cvlac: CvLACData = {
    formacion: cvlacPartial.formacion ?? [],
    experiencia: cvlacPartial.experiencia ?? [],
    cursos: cvlacPartial.cursos ?? [],
    reconocimientos: cvlacPartial.reconocimientos ?? [],
    proyectos: cvlacPartial.proyectos ?? [],
    software: cvlacPartial.software ?? [],
    eventos: cvlacPartial.eventos ?? [],
    // Neither is diffed: the portfolio carries no languages and no research
    // lines, so every CvLAC row would read as an unexplained extra.
    // Not diffed either: the portfolio's courses map to EnProdCurso, and
    // matching them here as well would report each one missing twice.
    formacionComple: cvlacPartial.formacionComple ?? [],
    idiomas: cvlacPartial.idiomas ?? [],
    lineas: cvlacPartial.lineas ?? [],
    demasTrabajos: cvlacPartial.demasTrabajos ?? [],
    articulos: cvlacPartial.articulos ?? [],
    jurados: cvlacPartial.jurados ?? [],
    tesis: cvlacPartial.tesis ?? [],
    capitulos: cvlacPartial.capitulos ?? [],
    libros: cvlacPartial.libros ?? [],
    informesTecnicos: cvlacPartial.informesTecnicos ?? [],
    innovacionesProceso: cvlacPartial.innovacionesProceso ?? [],
    productosTecnologicos: cvlacPartial.productosTecnologicos ?? [],
    consultorias: cvlacPartial.consultorias ?? [],
    prototipos: cvlacPartial.prototipos ?? [],
  };

  const detailFields: ComparableDetailFields = {};
  const warnings: string[] = [];
  const scopedSections = Array.isArray(section) ? section : section && section !== 'all' ? [section] : null;
  const matchedDetailItems = <T>(
    portfolioItems: T[],
    cvlacItems: Array<{ name: string }>,
    labelOf: (item: T) => string,
    requiredFieldsOf: (item: T) => string[][]
  ): Array<{ label: string; requiredFields: string[][] }> => {
    const matched = new Map<string, { label: string; requiredFields: string[][] }>();
    for (const cvlacItem of cvlacItems) {
      const requiredFields = portfolioItems
        .filter((item) => nameMatches(labelOf(item), cvlacItem.name))
        .flatMap(requiredFieldsOf);
      if (requiredFields.length === 0) continue;
      const key = normalize(cvlacItem.name);
      const entry = matched.get(key) ?? { label: cvlacItem.name, requiredFields: [] };
      entry.requiredFields.push(...requiredFields);
      matched.set(key, entry);
    }
    return [...matched.values()].map((entry) => ({
      ...entry,
      requiredFields: [...new Map(entry.requiredFields.map((fields) => [fields.join('|'), fields])).values()],
    }));
  };

  const requests = [
    {
      section: 'proyectos' as const,
      items: matchedDetailItems(
        portfolio.projects,
        cvlac.proyectos.map((item) => ({ name: item.title })),
        (item) => item.title,
        () => [['Resumen', 'Resumen del proyecto']]
      ),
    },
    {
      section: 'software' as const,
      items: matchedDetailItems(
        portfolio.software,
        cvlac.software,
        (item) => item.name,
        (item) => [
          ...(item.month ? [['Mes']] : []),
          ...(item.url ? [['Sitio web (URL)', 'URL']] : []),
        ]
      ),
    },
    {
      section: 'eventos' as const,
      items: matchedDetailItems(
        portfolio.eventos,
        cvlac.eventos,
        (item) => item.name,
        (item) => [
          ...(item.lugar ? [['Lugar del evento', 'Lugar']] : []),
          ...(item.ciudad ? [['Municipio', 'Ciudad', 'Ciudad del evento']] : []),
          ...(item.resumen ? [['Resumen', 'Resumen del evento']] : []),
        ]
      ),
    },
  ].filter((request) => !scopedSections || scopedSections.includes(request.section));

  for (const request of requests) {
    if (request.items.length === 0) continue;
    try {
      const fields = await readCvlacDetailsForDiff(request.section, request.items.map((item) => item.label));
      detailFields[request.section] = fields;
      const unavailable = request.items.filter((item) => {
        const actualLabels = new Set((fields[normalize(item.label)] ?? []).map((field) => normalize(field.label)));
        return item.requiredFields.some((aliases) => !aliases.some((alias) => actualLabels.has(normalize(alias))));
      });
      if (unavailable.length > 0) {
        warnings.push(
          `${request.section}: no se pudieron comparar campos de detalle de ${unavailable.length} ítem(s); revisa manualmente antes de sincronizar.`
        );
      }
    } catch (error) {
      warnings.push(
        `${request.section}: falló la lectura de fichas para ${request.items.length} ítem(s); el diff solo usó los campos de la lista.`
      );
      log.warn('matched detail fields were unavailable; diff will use list fields only', {
        section: request.section,
        count: request.items.length,
        error: String(error),
      });
    }
  }

  const computed = computeDiff(portfolio, cvlac, detailFields);
  const result = scopedSections
    ? {
        missing: computed.missing.filter((item) => scopedSections.includes(item.section)),
        toUpdate: computed.toUpdate.filter((item) => scopedSections.includes(item.section)),
        similar: computed.similar.filter((item) => scopedSections.includes(item.section)),
        upToDate: computed.upToDate.filter((item) => scopedSections.includes(item.section)),
      }
    : computed;
  return warnings.length > 0 ? { ...result, warnings } : result;
}

async function readCvlacScope(
  section?: CvLACSectionName | 'all' | CvLACSectionName[]
): Promise<Partial<CvLACData>> {
  if (!Array.isArray(section)) return readCvlacTool(section);
  const collected: Partial<CvLACData> = {};
  for (const name of section) Object.assign(collected, await readCvlacTool(name));
  return collected;
}
