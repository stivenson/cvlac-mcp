import type {
  PortfolioData,
  CvLACData,
  DiffResult,
  DiffItem,
  SimilarDiffItem,
  SimilarCandidate,
  MatchType,
  CvLACSectionName,
  CvLACDetailField,
} from './types.js';

/** Normalize a string for fuzzy matching: lowercase, remove diacritics, collapse spaces */
export function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalized "core" name: drops parenthetical qualifiers like "(en línea)" and trailing
 *  " - Aprobado marzo 2020" style suffixes so the same item matches across both sources. */
function coreName(s: string): string {
  return normalize(
    s
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\s[-–—]\s.*$/, ' ')
  );
}

/** Minimum core length before containment is trusted as "same item". */
export const SAME_CONTAINMENT_MIN = 8;
/** Cores this short are only ever "similar", never "same". */
export const SIMILAR_CONTAINMENT_MIN = 5;
/** Token overlap (Jaccard) at or above this makes two names "similar". */
export const SIMILAR_JACCARD_MIN = 0.5;

/** Words too common to carry meaning when measuring overlap. */
const STOPWORDS = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'y', 'en', 'con', 'para', 'a']);

function tokens(s: string): Set<string> {
  return new Set(
    normalize(s)
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 2 && !STOPWORDS.has(t))
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * How closely two free-text names match.
 *
 * 'exact'/'same' mean the same item; 'similar' means close enough that writing it
 * could duplicate an existing entry, so a human decides.
 */
export function classifyMatch(a: string, b: string): MatchType {
  if (!a || !b) return 'none';
  if (normalize(a) === normalize(b)) return 'exact';

  const ca = coreName(a);
  const cb = coreName(b);
  if (ca && ca === cb) return 'same';
  if (
    ca.length >= SAME_CONTAINMENT_MIN &&
    cb.length >= SAME_CONTAINMENT_MIN &&
    (ca.includes(cb) || cb.includes(ca))
  ) {
    return 'same';
  }

  if (
    ca.length >= SIMILAR_CONTAINMENT_MIN &&
    cb.length >= SIMILAR_CONTAINMENT_MIN &&
    (ca.includes(cb) || cb.includes(ca))
  ) {
    return 'similar';
  }
  if (jaccard(tokens(a), tokens(b)) >= SIMILAR_JACCARD_MIN) return 'similar';

  return 'none';
}

/** True when two names refer to the same item. */
export function nameMatches(a: string, b: string): boolean {
  const m = classifyMatch(a, b);
  return m === 'exact' || m === 'same';
}

/**
 * Whether a portfolio education entry belongs to formación complementaria.
 *
 * CvLAC files diplomados, courses and workshops there, not under formación
 * académica. Checking only académica reported a diplomado CvLAC already held
 * as missing — and sync would have written a second copy into the wrong
 * section.
 */
export function isComplementary(degree: string): boolean {
  return /diplomado|\bcurso\b|taller|seminario|extensi[oó]n|bootcamp|capacitaci[oó]n/i.test(
    normalize(degree ?? '')
  );
}

/**
 * Whether two awards may be the same one, worded differently.
 *
 * The portfolio names an award in a couple of words and explains it in the
 * description; CvLAC's title is usually the explanation. Titles alone share one
 * word at best, which read as "missing" and would have been written again.
 *
 * Two signals, both required: a word of the portfolio title (the kind of award)
 * and a word from its description (what it was for — a place, a project). The
 * kind alone is not enough: not every "Segundo lugar" is the same one. This
 * only ever proposes `similar`, where a person decides.
 */
export function awardsLookAlike(
  portfolio: { title: string; description?: string },
  cvlacTitle: string
): boolean {
  const titleWords = tokens(portfolio.title);
  const cvlacWords = tokens(cvlacTitle);
  const fromTitle = [...titleWords].some((t) => cvlacWords.has(t));
  const fromDescription = [...tokens(portfolio.description ?? '')].some(
    (t) => !titleWords.has(t) && cvlacWords.has(t)
  );
  return fromTitle && fromDescription;
}

/** First 4-digit year in a free-text period, or '' when there is none. */
function firstYear(s: string | undefined): string {
  return s?.match(/\d{4}/)?.[0] ?? '';
}

export type ComparableDetailFields = Partial<
  Record<'proyectos' | 'software' | 'eventos', Record<string, CvLACDetailField[]>>
>;

function detailValue(fields: CvLACDetailField[] | undefined, ...labels: string[]): string | undefined {
  if (!fields) return undefined;
  const wanted = new Set(labels.map(normalize));
  return fields.find((field) => wanted.has(normalize(field.label)))?.value;
}

function differsWhenReadable(expected: string | undefined, actual: string | undefined): boolean {
  return Boolean(expected?.trim() && actual?.trim() && normalize(expected) !== normalize(actual));
}

function differsExactTrimmed(expected: string | undefined, actual: string | undefined): boolean {
  return Boolean(expected?.trim() && actual?.trim() && expected.trim() !== actual.trim());
}

function monthKey(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  const month = normalize(value).replace(/\.$/, '');
  const numeric = Number(month);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 12) return String(numeric);
  const names = [
    'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
  ];
  const index = names.findIndex((name) => name === month || name.startsWith(month));
  return index < 0 ? month : String(index + 1);
}

