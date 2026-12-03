import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setBookVersion } from '../../src/server/books/ledger/mode.js';
import { LedgerStore } from '../../src/server/books/ledger/store.js';
import { createTx } from '../../src/server/books/ledger/write.js';
import { seedDemoLedger } from '../../src/server/books/demo.js';
import type { SheetTabContext, SheetTabModule } from '../../src/server/books/sheet-tab-modules.js';
import { sheetTabs } from '../../src/server/books/sheet-tabs.js';
import { BooksStore } from '../../src/server/books/store.js';
import { booksOf } from '../../src/server/books/views.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// What the parts of the books plug in beside P0a's list (2026-12-03, P0b-3): their own tabs of the master spreadsheet
// (after the books' own, in order, only while the part is switched on, with a line in the 案内 tab) and receipts on a
// transaction of the single-entry book. The switch is tried with a made-up part. Synthetic names and amounts only.

vi.mock('../../src/shared/books-features.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/shared/books-features.js')>();
  return { ...real, BOOKS_FEATURES: [{ key: 'trial-part', label: '試しの機能', owner: 'P0b' }] };
});

vi.setConfig({ testTimeout: 60_000 });

const NOW = '2026-10-01T00:00:00.000Z';
const OWN = ['案内', '収支一覧', '口座残高', '予算と実績', '立替精算', '仕訳帳', '残高試算表', '期首残高', '科目', '取り消した仕訳'];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let dir: string;
let store: BooksStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-p0b3-'));
  store = new BooksStore(dir);
  seedDemoLedger(store, [], NOW);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const b = () => booksOf(store, () => '合成 担当');
const titles = (modules?: readonly SheetTabModule[], prefix = '') => sheetTabs(store, b(), prefix, 2026, NOW, modules).map((t) => t.title);
const guideOf = (modules?: readonly SheetTabModule[], prefix = '') => sheetTabs(store, b(), prefix, 2026, NOW, modules)[0]!.rows;

describe('books p0b-3: the parts’ tabs of the master spreadsheet', () => {
  it('writes the same tabs as before while no part adds any (the real list)', () => {
    expect(titles()).toEqual(OWN);
    expect(titles([])).toEqual(OWN);
    expect(guideOf([])).toEqual(guideOf());
  });

  it('adds a part’s tabs after the books’ own, in order, with a line each in the 案内 tab, and only while it is on', () => {
    const seen: SheetTabContext[] = [];
    const modules: SheetTabModule[] = [
      { key: 'later', order: 20, build: (ctx) => [{ tab: { title: ctx.tab('後の表'), rows: [['見出し'], ['行']] }, about: '後の機能の表。' }] },
      {
        key: 'trial',
        order: 10,
        feature: 'trial-part',
        build: (ctx) => {
          seen.push(ctx);
          return [{ tab: { title: ctx.tab('試しの表'), rows: [['日付', '金額（円）'], ['2026-07-01', 1_000]], dates: [0], yen: [1] }, about: '試しの機能の表。' }];
        },
      },
    ];
    // Off: the part gives nothing (and is not even asked); a part without a switch is always there.
    expect(titles(modules, '基盤_')).toEqual([...OWN.map((t) => `基盤_${t}`), '基盤_後の表']);
    expect(seen).toHaveLength(0);

    store.setSetting('features', { 'trial-part': true });
    expect(titles(modules, '基盤_')).toEqual([...OWN.map((t) => `基盤_${t}`), '基盤_試しの表', '基盤_後の表']);
    const guide = guideOf(modules, '基盤_');
    const at = guide.findIndex((r) => r[0] === '基盤_取り消した仕訳');
    expect(guide.slice(at + 1, at + 3)).toEqual([
      ['基盤_試しの表', '試しの機能の表。'],
      ['基盤_後の表', '後の機能の表。'],
    ]);
    // What a part gets: the year, the time written, the book's mode, the single-entry book and the prefix.
    const ctx = seen[seen.length - 1]!;
    expect(ctx).toMatchObject({ fiscalYear: 2026, writtenAt: NOW, mode: 'journals' });
    expect(ctx.ledger).toBe(LedgerStore.of(store));
    expect(ctx.tab('x')).toBe('基盤_x');
    setBookVersion(store, '2', '試験', { actor: 'u-synthetic', now: NOW });
    titles(modules);
    expect(seen[seen.length - 1]!.mode).toBe('ledger');
  });

  it('stops on two tabs of the same name rather than writing over one', () => {
    const twin: SheetTabModule = { key: 'twin', order: 1, build: (ctx) => [{ tab: { title: ctx.tab('科目'), rows: [['x']] }, about: '' }] };
    expect(() => titles([twin])).toThrow('タブの名前が重なっています');
  });
});

describe('books p0b-3: receipts on a transaction of the single-entry book', () => {
  const ORIGIN = `http://${TEST_HOST}`;
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  it('keeps a receipt on a transaction: 会計を見る reads it, 会計の確定 takes it off', async () => {
    const seed = await seedState();
    const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0)!;
    const books = demo.ledger;
    let tick = 0;
    app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
    const call = async (persona: string, method: 'GET' | 'POST', url: string) => {
      const res = await app!.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}) } });
      return { status: res.statusCode, type: String(res.headers['content-type'] ?? '') };
    };
    setBookVersion(books, '2', '試験', { actor: 'u-editor-c', now: T0 });
    const id = (name: string) => books.accountNamed(name)!.id;
    const tx = createTx(
      LedgerStore.of(books),
      { kind: 'expense', date: '2026-07-01', accrualDate: '2026-07-01', amountYen: 1_000, accountId: id('現金'), toAccountId: null, categoryId: id('消耗品費'), toCategoryId: null, counterparty: '合成商店', memo: '合成の文具', department: '', source: 'manual', sourceRef: null },
      { by: 'manual', actor: 'u-editor-c', now: T0 },
    );
    const receipt = books.addReceipt('tx', tx.id, { name: '領収書.png', type: 'image/png', data: PNG }, 5, 'u-editor-c', T0);
    expect(books.receiptsOf('tx', [tx.id]).get(tx.id)?.map((r) => r.id)).toEqual([receipt.id]);
    expect(books.receipts('journal', tx.id)).toEqual([]);

    const read = await call('u-viewer-b', 'GET', `/api/books/receipts/${receipt.id}`);
    expect(read).toMatchObject({ status: 200, type: 'image/png' });
    expect((await call('u-noaccess-d', 'GET', `/api/books/receipts/${receipt.id}`)).status).toBe(404);
    expect((await call('u-viewer-b', 'POST', `/api/books/receipts/${receipt.id}/remove`)).status).toBe(403);
    expect((await call('u-editor-c', 'POST', `/api/books/receipts/${receipt.id}/remove`)).status).toBe(200);
    expect(books.receipts('tx', tx.id)).toEqual([]);
  });
});
