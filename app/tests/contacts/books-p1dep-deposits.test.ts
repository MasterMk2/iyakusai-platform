import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LedgerStore } from '../../src/server/books/ledger/index.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 入金から記帳、切り替えのあと (版 '2', P1-6): the payments screen's confirmed deposits go into the single-entry book
// as 収入 tied to their statement line, are marked as booked elsewhere, and are taken back with a reason.
// The demo's synthetic books only.

const ORIGIN = `http://${TEST_HOST}`;
let dir = '';

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-p1dep-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function demo(version: '1' | '2') {
  const seed = await seedState();
  const books = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, { bookVersion: version });
  expect(books).not.toBeNull();
  let tick = 0;
  const app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: books });
  const call = async (persona: string, method: 'GET' | 'POST', url: string, body?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: unknown = null;
    try {
      json = res.json();
    } catch {
      // not JSON
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: json as any };
  };
  return { app, books: books!, call };
}

describe('入金から記帳（版 2）', () => {
  it('answers 409 before the switch', async () => {
    const { app, call } = await demo('1');
    try {
      expect((await call('u-editor-c', 'GET', '/api/books/ledger/deposits')).status).toBe(409);
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/mark', { depositId: 'dp_0000000000000001', note: '' })).status).toBe(409);
    } finally {
      await app.close();
    }
  });

  it('books, marks and takes back deposits on the single-entry book, once each, with the counts', async () => {
    const { app, books, call } = await demo('2');
    try {
      // The demo confirms nothing: confirm two of its deposits against two open invoices (the payments screen's own write).
      const deposits = books.payments.deposits();
      const invoices = books.payments.openInvoices();
      expect(deposits.length).toBeGreaterThanOrEqual(2);
      expect(invoices.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < 2; i += 1) {
        const inv = invoices[i]!;
        expect(books.payments.confirm(inv.id, inv.version, [deposits[i]!.id], { note: '合成の試験' }, 'u-editor-c', T0)).not.toBeNull();
      }
      const first = await call('u-editor-c', 'GET', '/api/books/ledger/deposits');
      expect(first.status).toBe(200);
      expect(first.json.paymentsAvailable).toBe(true);
      const toBook = first.json.toBook as { depositId: string; amountYen: number; suggestedAccountId: string | null }[];
      expect(toBook.length).toBeGreaterThanOrEqual(2);
      const money = first.json.moneyAccounts[0].id as string;
      const income = (toBook[0]!.suggestedAccountId ?? first.json.incomeAccounts[0].id) as string;
      const summary0 = (await call('u-editor-c', 'GET', '/api/books/summary')).json;
      expect(summary0.sectionCounts.deposits).toBe(toBook.length);

      // 会計を見るだけの人は読めるが書けない
      expect((await call('u-viewer-b', 'GET', '/api/books/ledger/deposits')).status).toBe(200);
      expect((await call('u-viewer-b', 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: toBook[0]!.depositId, moneyAccountId: money, accountId: income }] })).status).toBe(403);

      // 記帳：収入の取引ができ、明細の行に結ばれる。二度目は断る
      const a = toBook[0]!;
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: a.depositId, moneyAccountId: money, accountId: income }] })).json).toEqual({ booked: 1 });
      const ledger = LedgerStore.of(books.ledger);
      const tx = ledger.txBySource('payments', a.depositId)!;
      expect(tx).toMatchObject({ kind: 'income', amountYen: a.amountYen, accountId: money, categoryId: income });
      expect(ledger.liveLinkOfTx(tx.id)?.lineKind).toBe('payments_deposit');
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: a.depositId, moneyAccountId: money, accountId: income }] })).status).toBe(409);
      const after = (await call('u-editor-c', 'GET', '/api/books/ledger/deposits')).json;
      expect(after.booked.map((d: { depositId: string; journalNumber: string }) => [d.depositId, d.journalNumber])).toEqual([[a.depositId, tx.number]]);
      expect(after.toBook).toHaveLength(toBook.length - 1);

      // 別に記帳済みの印と、それを外す
      const b = toBook[1]!;
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/mark', { depositId: b.depositId, note: '' })).json).toEqual({ marked: true });
      const marked = (await call('u-editor-c', 'GET', '/api/books/ledger/deposits')).json;
      expect(marked.markedElsewhere.map((d: { depositId: string; note: string }) => [d.depositId, d.note])).toEqual([[b.depositId, '別に記帳済み（弥生など）']]);
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/unmark', { depositId: a.depositId })).status).toBe(409);
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/unmark', { depositId: b.depositId })).json).toEqual({ unmarked: true });

      // 記帳を取り消す：理由が要る。取引は取り消し、行は外れ、また記帳できる
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/unbook', { depositId: a.depositId, reason: '' })).status).toBe(422);
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/unbook', { depositId: a.depositId, reason: '入金確認で確定を取り消したため' })).json).toEqual({ unbooked: 1 });
      expect(ledger.tx(tx.id)).toMatchObject({ voided: true, voidReason: '入金確認で確定を取り消したため' });
      const back = (await call('u-editor-c', 'GET', '/api/books/ledger/deposits')).json;
      expect(back.toBook).toHaveLength(toBook.length);
      expect(back.booked).toEqual([]);
      expect((await call('u-editor-c', 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: a.depositId, moneyAccountId: money, accountId: income }] })).json).toEqual({ booked: 1 });
    } finally {
      await app.close();
    }
  }, 30_000);
});
