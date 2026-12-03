import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountInput } from '../../src/shared/books.js';
import { claimsStore } from '../../src/server/books/claims/store.js';
import { bookMode, setBookVersion } from '../../src/server/books/ledger/mode.js';
import { LEDGER_TABLES } from '../../src/server/books/ledger/schema.js';
import { LedgerStore } from '../../src/server/books/ledger/store.js';
import { BooksRefused, BooksStore, type NewJournal } from '../../src/server/books/store.js';
import { BOOKS_BACKUP_TABLES } from '../../src/server/books/tables.js';
import { encodeShiftJis } from '../../src/server/books/yayoi.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks, type DemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// The books file's version (版 '1'／'2', 2026-12-03, P0b-2): this code opens both, makes the single-entry book's tables
// when the books open, and once the file is at '2' (the switch) refuses every write of the double-entry journals and
// what goes with them (409, the same words everywhere) while it still reads them. At '1' nothing changes.
// Synthetic names and amounts only.

vi.setConfig({ testTimeout: 60_000 });

const NOW = '2026-12-03T10:00:00.000Z';
const W = { actor: 'u_accountant', now: NOW };
const SWITCHED = '帳簿は単式に切り替わりました。前の帳簿（仕訳）は読むだけです。';
const OLD_TABLES = ['journals', 'lines', 'openings', 'deposit_links', 'yayoi_exports', 'yayoi_imports'];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-p0b2-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const tableNames = (books: BooksStore) =>
  (books.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);