function differsMonth(expected: string | undefined, actual: string | undefined): boolean {
  const a = monthKey(expected);
  const b = monthKey(actual);
  return Boolean(a && b && a !== b);
}

function differsSoftwareType(code: string | undefined, category: string | undefined): boolean {
  if (!code || !category?.trim()) return false;
  const actualCode = ({
    computacional: '211',
    multimedia: '212',
    otra: '219',
    otro: '219',
  } as Record<string, string>)[normalize(category)];
  return actualCode !== undefined && actualCode !== code;
}

function differsProjectType(code: string | undefined, category: string | undefined): boolean {
  if (!code || !category?.trim()) return false;
  const actualCode = ({
    'investigacion y desarrollo': 'ID',
    'extension y responsabilidad social': 'EX',
  } as Record<string, string>)[normalize(category)];
  return actualCode !== undefined && actualCode !== code;
}

/**
 * Compares a portfolio item against every CvLAC entry in one section.
 *
 * `differs` decides whether a matched pair needs an update; it only runs on
 * 'exact'/'same' matches, and only when the CvLAC extractor exposes a comparable
 * field. A value that is not exposed in either the section list or its detail
 * page never yields an update.
 */
function classifySection<P, C>(
  section: CvLACSectionName,
  portfolioItems: P[],
  cvlacItems: C[],
  labelOf: (p: P) => string,
  matchNameOf: (p: P) => string,
  cvlacNameOf: (c: C) => string,
  isSame: (p: P, c: C) => boolean,
  differs: (p: P, c: C) => boolean,
  out: { missing: DiffItem[]; toUpdate: DiffItem[]; similar: SimilarDiffItem[]; upToDate: DiffItem[] },
  /**
   * A second way to be "similar", for sections whose names alone say too
   * little. Only ever widens `similar`: it never makes two items the same.
   */
  isSimilar?: (p: P, c: C) => boolean
): void {
  for (const p of portfolioItems) {
    const base = { section, label: labelOf(p), data: p } as const;

    const sameEntries = cvlacItems.filter((c) => isSame(p, c));
    if (sameEntries.length > 1) {
      out.similar.push({
        ...base,
        action: 'add',
        candidates: sameEntries.map((candidate) => {
          const matchType = classifyMatch(matchNameOf(p), cvlacNameOf(candidate));
          return {
            label: cvlacNameOf(candidate),
            matchType: matchType === 'none' ? 'same' : matchType,
          };
        }),
      });
      continue;
    }

    const sameEntry = sameEntries[0];
    if (sameEntry) {
      const item: DiffItem = {
        ...base,
        action: differs(p, sameEntry) ? 'update' : 'add',
        matchedLabel: cvlacNameOf(sameEntry),
      };
      if (differs(p, sameEntry)) {
        out.toUpdate.push({ ...item, action: 'update' });
      } else {
        out.upToDate.push({ ...item, action: 'add' });
      }
      continue;
    }

    const candidates: SimilarCandidate[] = cvlacItems
      .filter(
        (c) => classifyMatch(matchNameOf(p), cvlacNameOf(c)) === 'similar' || (isSimilar?.(p, c) ?? false)
      )
      .map((c) => ({ label: cvlacNameOf(c), matchType: 'similar' as const }));

    if (candidates.length > 0) {
      out.similar.push({ ...base, action: 'add', candidates });
    } else {
      out.missing.push({ ...base, action: 'add' });
    }
  }
}

