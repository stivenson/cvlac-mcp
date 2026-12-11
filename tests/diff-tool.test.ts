import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CvLACData } from '../src/types.js';
import { normalizedPortfolioSchema } from '../src/schemas.js';

const readPortfolioTool = vi.fn();
const readCvlacTool = vi.fn();
const readCvlacDetailsForDiff = vi.fn();

vi.mock('../src/tools/read-portfolio.js', () => ({ readPortfolioTool: () => readPortfolioTool() }));
vi.mock('../src/tools/read-cvlac.js', () => ({ readCvlacTool: (...args: any[]) => readCvlacTool(...args) }));
vi.mock('../src/tools/read-cvlac-detail.js', () => ({ readCvlacDetailsForDiff: (...args: any[]) => readCvlacDetailsForDiff(...args) }));

const { diffTool } = await import('../src/tools/diff.js');

const emptyCvlac: CvLACData = {
  formacion: [], formacionComple: [], idiomas: [], lineas: [], demasTrabajos: [], experiencia: [],
  cursos: [], reconocimientos: [], proyectos: [], software: [], eventos: [],
};

beforeEach(() => {
  readPortfolioTool.mockReset();
  readCvlacTool.mockReset().mockResolvedValue(emptyCvlac);
  readCvlacDetailsForDiff.mockReset().mockResolvedValue({});
});

describe('diffTool portfolio override', () => {
  it('uses normalized JSON without opening the configured portfolio site', async () => {
    const portfolio = normalizedPortfolioSchema.parse({
      courses: [{ name: 'Curso desde JSON', date: '2025' }],
    });

    const result = await diffTool(undefined, portfolio);

    expect(readPortfolioTool).not.toHaveBeenCalled();
    expect(readCvlacTool).toHaveBeenCalledOnce();
    expect(result.missing.map((item) => item.label)).toContain('Curso desde JSON (2025)');
  });

  it('returns only the requested section when diff is scoped', async () => {
    const portfolio = normalizedPortfolioSchema.parse({
      courses: [{ name: 'Curso desde JSON', date: '2025' }],
      projects: [{ title: 'Proyecto de ejemplo', description: 'Resumen', tipoProyecto: 'ID', startYear: '2024', startMonth: '1' }],
    });
    readCvlacTool.mockResolvedValue({
      ...emptyCvlac,
      proyectos: [{ title: 'Proyecto de ejemplo', startYear: '2024', category: 'Investigación y desarrollo' }],
    });
    readCvlacDetailsForDiff.mockResolvedValue({
      'proyecto de ejemplo': [{ label: 'Resumen', value: 'Resumen' }],
    });

    const result = await diffTool('proyectos', portfolio);

    expect(readCvlacTool).toHaveBeenCalledWith('proyectos');
    expect([...result.missing, ...result.toUpdate, ...result.similar, ...result.upToDate]
      .every((item) => item.section === 'proyectos')).toBe(true);
  });

  it('reads and compares only the requested set of sections', async () => {
    const portfolio = normalizedPortfolioSchema.parse({
      courses: [{ name: 'Curso fuera del filtro', date: '2025' }],
      projects: [{ title: 'Proyecto del filtro', description: 'Resumen', tipoProyecto: 'ID', startYear: '2024', startMonth: '1' }],
      software: [{ name: 'Software del filtro', year: '2024' }],
    });

    const result = await diffTool(['proyectos', 'software'], portfolio);

    expect(readCvlacTool).toHaveBeenNthCalledWith(1, 'proyectos');
    expect(readCvlacTool).toHaveBeenNthCalledWith(2, 'software');
    expect(result.missing.map((item) => item.section).sort()).toEqual(['proyectos', 'software']);
  });

  it('continues reading PORTFOLIO_URL when no normalized JSON is supplied', async () => {
    readPortfolioTool.mockResolvedValue(normalizedPortfolioSchema.parse({}));

    await diffTool();

    expect(readPortfolioTool).toHaveBeenCalledOnce();
  });

  it('reads details only for matching projects and applies the detail diff', async () => {
    const portfolio = normalizedPortfolioSchema.parse({
      projects: [{ title: 'Proyecto de ejemplo', description: 'Resumen actualizado', tipoProyecto: 'ID', startYear: '2024', startMonth: '1' }],
    });
    readCvlacTool.mockResolvedValue({
      ...emptyCvlac,
      proyectos: [{ title: 'Proyecto de ejemplo', startYear: '2024', category: 'Investigación y desarrollo' }],
    });
    readCvlacDetailsForDiff.mockResolvedValue({
      'proyecto de ejemplo': [{ label: 'Resumen', value: 'Resumen anterior' }],
    });

    const result = await diffTool(undefined, portfolio);

    expect(readCvlacDetailsForDiff).toHaveBeenCalledOnce();
    expect(readCvlacDetailsForDiff).toHaveBeenCalledWith('proyectos', ['Proyecto de ejemplo']);
    expect(result.toUpdate.map((item) => item.section)).toEqual(['proyectos']);
    expect(result.warnings).toBeUndefined();
  });

  it('warns when the detail page opens but lacks a source field needed for comparison', async () => {
    const portfolio = normalizedPortfolioSchema.parse({
      projects: [{ title: 'Proyecto de ejemplo', description: 'Resumen actualizado', tipoProyecto: 'ID', startYear: '2024', startMonth: '1' }],
    });
    readCvlacTool.mockResolvedValue({
      ...emptyCvlac,
      proyectos: [{ title: 'Proyecto de ejemplo', startYear: '2024', category: 'Investigación y desarrollo' }],
    });
    readCvlacDetailsForDiff.mockResolvedValue({
      'proyecto de ejemplo': [{ label: 'Tipo de proyecto', value: 'Investigación y desarrollo' }],
    });

    const result = await diffTool(undefined, portfolio);

    expect(result.warnings?.[0]).toMatch(/no se pudieron comparar campos de detalle/i);
  });

  it('keeps the diff usable when a detail walk fails', async () => {
    const portfolio = normalizedPortfolioSchema.parse({
      projects: [{ title: 'Proyecto de ejemplo', description: 'Resumen actualizado', tipoProyecto: 'ID', startYear: '2024', startMonth: '1' }],
    });
    readCvlacTool.mockResolvedValue({
      ...emptyCvlac,
      proyectos: [{ title: 'Proyecto de ejemplo', startYear: '2024', category: 'Investigación y desarrollo' }],
    });
    readCvlacDetailsForDiff.mockRejectedValue(new Error('temporal'));

    const result = await diffTool(undefined, portfolio);

    expect(result.toUpdate).toHaveLength(0);
    expect(result.upToDate.map((item) => item.section)).toContain('proyectos');
    expect(result.warnings?.[0]).toMatch(/falló la lectura de fichas/i);
  });
});
