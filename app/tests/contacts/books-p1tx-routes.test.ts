import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TX_SOURCES, type TxInput, type TxSource } from '../../src/shared/books-ledger.js';
import type { TxDetailResponse, TxListResponse } from '../../src/shared/books-ledger-tx.js';
import { createTx, LEDGER_REFUSALS, LedgerStore, linkLine, lineKey } from '../../src/server/books/ledger/index.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { EDITOR_C, NOACCESS_D, seedState, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// 帳簿・記帳 on the single-entry book (版 '2', 担当 P1-4, 2026-12-04): /api/books/ledger/tx…. While the book is still
// version '1' every route answers 409 ledger_inactive and writes nothing; after the switch 会計を見る reads and 会計の
// 確定 writes: the four kinds by hand, 直す・取り消す・取り消しを戻す with a reason and the version, 科目を直す for any
// source, and the second sending of a form makes one transaction. The demo's synthetic book (ledger/demo.ts) only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const NOW = '2026-12-01T00:00:00.000Z';
const YEAR = 2026;

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-p1tx-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

async function demoApp(version: '1' | '2' = '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, NOW, { bookVersion: version })!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(NOW) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
    const res = await app!.inject({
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
  const accounts = (await call(EDITOR_C, 'GET', '/api/books/settings')).json.accounts as { id: string; name: string }[];
  const id = (name: string) => accounts.find((a) => a.name === name)!.id;
  const count = () => Number((books.db.prepare('SELECT count(*) AS n FROM ledger_tx').get() as { n: number }).n);
  let token = 0;
  const nextToken = () => `synthetic-p1tx-${String(++token).padStart(6, '0')}`;
  const list = async (query = '') => (await call(VIEWER_B, 'GET', `/api/books/ledger/tx?fiscalYear=${YEAR}${query}`)).json as TxListResponse;
  const detail = async (txId: string) => (await call(VIEWER_B, 'GET', `/api/books/ledger/tx/${txId}`)).json as TxDetailResponse;
  return { books, ledger: LedgerStore.of(books), call, id, count, nextToken, list, detail };
}

type Demo = Awaited<ReturnType<typeof demoApp>>;

const expense = (d: Demo, extra: Record<string, unknown> = {}) => ({
  kind: 'expense',
  date: `${YEAR}-11-10`,
  amountYen: 4_400,
  accountId: d.id('現金'),
  toAccountId: null,
  categoryId: d.id('消耗品費'),
  toCategoryId: null,
  counterparty: '合成文具店',
  memo: '合成の画用紙',
  department: '企画課',
  ...extra,
});

describe('before the switch (版 1)', () => {
  it('answers 409 ledger_inactive to every route, for readers and writers, and writes nothing', async () => {
    const d = await demoApp('1');
    expect(d.count()).toBe(0);
    const inactive = LEDGER_REFUSALS.ledger_inactive.message;
    const fake = 'tx_0123456789abcdef';
    const calls: [string, 'GET' | 'PUT' | 'POST', string, unknown?][] = [
      [VIEWER_B, 'GET', `/api/books/ledger/tx?fiscalYear=${YEAR}`],
      [VIEWER_B, 'GET', `/api/books/ledger/tx/${fake}`],
      [EDITOR_C, 'POST', '/api/books/ledger/tx', { clientToken: d.nextToken(), tx: expense(d) }],
      [EDITOR_C, 'PUT', `/api/books/ledger/tx/${fake}`, { expectedVersion: 1, reason: '試験', tx: expense(d) }],
      [EDITOR_C, 'POST', `/api/books/ledger/tx/${fake}/void`, { expectedVersion: 1, reason: '試験' }],
      [EDITOR_C, 'POST', `/api/books/ledger/tx/${fake}/restore`, { expectedVersion: 1, reason: '試験' }],
      [EDITOR_C, 'POST', `/api/books/ledger/tx/${fake}/recategorize`, { expectedVersion: 1, reason: '試験', categoryId: d.id('事務用品費') }],
    ];
    for (const [who, method, url, body] of calls) {
      const res = await d.call(who, method, url, body);
      expect(res.status, `${method} ${url}`).toBe(409);
      expect(res.json.message).toBe(inactive);
    }
    expect(d.count()).toBe(0);
    // Who may not read still hears that first (the permission is checked before the version).
    expect((await d.call(NOACCESS_D, 'GET', `/api/books/ledger/tx?fiscalYear=${YEAR}`)).status).toBe(403);
    expect((await d.call(VIEWER_B, 'POST', '/api/books/ledger/tx', { clientToken: d.nextToken(), tx: expense(d) })).status).toBe(403);
  });
});

describe('after the switch (版 2)', () => {
  it('lets 会計を見る read and only 会計の確定 write', async () => {
    const d = await demoApp();
    const before = d.count();
    expect(before).toBeGreaterThan(0);
    expect((await d.call(NOACCESS_D, 'GET', `/api/books/ledger/tx?fiscalYear=${YEAR}`)).status).toBe(403);
    const listed = await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx?fiscalYear=${YEAR}`);
    expect(listed.status).toBe(200);
    const first = (listed.json as TxListResponse).txs[0]!;
    expect((await d.call(NOACCESS_D, 'GET', `/api/books/ledger/tx/${first.id}`)).status).toBe(403);
    for (const [method, url, body] of [
      ['POST', '/api/books/ledger/tx', { clientToken: d.nextToken(), tx: expense(d) }],
      ['PUT', `/api/books/ledger/tx/${first.id}`, { expectedVersion: first.version, reason: '試験', tx: expense(d) }],
      ['POST', `/api/books/ledger/tx/${first.id}/void`, { expectedVersion: first.version, reason: '試験' }],
      ['POST', `/api/books/ledger/tx/${first.id}/recategorize`, { expectedVersion: first.version, reason: '試験', categoryId: d.id('事務用品費') }],
    ] as const) {
      expect((await d.call(VIEWER_B, method, url, body)).status, `${method} ${url}`).toBe(403);
    }
    expect(d.count()).toBe(before);
    expect((await d.call(VIEWER_B, 'GET', '/api/books/ledger/tx/tx_0123456789abcdef')).status).toBe(404);
  });

  it('lists the year newest first, with the names, and narrows by kind, account, 科目, department, words and withdrawn ones', async () => {
    const d = await demoApp();
    const all = await d.list();
    expect(all.fiscalYear).toBe(YEAR);
    expect(all.total).toBe(all.txs.length);
    const keys = all.txs.map((t) => `${t.date}#${t.number}`);
    expect([...keys].sort().reverse()).toEqual(keys);
    // The demo's rows: a 移動 shows both accounts, a 付け替え both 科目, with the words of their kinds.
    const move = all.txs.find((t) => t.kind === 'move')!;
    expect(move).toMatchObject({ kindLabel: '移動', accountTitle: '普通預金', toAccountTitle: '現金', categoryTitle: null, sourceLabel: '手入力', editableHere: true, recategorizable: false });
    const reclass = all.txs.find((t) => t.kind === 'reclass')!;
    expect(reclass).toMatchObject({ kindLabel: '付け替え', categoryTitle: '消耗品費', toCategoryTitle: '事務用品費', accountTitle: null, recategorizable: true });
    expect(all.txs.every((t) => /^T-2026-\d{6}$/.test(t.number))).toBe(true);
    expect(all.departments).toEqual(['広報課', '渉外課', '当日運営課']);

    expect((await d.list('&kind=move')).txs.map((t) => t.id)).toEqual([move.id]);
    const cash = await d.list(`&accountId=${d.id('現金')}`);
    expect(cash.txs.length).toBeGreaterThan(0);
    expect(cash.txs.every((t) => t.accountId === d.id('現金') || t.toAccountId === d.id('現金'))).toBe(true);
    const supplies = await d.list(`&categoryId=${d.id('消耗品費')}`);
    expect(supplies.txs.every((t) => t.categoryId === d.id('消耗品費') || t.toCategoryId === d.id('消耗品費'))).toBe(true);
    expect(supplies.txs.some((t) => t.kind === 'reclass')).toBe(true);
    expect((await d.list(`&department=${encodeURIComponent('広報課')}`)).txs.map((t) => t.memo)).toEqual(['ポスター印刷']);
    // Words: the 科目's name, the amount, the number.
    expect((await d.list(`&q=${encodeURIComponent('広告宣伝')}`)).txs.map((t) => t.memo)).toEqual(['ポスター印刷']);
    expect((await d.list('&q=55000')).txs.map((t) => t.memo)).toEqual(['ポスター印刷']);
    expect((await d.list(`&q=${move.number}`)).txs.map((t) => t.id)).toEqual([move.id]);
    expect((await d.list(`&q=${encodeURIComponent('合成でない言葉')}`)).total).toBe(0);
    // Another year has none of these.
    expect((await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx?fiscalYear=${YEAR - 1}`)).json.total).toBe(0);
    expect((await d.call(VIEWER_B, 'GET', '/api/books/ledger/tx?kind=other')).status).toBe(400);
  });

  it('makes the four kinds by hand (手入力), with 発生日 only when it differs, and refuses the fields of another kind', async () => {
    const d = await demoApp();
    const made: TxDetailResponse[] = [];
    const send = async (tx: Record<string, unknown>) => d.call(EDITOR_C, 'POST', '/api/books/ledger/tx', { clientToken: d.nextToken(), tx });
    const base = { counterparty: '', memo: '', department: '', accountId: null, toAccountId: null, categoryId: null, toCategoryId: null };
    for (const tx of [
      { ...base, kind: 'income', date: `${YEAR}-11-02`, amountYen: 12_000, accountId: d.id('普通預金'), categoryId: d.id('協賛金'), counterparty: '合成商会', memo: '協賛金の入金' },
      // 発生日 before 日付: a cost of October paid in November (the year by 発生日).
      { ...base, kind: 'expense', date: `${YEAR}-11-05`, accrualDate: `${YEAR}-10-28`, amountYen: 3_300, accountId: d.id('現金'), categoryId: d.id('消耗品費'), memo: '合成の養生テープ' },
      { ...base, kind: 'move', date: `${YEAR}-11-06`, accrualDate: null, amountYen: 10_000, accountId: d.id('現金'), toAccountId: d.id('普通預金'), memo: '預け入れ' },
      { ...base, kind: 'reclass', date: `${YEAR}-11-07`, amountYen: 500, categoryId: d.id('事務用品費'), toCategoryId: d.id('消耗品費'), memo: '付け替え' },
    ]) {
      const res = await send(tx);
      expect(res.status, String(tx.kind)).toBe(201);
      made.push(res.json as TxDetailResponse);
    }
    expect(made.map((m) => m.tx.kind)).toEqual(['income', 'expense', 'move', 'reclass']);
    expect(made.every((m) => m.tx.source === 'manual' && m.tx.sourceRef === null && m.tx.version === 1 && m.tx.createdByName !== '')).toBe(true);
    expect(made[1]!.tx).toMatchObject({ date: `${YEAR}-11-05`, accrualDate: `${YEAR}-10-28` });
    expect(made[2]!.tx.accrualDate).toBe(`${YEAR}-11-06`);
    expect(made[0]!.revisions).toEqual([expect.objectContaining({ action: 'created', actionLabel: '記帳しました', reason: '', changes: [] })]);
    const ids = (await d.list()).txs.map((t) => t.id);
    for (const m of made) expect(ids).toContain(m.tx.id);

    const before = d.count();
    // A 科目 on a 移動, a 先の口座 on a 支出, 発生日 ≠ 日付 on a 移動, an account that is not money, the source given.
    const refused: [Record<string, unknown>, string | null][] = [
      [{ ...base, kind: 'move', date: `${YEAR}-11-06`, amountYen: 1, accountId: d.id('現金'), toAccountId: d.id('普通預金'), categoryId: d.id('消耗品費') }, 'categoryId'],
      [{ ...expense(d), toAccountId: d.id('普通預金') }, 'toAccountId'],
      [{ ...base, kind: 'move', date: `${YEAR}-11-06`, accrualDate: `${YEAR}-11-01`, amountYen: 1, accountId: d.id('現金'), toAccountId: d.id('普通預金') }, 'accrualDate'],
      [{ ...expense(d), amountYen: 0 }, 'amountYen'],
      [{ ...expense(d), date: '2026/11/10' }, 'date'],
    ];
    for (const [tx, field] of refused) {
      const res = await send(tx);
      expect(res.status, JSON.stringify(tx)).toBe(422);
      expect(res.json.details?.field ?? res.json.field ?? null, JSON.stringify(tx)).toBe(field);
    }
    expect((await send(expense(d, { accountId: d.id('消耗品費') }))).status).toBe(422);
    // The source is this screen's (手入力): a form that names one is not taken.
    expect((await send({ ...expense(d), source: 'claim' })).status).toBe(400);
    expect(d.count()).toBe(before);
  });

  it('makes one transaction for the second sending of the same form', async () => {
    const d = await demoApp();
    const before = d.count();
    const clientToken = d.nextToken();
    const first = await d.call(EDITOR_C, 'POST', '/api/books/ledger/tx', { clientToken, tx: expense(d) });
    const again = await d.call(EDITOR_C, 'POST', '/api/books/ledger/tx', { clientToken, tx: expense(d) });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.json.tx.id).toBe(first.json.tx.id);
    expect(again.json.tx.number).toBe(first.json.tx.number);
    expect(d.count()).toBe(before + 1);
  });

  it('changes, withdraws and restores with a reason and the version, keeping what changed in the revisions', async () => {
    const d = await demoApp();
    const made = (await d.call(EDITOR_C, 'POST', '/api/books/ledger/tx', { clientToken: d.nextToken(), tx: expense(d) })).json as TxDetailResponse;
    const id = made.tx.id;
    const put = (body: Record<string, unknown>) => d.call(EDITOR_C, 'PUT', `/api/books/ledger/tx/${id}`, body);

    // No reason: 422 on the reason; an old version: 409 conflict. Nothing changes.
    const noReason = await put({ expectedVersion: 1, tx: expense(d, { amountYen: 4_950 }) });
    expect(noReason.status).toBe(422);
    expect(noReason.json.details?.field).toBe('reason');
    expect((await put({ expectedVersion: 1, reason: '  ', tx: expense(d, { amountYen: 4_950 }) })).status).toBe(422);
    const changed = await put({ expectedVersion: 1, reason: 'レシートの金額の打ち間違い', tx: expense(d, { amountYen: 4_950, memo: '合成の画用紙と色紙' }) });
    expect(changed.status).toBe(200);
    const after = changed.json as TxDetailResponse;
    expect(after.tx).toMatchObject({ amountYen: 4_950, version: 2, number: made.tx.number });
    expect(after.revisions[0]).toMatchObject({ action: 'updated', actionLabel: '直しました', reason: 'レシートの金額の打ち間違い' });
    expect(after.revisions[0]!.changes).toEqual([
      { field: 'amountYen', label: '金額', before: '4,400円', after: '4,950円' },
      { field: 'memo', label: '摘要', before: '合成の画用紙', after: '合成の画用紙と色紙' },
    ]);
    const stale = await put({ expectedVersion: 1, reason: '古い版', tx: expense(d, { amountYen: 1 }) });
    expect(stale.status).toBe(409);
    expect(stale.json.message).toBe(LEDGER_REFUSALS.conflict.message);
    // The year of 発生日 does not change (the number goes by it).
    expect((await put({ expectedVersion: 2, reason: '年度', tx: expense(d, { accrualDate: `${YEAR - 1}-12-20` }) })).json.message).toBe(LEDGER_REFUSALS.year_change.message);

    const voidIt = (body: Record<string, unknown>) => d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${id}/void`, body);
    expect((await voidIt({ expectedVersion: 2 })).status).toBe(422);
    expect((await voidIt({ expectedVersion: 1, reason: '二重' })).status).toBe(409);
    const voided = await voidIt({ expectedVersion: 2, reason: '同じ買い物を二重に記帳した' });
    expect(voided.status).toBe(200);
    expect(voided.json.tx).toMatchObject({ voided: true, voidReason: '同じ買い物を二重に記帳した', version: 3 });
    expect(voided.json.tx.voidedByName).toBeTruthy();
    expect((await d.list()).txs.some((t) => t.id === id)).toBe(false);
    expect((await d.list('&voided=1')).txs.find((t) => t.id === id)?.voided).toBe(true);
    // A withdrawn one is not changed or recategorized until it is restored.
    expect((await put({ expectedVersion: 3, reason: '直す', tx: expense(d) })).json.message).toBe(LEDGER_REFUSALS.voided.message);
    expect((await voidIt({ expectedVersion: 3, reason: 'もう一度' })).json.message).toBe(LEDGER_REFUSALS.voided.message);

    const restore = (body: Record<string, unknown>) => d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${id}/restore`, body);
    expect((await restore({ expectedVersion: 3 })).status).toBe(422);
    const restored = await restore({ expectedVersion: 3, reason: '二重ではなかった' });
    expect(restored.status).toBe(200);
    expect(restored.json.tx).toMatchObject({ voided: false, version: 4 });
    expect((await restore({ expectedVersion: 4, reason: 'もう一度' })).json.message).toBe(LEDGER_REFUSALS.not_voided.message);
    const revisions = (await d.detail(id)).revisions.map((r) => [r.actionLabel, r.reason]);
    expect(revisions).toEqual([
      ['取り消しを戻しました', '二重ではなかった'],
      ['取り消しました', '同じ買い物を二重に記帳した'],
      ['直しました', 'レシートの金額の打ち間違い'],
      ['記帳しました', ''],
    ]);
  });

  it('changes the 科目 with a reason, of a transaction of any source, but not of a 移動', async () => {
    const d = await demoApp();
    const all = await d.list();
    const reclass = all.txs.find((t) => t.kind === 'reclass')!;
    const move = all.txs.find((t) => t.kind === 'move')!;
    const recat = (txId: string, body: Record<string, unknown>) => d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${txId}/recategorize`, body);

    // A transaction the 立替精算 made: changed on its own screen, but its 科目 here.
    const claimTx = createTx(d.ledger, { ...expense(d), memo: '合成の立替', source: 'claim', sourceRef: 'cl_00000000000000aa:payment' } as TxInput, { by: 'claim', actor: EDITOR_C, now: NOW });
    const shown = (await d.detail(claimTx.id)).tx;
    expect(shown).toMatchObject({ editableHere: false, recategorizable: true, sourceLabel: '立替精算' });
    expect(shown.editElsewhere).toContain('立替精算の画面');
    expect((await recat(claimTx.id, { expectedVersion: 1, categoryId: d.id('事務用品費') })).json.details?.field).toBe('reason');
    const done = await recat(claimTx.id, { expectedVersion: 1, reason: '文具だった', categoryId: d.id('事務用品費') });
    expect(done.status).toBe(200);
    expect(done.json.tx).toMatchObject({ categoryTitle: '事務用品費', version: 2 });
    expect(done.json.revisions[0]).toMatchObject({ action: 'recategorized', actionLabel: '科目を直しました', reason: '文具だった', changes: [{ field: 'categoryId', label: '科目', before: '消耗品費', after: '事務用品費' }] });
    // Not to an account of money, nor across income and spending on a 付け替え.
    expect((await recat(claimTx.id, { expectedVersion: 2, reason: '口座', categoryId: d.id('現金') })).status).toBe(422);
    expect((await recat(reclass.id, { expectedVersion: reclass.version, reason: '種類', toCategoryId: d.id('協賛金') })).json.message).toBe(LEDGER_REFUSALS.reclass_kinds.message);
    const reclassed = await recat(reclass.id, { expectedVersion: reclass.version, reason: '先を直す', toCategoryId: d.id('広告宣伝費') });
    expect(reclassed.json.tx).toMatchObject({ categoryTitle: '消耗品費', toCategoryTitle: '広告宣伝費' });
    expect(reclassed.json.revisions[0].changes).toEqual([{ field: 'toCategoryId', label: '付け替える先の科目', before: '事務用品費', after: '広告宣伝費' }]);
    // A 移動 has no 科目.
    expect((await recat(move.id, { expectedVersion: move.version, reason: '科目', categoryId: d.id('消耗品費') })).json.message).toBe(LEDGER_REFUSALS.category_kind.message);
    // A stale version.
    expect((await recat(claimTx.id, { expectedVersion: 1, reason: '古い版', categoryId: d.id('消耗品費') })).json.message).toBe(LEDGER_REFUSALS.conflict.message);
  });

  it('says for each source whether this screen changes it, as the writes do (手入力・移行・弥生から)', async () => {
    const d = await demoApp();
    const bySource = new Map<TxSource, boolean>();
    for (const [i, source] of TX_SOURCES.entries()) {
      const t = createTx(d.ledger, { ...expense(d), memo: `出どころ ${source}`, source, sourceRef: `synthetic-source-${i}` } as TxInput, { by: source, actor: EDITOR_C, now: NOW });
      const view = (await d.detail(t.id)).tx;
      const res = await d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${t.id}/void`, { expectedVersion: t.version, reason: '出どころの試験' });
      // What the screen says is what the write does.
      expect(res.status === 200, source).toBe(view.editableHere);
      if (!view.editableHere) {
        expect(res.json.message).toBe(LEDGER_REFUSALS.not_owner.message);
        expect(view.editElsewhere, source).toBeTruthy();
      } else expect(view.editElsewhere).toBeNull();
      bySource.set(source, view.editableHere);
    }
    expect([...bySource].filter(([, ok]) => ok).map(([s]) => s)).toEqual(['manual', 'migration', 'yayoi']);
  });

  it('shows the item a transaction paid and its statement line, and keeps their parts from changing here', async () => {
    const d = await demoApp();
    // The demo's 未収 half received (settleItems by 'manual'): the item, what is left, and the amount kept.
    const received = (await d.list()).txs.find((t) => t.itemId !== null)!;
    const shown = await d.detail(received.id);
    expect(shown.item).toMatchObject({ kind: 'receivable', kindLabel: '未収', ownerLabel: '移行（前の帳簿から）', amountYen: 100_000, settledYen: 60_000, openYen: 40_000, state: 'open' });
    expect(shown.link).toBeNull();
    const asIs = {
      kind: received.kind,
      date: received.date,
      accrualDate: received.accrualDate,
      amountYen: received.amountYen,
      accountId: received.accountId,
      toAccountId: null,
      categoryId: received.categoryId,
      toCategoryId: null,
      counterparty: received.counterparty,
      memo: received.memo,
      department: received.department,
    };
    const bound = await d.call(EDITOR_C, 'PUT', `/api/books/ledger/tx/${received.id}`, { expectedVersion: received.version, reason: '金額', tx: { ...asIs, amountYen: 50_000 } });
    expect(bound.json.message).toBe(LEDGER_REFUSALS.item_bound.message);
    // Its words can still change.
    const memo = await d.call(EDITOR_C, 'PUT', `/api/books/ledger/tx/${received.id}`, { expectedVersion: received.version, reason: '摘要', tx: { ...asIs, memo: '協賛金の一部（合成）' } });
    expect(memo.status).toBe(200);

    // Tied to a statement line: shown, and not withdrawn until untied.
    const made = (await d.call(EDITOR_C, 'POST', '/api/books/ledger/tx', { clientToken: d.nextToken(), tx: expense(d, { accountId: d.id('普通預金') }) })).json as TxDetailResponse;
    const fields = { accountId: d.id('普通預金'), date: made.tx.date, direction: 'out' as const, amountYen: made.tx.amountYen, description: 'ｺﾞｳｾｲﾌﾞﾝｸﾞﾃﾝ', balanceYen: null };
    linkLine(d.ledger, { kind: 'statement', id: 'synthetic-line-1', accountId: fields.accountId, date: fields.date, direction: 'out', amountYen: fields.amountYen, key: lineKey(fields) }, [made.tx.id], '', { actor: EDITOR_C, now: NOW });
    const linked = await d.detail(made.tx.id);
    expect(linked.link).toMatchObject({ lineKind: 'statement', lineKindLabel: '口座の明細', lineDate: made.tx.date, direction: 'out', lineAmountYen: 4_400 });
    expect((await d.call(EDITOR_C, 'POST', `/api/books/ledger/tx/${made.tx.id}/void`, { expectedVersion: linked.tx.version, reason: '結び付いている' })).json.message).toBe(LEDGER_REFUSALS.linked.message);
  });
});