export function computeDiff(
  portfolio: PortfolioData,
  cvlac: CvLACData,
  detailFields: ComparableDetailFields = {}
): DiffResult {
  const out = {
    missing: [] as DiffItem[],
    toUpdate: [] as DiffItem[],
    similar: [] as SimilarDiffItem[],
    upToDate: [] as DiffItem[],
  };

  // ── Formación académica y complementaria ─────────────────────────────────
  // One portfolio list, two CvLAC sections. Each entry is proposed for the
  // section it belongs to, but looked for in both: a diplomado CvLAC holds under
  // complementaria is not missing just because académica lacks it.
  const educationHeld = [...cvlac.formacion, ...cvlac.formacionComple];
  const sameEducation = (e: PortfolioData['education'][number], c: (typeof educationHeld)[number]) =>
    nameMatches(c.institution, e.institution) && nameMatches(c.degree, e.degree);
  const educationYearDiffers = (e: PortfolioData['education'][number], c: (typeof educationHeld)[number]) => {
    const a = firstYear(e.period);
    const b = firstYear(c.period);
    return Boolean(a && b && a !== b);
  };

  for (const [section, entries] of [
    ['formacion', portfolio.education.filter((e) => !isComplementary(e.degree))],
    ['formacionComple', portfolio.education.filter((e) => isComplementary(e.degree))],
  ] as const) {
    classifySection(
      section,
      entries,
      educationHeld,
      (e) => `${e.degree} — ${e.institution}`,
      (e) => e.degree,
      (c) => c.degree,
      sameEducation,
      educationYearDiffers,
      out
    );
  }

  // ── Experiencia profesional ──────────────────────────────────────────────
  // Intentionally excluded from the diff (verified live, see docs/cvlac-findings.md):
  // CvLAC company names differ heavily from the portfolio (the legal name, e.g.
  // "EMPRESA EJEMPLO SAS", vs a trade name like "Ejemplo Tech (Banco X)") so name-matching yields false "missing", and
  // the role/cargo is not exposed in the list view. Experiencia is managed manually.

  // ── Cursos de corta duración ─────────────────────────────────────────────
  classifySection(
    'cursos',
    portfolio.courses,
    cvlac.cursos,
    (c) => `${c.name} (${c.date})`,
    (c) => c.name,
    (c) => c.name,
    (p, c) => nameMatches(c.name, p.name),
    (p, c) => {
      const a = firstYear(p.date);
      const b = firstYear(c.date);
      return Boolean(a && b && a !== b);
    },
    out
  );

  // ── Reconocimientos ──────────────────────────────────────────────────────
  classifySection(
    'reconocimientos',
    portfolio.achievements,
    cvlac.reconocimientos,
    (a) => a.title,
    (a) => a.title,
    (c) => c.title,
    (p, c) => nameMatches(c.title, p.title),
    (p, c) => {
      const a = firstYear(p.year);
      const b = firstYear(c.year);
      return Boolean(a && b && a !== b);
    },
    out,
    (p, c) => awardsLookAlike(p, c.title)
  );

  // ── Eventos científicos ──────────────────────────────────────────────────
  classifySection(
    'eventos',
    portfolio.eventos,
    cvlac.eventos,
    (e) => e.name,
    (e) => e.name,
    (c) => c.name,
    (p, c) => nameMatches(c.name, p.name),
    (p, c) => {
      const fields = detailFields.eventos?.[normalize(c.name)];
      return Boolean(
        (p.startDate && c.startDate && normalize(p.startDate) !== normalize(c.startDate)) ||
        differsWhenReadable(p.lugar, detailValue(fields, 'Lugar del evento', 'Lugar')) ||
        differsWhenReadable(p.ciudad, detailValue(fields, 'Municipio', 'Ciudad', 'Ciudad del evento')) ||
        differsWhenReadable(p.resumen, detailValue(fields, 'Resumen', 'Resumen del evento'))
      );
    },
    out
  );

  // ── Software ─────────────────────────────────────────────────────────────
  classifySection(
    'software',
    portfolio.software,
    cvlac.software,
    (s) => s.name,
    (s) => s.name,
    (c) => c.name,
    (p, c) => nameMatches(c.name, p.name),
    (p, c) => {
      const fields = detailFields.software?.[normalize(c.name)];
      return Boolean(
        (p.year && c.year && p.year !== c.year) ||
        differsSoftwareType(p.tipoSoftware, c.category) ||
        differsMonth(p.month, detailValue(fields, 'Mes')) ||
        differsExactTrimmed(p.url, detailValue(fields, 'Sitio web (URL)', 'URL'))
      );
    },
    out
  );

  // ── Proyectos ────────────────────────────────────────────────────────────
  classifySection(
    'proyectos',
    portfolio.projects,
    cvlac.proyectos,
    (p) => p.title,
    (p) => p.title,
    (c) => c.title,
    (p, c) => nameMatches(c.title, p.title),
    (p, c) => {
      const fields = detailFields.proyectos?.[normalize(c.title)];
      return Boolean(
        (p.startYear && c.startYear && p.startYear !== c.startYear) ||
        differsProjectType(p.tipoProyecto, c.category) ||
        differsWhenReadable(p.description, detailValue(fields, 'Resumen', 'Resumen del proyecto'))
      );
    },
    out
  );

  return out;
}
