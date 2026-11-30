import { describe, expect, it } from 'vitest';
import { buildPlan, jobPages, PlanError, sourcePages, type Duplex, type Order, type PlanOptions } from '../../src/client/components/print/plan.js';

// 印刷 › 小分け印刷 (2026-11-30) plans the jobs as the Windows app Komagire does (planning.py v0.1.1). These are its
// own tests (tests/test_planning.py), with the numbers of its README.
const opts = (pageCount: number, o: Partial<PlanOptions> = {}): PlanOptions => ({
  pageCount,
  copies: 1,
  chunkSize: 10,
  duplex: 'simplex',
  order: 'copy',
  firstPage: 1,
  lastPage: null,
  ...o,
});

describe('print plan (Komagire)', () => {
  it('30 pages, 20 copies, 10 a job: 60 jobs, 600 pages, 300 sheets on both sides', () => {
    const plan = buildPlan(opts(30, { copies: 20, duplex: 'long' }));
    expect(plan.jobs).toHaveLength(60);
    expect(plan.contentPages).toBe(600);
    expect(plan.sheets).toBe(300);
    expect(plan.blankPages).toBe(0);
    expect(plan.jobs.slice(0, 4).map((j) => [j.copy, j.firstPage, j.lastPage])).toEqual([
      [1, 1, 10],
      [1, 11, 20],
      [1, 21, 30],
      [2, 1, 10],
    ]);
  });

  it('31 pages, 20 copies on both sides: 80 jobs, 620 pages and 20 blank backs, 320 sheets', () => {
    const plan = buildPlan(opts(31, { copies: 20, duplex: 'long' }));
    expect(plan.jobs).toHaveLength(80);
    expect(plan.contentPages).toBe(620);
    expect(plan.blankPages).toBe(20);
    expect(plan.sheets).toBe(320);
  });

  const duplexes: Duplex[] = ['simplex', 'long', 'short'];
  const orders: Order[] = ['copy', 'chunk'];
  for (const duplex of duplexes)
    for (const order of orders)
      for (const size of [2, 3, 9, 10])
        for (const count of [1, 2, 9, 10, 11, 21, 30, 31]) {
          it(`no page missed or doubled, every copy starts on a fresh sheet (${duplex}, ${order}, ${size} a job, ${count} pages)`, () => {
            const plan = buildPlan(opts(count, { copies: 3, chunkSize: size, duplex, order }));
            expect(plan.contentPages).toBe(count * 3);
            for (const copy of [1, 2, 3]) {
              const jobs = plan.jobs.filter((j) => j.copy === copy);
              const pages = jobs.flatMap((j) => Array.from({ length: sourcePages(j) }, (_, i) => j.firstPage + i));
              expect(pages).toEqual(Array.from({ length: count }, (_, i) => i + 1));
              for (const job of jobs) {
                expect(jobPages(job)).toBeLessThanOrEqual(size);
                if (duplex !== 'simplex') {
                  expect(jobPages(job) % 2).toBe(0);
                  expect(job.blankBack).toBe(sourcePages(job) % 2 === 1);
                  expect(job.blankBack === false || job === jobs[jobs.length - 1]).toBe(true);
                }
              }
              if (duplex !== 'simplex') expect(jobs.reduce((sum, j) => sum + jobPages(j) / 2, 0)).toBe(Math.floor((count + 1) / 2));
            }
          });
        }

  it('pairs pages from the first page of the range, and 9 a job becomes 8 on both sides', () => {
    const plan = buildPlan(opts(30, { chunkSize: 9, duplex: 'short', firstPage: 2, lastPage: 18 }));
    expect(plan.effectiveChunk).toBe(8);
    expect(plan.jobs.map((j) => [j.firstPage, j.lastPage, j.blankBack])).toEqual([
      [2, 9, false],
      [10, 17, false],
      [18, 18, true],
    ]);
  });

  it('prints section by section when asked', () => {
    const plan = buildPlan(opts(12, { copies: 2, order: 'chunk' }));
    expect(plan.jobs.map((j) => [j.copy, j.chunk])).toEqual([
      [1, 1],
      [2, 1],
      [1, 2],
      [2, 2],
    ]);
    expect(plan.jobs.map((j) => j.number)).toEqual([1, 2, 3, 4]);
  });

  const invalid: Array<[string, PlanOptions]> = [
    ['no pages', opts(0)],
    ['no copies', opts(2, { copies: 0 })],
    ['no pages a job', opts(2, { chunkSize: 0 })],
    ['one page a job on both sides', opts(2, { chunkSize: 1, duplex: 'long' })],
    ['range before the first page', opts(2, { firstPage: 0 })],
    ['range backwards', opts(2, { firstPage: 2, lastPage: 1 })],
    ['range past the last page', opts(2, { lastPage: 3 })],
    ['too many jobs', opts(2, { copies: 100_001, chunkSize: 1 })],
    ['a fraction', opts(2, { chunkSize: 1.5 })],
    ['not a number (an empty field)', opts(2, { copies: Number.NaN })],
  ];
  for (const [name, options] of invalid) {
    it(`refuses ${name}`, () => {
      expect(() => buildPlan(options)).toThrow(PlanError);
    });
  }
});