const countsOf = (books: BooksStore, tables: string[]) =>
  Object.fromEntries(tables.map((t) => [t, Number((books.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n)]));

/** What a store call stopped with: the reason of a refused write, or 'ok'. */
const stop = (fn: () => unknown): string => {
  try {
    fn();
    return 'ok';
  } catch (err) {
    if (err instanceof BooksRefused) return err.reason;
    throw err;
  }
};

describe('books p0b-2: the file version', () => {
  it('starts a new file at 1 with the single-entry tables, opens a file at 2, and refuses any other version', () => {
    const first = new BooksStore(dir);
    expect(first.meta('schema')).toBe('1');
    expect(bookMode(first)).toBe('journals');
    for (const t of LEDGER_TABLES) expect(tableNames(first)).toContain(t);
    // The backup counts the single-entry tables too.
    for (const t of LEDGER_TABLES) expect(BOOKS_BACKUP_TABLES).toContain(t);
    first.setMeta('schema', '2');
    first.close();

    const second = new BooksStore(dir);
    expect(second.meta('schema')).toBe('2');
    expect(bookMode(second)).toBe('ledger');
    second.setMeta('schema', '3');
    second.close();

    expect(() => new BooksStore(dir)).toThrow('books schema version');
  });

  it('refuses every write of the old book at 2, keeps the rest open, and takes the writes again back at 1', () => {
    const books = new BooksStore(dir);
    try {
      const account = (name: string, kind: AccountInput['kind'], money = false) =>
        books.createAccount({ name, sub: '', kind, group: kind === 'income' ? '収入' : kind === 'expense' ? '支出' : '現金・預金', money, label: '', taxClass: '対象外', active: true }, W.actor, NOW).id;
      const cash = account('現金', 'asset', true);
      const supplies = account('消耗品費', 'expense');
      const equity = account('繰越利益', 'equity');
      const journal = (amountYen: number): NewJournal => ({
        date: '2026-07-01',
        fiscalYear: 2026,
        form: 'journal',
        entry: null,
        counterparty: '合成商店',
        memo: '合成の文具',
        department: '',
        source: 'manual',
        sourceRef: null,
        claimId: null,
        yayoiNo: '',
        yayoiKey: null,
        sticky: 0,
        lines: [
          { side: 'debit', accountId: supplies, amountYen, taxClass: '対象外', department: '', partner: '' },
          { side: 'credit', accountId: cash, amountYen, taxClass: '対象外', department: '', partner: '' },
        ],
      });
      const live = books.createJournal(journal(1_000), 'synthetic-token-000001', W.actor, NOW);
      const taken = books.createJournal(journal(2_000), 'synthetic-token-000002', W.actor, NOW);
      books.voidJournal(taken.id, taken.version, '合成の取り消し', W.actor, NOW);
      books.linkDeposit('dp_00000000000000aa', null, '別に記帳済み（合成）', W.actor, NOW);
      const exportId = books.recordExport(2026, [live.id], { from: '2026-07-01', to: '2026-07-01' }, Buffer.from('synthetic'), W.actor, NOW);
      expect(exportId).toMatch(/^yx_/);

      setBookVersion(books, '2', '切り替えの試験', W);
      const before = countsOf(books, OLD_TABLES);
      const voided = books.journal(taken.id)!;
      const attempts: Record<string, () => unknown> = {
        createJournal: () => books.createJournal(journal(3_000), 'synthetic-token-000003', W.actor, NOW),
        insertJournal: () => books.tx(() => books.insertJournal(journal(3_000), null, W.actor, NOW)),
        updateJournal: () => books.updateJournal(live.id, books.journal(live.id)!.version, journal(1_500), W.actor, NOW),
        voidJournal: () => books.voidJournal(live.id, books.journal(live.id)!.version, '合成', W.actor, NOW),
        voidJournalIn: () => books.tx(() => books.voidJournalIn(live.id, '合成', W.actor, NOW)),
        restoreJournal: () => books.restoreJournal(voided.id, voided.version, W.actor, NOW),
        setOpenings: () => books.setOpenings(2026, [{ accountId: cash, amountYen: 5_000 }, { accountId: equity, amountYen: -5_000 }], W.actor, NOW),
        linkDeposit: () => books.linkDeposit('dp_00000000000000bb', () => journal(4_000), '', W.actor, NOW),
        markDeposit: () => books.linkDeposit('dp_00000000000000cc', null, '別に記帳済み（合成）', W.actor, NOW),
        unlinkDeposit: () => books.unlinkDeposit('dp_00000000000000aa', W.actor, NOW),
        recordExport: () => books.recordExport(2026, [live.id], { from: null, to: null }, Buffer.from('synthetic'), W.actor, NOW),
        clearExportChange: () => books.clearExportChange(live.id, W.actor, NOW),
        setYayoiNo: () => books.tx(() => books.setYayoiNo(live.id, '7', '2026-07-01#7')),
        replaceFromYayoi: () => books.tx(() => books.replaceFromYayoi(live.id, journal(1_200), W.actor, NOW)),
        recordYayoiImport: () => books.tx(() => books.recordYayoiImport('journals', '合成.csv', 1, 0, W.actor, NOW)),
      };
      for (const [name, fn] of Object.entries(attempts)) expect([name, stop(fn)]).toEqual([name, 'switched']);
      expect(countsOf(books, OLD_TABLES)).toEqual(before);
      expect(books.journal(live.id)).toMatchObject({ voided: 0, version: live.version });

      // Still open: the accounts, the budget, the settings, the claims, the history; and the old book reads.
      expect(stop(() => account('会議費', 'expense'))).toBe('ok');
      expect(stop(() => books.setBudget(2026, [{ accountName: '消耗品費', amountYen: 10_000 }], W.actor, NOW))).toBe('ok');
      expect(stop(() => books.setSetting('fiscalStartMonth', 1))).toBe('ok');
      expect(stop(() => claimsStore(books).createClaim({ spentOn: '2026-07-02', amountYen: 980, payee: '合成文具店', purpose: '合成の文具', department: '', accountId: null, preapproval: '' }, 2026, { id: 'u-synthetic', name: '合成 太郎' }, 'synthetic-token-000009', NOW))).toBe('ok');
      expect(books.journalsOfYear(2026).map((j) => j.id).sort()).toEqual([live.id, taken.id].sort());
      // The single-entry book takes writes now (its own rules: P0b-1).
      expect(LedgerStore.of(books).writable()).toBe(true);

      // Back to '1' (nothing written to the single-entry book since): the old book takes writes again.
      setBookVersion(books, '1', '当日の戻しの試験', { actor: W.actor, now: '2026-12-03T11:00:00.000Z' });
      expect(bookMode(books)).toBe('journals');
      expect(stop(attempts.createJournal!)).toBe('ok');
      expect(stop(attempts.unlinkDeposit!)).toBe('ok');
      expect(LedgerStore.of(books).writable()).toBe(false);
    } finally {
      books.close();
    }
  });
});

describe('books p0b-2: over HTTP (the demo)', () => {
  const ORIGIN = `http://${TEST_HOST}`;
  let app: FastifyInstance | null = null;
  let demo: DemoBooks | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
    demo = null;
  });

  async function demoApp() {
    const seed = await seedState();
    demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0);
    expect(demo).not.toBeNull();
    let tick = 0;
    app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
    const headers = (persona: string, method: string) => ({ host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}) });
    const parsed = (res: { statusCode: number; json: () => unknown }) => {
      let json: unknown = null;
      try {
        json = res.json();
      } catch {
        // not JSON
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: res.statusCode, json: json as any };
    };
    const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) =>
      parsed(
        await app!.inject({
          method,
          url,
          headers: { ...headers(persona, method), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
        }),
      );
    const upload = async (persona: string, url: string, data: Buffer) => {
      const boundary = `----synthetic${randomBytes(8).toString('hex')}`;
      const payload = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="yayoi.csv"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        data,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return parsed(await app!.inject({ method: 'POST', url, headers: { ...headers(persona, 'POST'), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload }));
    };
    return { call, upload, books: demo!.ledger };
  }

  it('says which book the tab works on, and answers 409 for every write of the old book at 2 while it reads it', async () => {
    const { call, upload, books } = await demoApp();
    const editor = 'u-editor-c';
    const year = Number(T0.slice(0, 4));
    expect((await call(editor, 'GET', '/api/books/me')).json.bookMode).toBe('journals');

    // Before the switch: a deposit marked as booked elsewhere, to take the mark back later. The demo confirms no
    // deposit, so the mark is put on the book directly; booking and marking a deposit are tried on the store above.
    const marked = 'dp_00000000000000aa';
    books.linkDeposit(marked, null, '別に記帳済み（合成）', 'u-editor-c', T0);
    const accounts = (await call(editor, 'GET', '/api/books/settings')).json.accounts as { id: string; name: string }[];
    const id = (name: string) => accounts.find((a) => a.name === name)!.id;
    const journals = (await call(editor, 'GET', `/api/books/journals?fiscalYear=${year}`)).json;
    const manual = (journals.journals as { id: string; version: number; source: string; voided: boolean }[]).find((j) => j.source === 'manual' && !j.voided)!;
    expect(manual).toBeDefined();
    const voided = await call(editor, 'POST', `/api/books/journals/${manual.id}/void`, { expectedVersion: manual.version, note: '合成の取り消し' });
    expect(voided.status).toBe(200);
    const listed = (await call(editor, 'GET', `/api/books/journals?fiscalYear=${year}`)).json.total as number;
    const claim = (await call('u-viewer-b', 'GET', '/api/books/claims')).json.mine[0] as { id: string; version: number; state: string };
    expect(claim.state).toBe('submitted');
    const plan = (await call(editor, 'GET', `/api/books/yayoi/plan?fiscalYear=${year}`)).json;
    expect(plan.count).toBeGreaterThan(0);

    setBookVersion(books, '2', '切り替えの試験', { actor: 'u-editor-c', now: '2026-10-01T01:00:00.000Z' });
    expect((await call(editor, 'GET', '/api/books/me')).json.bookMode).toBe('ledger');
    const before = countsOf(books, OLD_TABLES);
    const entry = { form: 'expense', date: `${year}-07-15`, amountYen: 1_100, moneyAccountId: id('現金'), accountId: id('消耗品費'), toMoneyAccountId: null, debitAccountId: null, creditAccountId: null, counterparty: '合成ホームセンター', memo: '養生テープ', department: '' };
    const journalRows = `${['2000', '91', '', `${year}/07/03`, '消耗品費', '', '', '対象外', '500', '0', '現金', '', '', '対象外', '500', '0', '合成の支払', '', '', '0', '', '', '', '', 'no', '', ''].join(',')}\r\n`;
    const openingRows = `${year}/01/01,現金,借方,,,1\r\n${year}/01/01,繰越利益,貸方,,,1\r\n`;

    const refused: [string, { status: number; json: { message?: string } }][] = [
      ['journal', await call(editor, 'POST', '/api/books/journals', { clientToken: 'synthetic-token-000010', entry })],
      ['journal update', await call(editor, 'PUT', `/api/books/journals/${manual.id}`, { expectedVersion: voided.json.journal.version, entry })],
      ['journal restore', await call(editor, 'POST', `/api/books/journals/${manual.id}/restore`, { expectedVersion: voided.json.journal.version })],
      ['yayoi fixed', await call(editor, 'POST', `/api/books/journals/${manual.id}/yayoi-fixed`)],
      ['openings', await call(editor, 'PUT', '/api/books/openings', { fiscalYear: year, rows: [{ accountId: id('現金'), amountYen: 1_000 }, { accountId: id('繰越利益'), amountYen: -1_000 }] })],
      ['deposit unmark', await call(editor, 'POST', '/api/books/deposits/unmark', { depositId: marked })],
      ['yayoi export', await call(editor, 'POST', '/api/books/yayoi/export', { fiscalYear: year, expectedCount: plan.count })],
    ];
    for (const kind of ['journals', 'openings'] as const) {
      const data = Buffer.from(encodeShiftJis(kind === 'journals' ? journalRows : openingRows));
      const dry = await upload(editor, `/api/books/yayoi/import?kind=${kind}&dryRun=1`, data);
      expect([kind, dry.status]).toEqual([kind, 200]);
      refused.push([`yayoi import ${kind}`, await upload(editor, `/api/books/yayoi/import?kind=${kind}&dryRun=0&planToken=${dry.json.planToken}`, data)]);
    }
    for (const [name, res] of refused) expect([name, res.status, res.json?.message]).toEqual([name, 409, SWITCHED]);
    expect(countsOf(books, OLD_TABLES)).toEqual(before);

    // A claim is approved in the single-entry book (A-2: books-a2-ledger.test.ts), not in the old one; a new claim goes
    // in (the claims' own table). The old book still reads.
    expect((await call(editor, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: id('事務用品費') })).status).toBe(200);
    expect(countsOf(books, OLD_TABLES)).toEqual(before);
    const filed = await call('u-viewer-b', 'POST', '/api/books/claims', { clientToken: 'synthetic-token-000011', claim: { spentOn: `${year}-07-20`, amountYen: 700, payee: '合成商店', purpose: '電池', department: '', accountId: null, preapproval: '' } });
    expect(filed.status).toBe(201);
    const after = (await call(editor, 'GET', `/api/books/journals?fiscalYear=${year}`)).json;
    expect(after.total).toBe(listed);
    expect((await call(editor, 'GET', `/api/books/summary?fiscalYear=${year}`)).status).toBe(200);
  });
});
