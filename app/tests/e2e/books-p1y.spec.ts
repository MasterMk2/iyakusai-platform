import type { APIRequestContext, Download, Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 弥生 after the switch to the single-entry book (版 '2', 担当 P1y-4, 2026-12-04), on the demo of port 5183
// (SMM_DEMO_BOOKS_VERSION=2, playwright.config.ts). The preview says how many 弥生 journals, which transaction goes in
// two (発生 and 決済) and why the export waits (a bridge account not found: 前受金 is not among the demo's accounts);
// the bridge is chosen on the screen, the year is written, the file is saved under its name (Shift_JIS, the marks of
// the halves inside) and saved again from the list; a transaction withdrawn after it went to 弥生 is listed to fix by
// hand and taken off with 弥生で直した. The import from 弥生: a synthetic 弥生 file (Shift_JIS, 27 項目, made here) is
// previewed as soon as it is chosen; what does not fit is decided on the screen (組む again, 科目を決める, 基盤で記録済み,
// あとで, the kind of a new 科目), each choice reading the preview again; a 422 on a choice is shown by its row, a 409
// (the book changed after the preview) reads the preview again with the choices kept; the import is recorded, and the
// same file read again has nothing new. A file the export wrote, read back, imports nothing (only 弥生's keys of the
// journals sent from here are kept). 弥生's opening balances are compared, not imported. On a phone (375px, touch)
// nothing scrolls sideways and every control (the ticked rows too) is 44px.
//
// The demo's book stays between runs (the demo reset leaves it) and is shared with the other specs of this port, and
// neither an export nor an import can be taken back: each run makes its own transactions and 弥生 files (synthetic,
// 摘要 starting with "p1y-e2e" and the run's id, amounts new each run so that nothing pairs with what a run before
// left) and looks at those only. What stays in the demo's folder a run: from the export, three transactions (two
// withdrawn at the end; the money received before its 発生日 stays, written to 弥生), two export files and the halves
// written, the "fixed in 弥生" marks and the record of the bridge settings (the bridge for 前受金 is put back to the
// default, none, at the end, so the next run finds the same stop; a run that fails before its export withdraws what it
// made); from the import, two transactions written by hand (one matched with a journal of 弥生, its 摘要 edited once;
// one written to 弥生 by a second export file), the transactions and items imported from two files (source 弥生: the
// items are paid in the same file, so none is left open), 弥生's keys of three files, the "in 弥生" halves of the
// matched one and three records of imports. The 科目 of unknown kind is left for later, so it is never made.

test.use({ baseURL: 'http://127.0.0.1:5183' });

const RUN = Date.now().toString(36);
const MARK = 'p1y-e2e';
const EDITOR = 'u-editor-c';

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

interface Made {
  id: string;
  number: string;
  version: number;
}

interface Plan {
  count: number;
  planHash: string;
  entries: { txId: string; number: string; piece: string }[];
  missingBridges: { txId: string }[];
  toFix: unknown[];
  bridges: { version: number; bridges: { role: string; chosenId: string | null }[] };
}

/** The editor's API: the accounts by name, the year, and transactions made by hand (the demo's synthetic book). */
async function bookApi(api: APIRequestContext) {
  const accounts = (await (await api.get('/api/books/settings')).json()).accounts as { id: string; name: string }[];
  const id = (name: string) => {
    const found = accounts.find((a) => a.name === name);
    if (!found) throw new Error(`no account ${name} in the demo`);
    return found.id;
  };
  const year = ((await (await api.get('/api/books/me')).json()) as { fiscalYear: number }).fiscalYear;
  const make = async (tx: { kind: 'income' | 'expense'; date: string; accrualDate: string; amountYen: number; account: string; category: string; memo: string }): Promise<Made> => {
    const res = await api.post('/api/books/ledger/tx', {
      data: {
        // One token a transaction (a token sent again gives back the transaction made with it).
        clientToken: `e2e-p1y-${RUN}-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`,
        tx: { kind: tx.kind, date: tx.date, accrualDate: tx.accrualDate, amountYen: tx.amountYen, accountId: id(tx.account), categoryId: id(tx.category), counterparty: '', memo: tx.memo, department: '' },
      },
    });
    expect(res.status(), await res.text()).toBe(201);
    const made = (await res.json()).tx as Made;
    return made;
  };
  const plan = async (): Promise<Plan> => (await api.get(`/api/books/ledger/yayoi/plan?fiscalYear=${year}`)).json();
  const voidTx = async (txId: string) => {
    const now = (await (await api.get(`/api/books/ledger/tx/${txId}`)).json()).tx as Made & { voided: boolean };
    if (now.voided) return;
    const res = await api.post(`/api/books/ledger/tx/${txId}/void`, { data: { expectedVersion: now.version, reason: '試験で取り消す' } });
    expect(res.ok(), await res.text()).toBe(true);
  };
  /** The bridge of a kind back to the default (none chosen). */
  const defaultBridge = async (role: string) => {
    const now = (await (await api.get('/api/books/ledger/yayoi/bridges')).json()) as Plan['bridges'];
    if (now.bridges.find((b) => b.role === role)?.chosenId === null) return;
    const res = await api.put('/api/books/ledger/yayoi/bridges', { data: { expectedVersion: now.version, accounts: { [role]: null } } });
    expect(res.ok(), await res.text()).toBe(true);
  };
  /** A run that failed before its export left a transaction waiting for a bridge: withdrawn, so this run can write. */
  const clearLeftovers = async () => {
    for (const m of (await plan()).missingBridges) {
      const tx = (await (await api.get(`/api/books/ledger/tx/${m.txId}`)).json()).tx as { memo: string };
      expect(tx.memo.startsWith(MARK), `a transaction of another spec waits for a bridge account: ${tx.memo}`).toBe(true);
      await voidTx(m.txId);
    }
  };
  return { year, make, plan, voidTx, defaultBridge, clearLeftovers };
}

async function openYayoi(page: Page) {
  await loginAs(page, EDITOR);
  await openTab(page, 'books');
  await page.getByTestId('books-section-yayoi').click();
  await expect(page.getByTestId('yayoi-ledger')).toBeVisible();
  await expect(page.getByTestId('yayoi-ledger-summary')).toBeVisible();
}

/** The preview's list opened (it starts closed when it is long). */
async function openEntries(page: Page) {
  const list = page.getByTestId('yayoi-ledger-entries');
  if (!(await list.evaluate((d) => (d as HTMLDetailsElement).open))) await list.locator('summary').click();
}

/** The file saved: its name, and its rows read as 弥生 reads them (Shift_JIS, CRLF). */
async function savedFile(download: Download): Promise<{ name: string; rows: string[] }> {
  const bytes = await readFile(await download.path());
  const text = new TextDecoder('shift_jis').decode(bytes);
  return { name: download.suggestedFilename(), rows: text.split('\r\n').filter((r) => r !== '') };
}

const FILE_NAME = /^弥生取込用_仕訳_\d{14}\.csv$/;

// ---- 弥生's files (synthetic, made here as 弥生 writes them)

let sjisTable: Map<string, number> | null = null;

/** Text as Shift_JIS bytes (Windows-31J, as 弥生 writes; the table from the platform's decoder, the first code kept). */
function shiftJis(text: string): Buffer {
  if (!sjisTable) {
    const table = new Map<string, number>();
    const decoder = new TextDecoder('shift_jis');
    for (let lead = 0x81; lead <= 0xfc; lead += 1) {
      if (lead >= 0xa0 && lead <= 0xdf) continue;
      for (let trail = 0x40; trail <= 0xfc; trail += 1) {
        if (trail === 0x7f) continue;
        const ch = decoder.decode(new Uint8Array([lead, trail]));
        if (ch.length === 1 && ch !== '�' && !table.has(ch)) table.set(ch, (lead << 8) | trail);
      }
    }
    sjisTable = table;
  }
  const out: number[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    const code = c < 0x80 ? c : sjisTable.get(ch);
    if (code === undefined) throw new Error(`not in Shift_JIS: ${ch}`);
    if (code < 0x100) out.push(code);
    else out.push(code >> 8, code & 0xff);
  }
  return Buffer.from(out);
}

interface YRow {
  /** 伝票No: the key is then no:日付:伝票No, and the same number with another content is a journal changed in 弥生. */
  no?: string;
  date: string;
  debit: string;
  credit: string;
  yen: number;
  memo: string;
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
/** One journal of two lines (識別フラグ 2000, 27 項目). Without 伝票No its key is its content's, new each run (the run's id in 摘要). */
const yrow = (r: YRow) =>
  ['2000', r.no ?? '', '', r.date.replaceAll('-', '/'), r.debit, '', '', '対象外', String(r.yen), '0', r.credit, '', '', '対象外', String(r.yen), '0', r.memo, '', '', '0', '', '', '', '', 'no', '', ''].map(cell).join(',');
const yfile = (rows: string[]) => shiftJis(rows.map((r) => `${r}\r\n`).join(''));

/**
 * Amounts new each run (an item a run before left open is not paired by the sums with this run's payments), and small.
 * The files pay through 普通預金 only and bring the same back (an income line), so the money accounts the other specs
 * count (現金 for the safe's count of books-b) do not drift run after run.
 */
const amountBase = () => 1_000 + Math.floor(Math.random() * 9_000);

/** A 科目 the demo does not have and whose name tells no kind (left for later, so never made). */
const UNKNOWN = 'e2e合成の勘定';

async function chooseFile(page: Page, testId: string, name: string, buffer: Buffer) {
  await page.getByTestId(testId).setInputFiles({ name, mimeType: 'text/csv', buffer });
}

/** A journal of the import's preview, by its line in the file. */
const line = (page: Page, n: number) => page.locator(`[data-testid="yayoi-import-row"][data-line="${n}"]`);

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('版 2 の弥生: preview, a bridge chosen, the export saved, and 弥生で手で直す', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, EDITOR);
  const book = await bookApi(api);
  await book.clearLeftovers();
  await book.defaultBridge('deferred');
  const y = book.year;
  // 発生 before 日付 (後払い): 2 journals through 未払金. 発生 after 日付 (先に入った収入): 前受金, not in the demo.
  const owed = await book.make({ kind: 'expense', date: `${y}-01-03`, accrualDate: `${y}-01-02`, amountYen: 1_230, account: '現金', category: '消耗品費', memo: `${MARK} 合成の模造紙 ${RUN}` });
  const early = await book.make({ kind: 'income', date: `${y}-01-02`, accrualDate: `${y}-01-03`, amountYen: 2_000, account: '現金', category: '学内寄付金', memo: `${MARK} 合成の前受 ${RUN}` });
  let exported = false;
  try {
    await openYayoi(page);
    // The single-entry book's screen, not the journals' one.
    await expect(page.getByTestId('books-yayoi')).toHaveCount(0);
    await expect(page.getByTestId('yayoi-import-file')).toBeVisible();
    // The count on the switch is the server's (the journals to write and the list to fix).
    const before = await book.plan();
    const summary = (await (await api.get(`/api/books/summary?fiscalYear=${y}`)).json()).sectionCounts.yayoi as number;
    expect(summary).toBe(before.count + before.toFix.length);
    await expect(page.getByTestId('books-section-yayoi')).toContainText(String(summary));

    // The preview: the bill paid later goes in two, each on its own day, through 未払金 (借方 ／ 貸方 as 弥生 has them).
    await expect(page.getByTestId('yayoi-ledger-summary')).toContainText(`${before.count} 本`);
    await openEntries(page);
    const owedRow = page.locator(`[data-testid="yayoi-ledger-tx"][data-number="${owed.number}"]`);
    await expect(owedRow).toContainText('2 本（発生と決済）');
    await expect(owedRow.locator('[data-piece="accrual"]')).toContainText(`${y}-01-02`);
    await expect(owedRow.locator('[data-piece="accrual"]')).toContainText('消耗品費 ／ 未払金');
    await expect(owedRow.locator('[data-piece="payment"]')).toContainText(`${y}-01-03`);
    await expect(owedRow.locator('[data-piece="payment"]')).toContainText('未払金 ／ 現金');
    await expect(page.getByTestId('yayoi-ledger-split')).not.toContainText(' 0 件');

    // The money received before its 発生日 waits for a bridge account: said with its number, and the export waits.
    const missing = page.getByTestId('yayoi-ledger-missing');
    await expect(missing).toContainText(early.number);
    await expect(missing).toContainText('前受金');
    await expect(page.getByTestId('yayoi-ledger-export')).toBeDisabled();
    await expect(page.locator('#yl-blocked')).toContainText('つなぎの科目を選ぶ');
    const earlyRow = page.locator(`[data-testid="yayoi-ledger-tx"][data-number="${early.number}"]`);
    await expect(earlyRow).toContainText('（つなぎの科目が未設定）');

    // Chosen on the same screen (the settings opened by themselves); the preview is read again with it.
    const bridges = page.getByTestId('yayoi-ledger-bridges');
    await expect(bridges).toHaveAttribute('open', '');
    await expect(page.getByTestId('yayoi-ledger-bridge-deferred')).toContainText('見つかりません');
    await page.getByTestId('yayoi-ledger-bridge-deferred').locator('select').selectOption({ label: '預り金' });
    await page.getByTestId('yayoi-ledger-bridges-save').click();
    await expect(bridges.getByRole('status')).toContainText('保存しました');
    await expect(page.getByTestId('yayoi-ledger-bridge-deferred')).toContainText('今使う科目：預り金');
    await expect(missing).toHaveCount(0);
    await expect(earlyRow.locator('[data-piece="accrual"]')).toContainText('預り金 ／ 学内寄付金');
    await expect(earlyRow.locator('[data-piece="payment"]')).toContainText('現金 ／ 預り金');

    // The export: the button says how many; the file is saved under its name, with both halves of each marked.
    const ready = await book.plan();
    expect(ready.missingBridges).toEqual([]);
    const button = page.getByTestId('yayoi-ledger-export');
    await expect(button).toHaveText(`${ready.count} 本を書き出す`);
    await button.click();
    await expect(page.getByTestId('yayoi-ledger-done')).toContainText(`${ready.count} 本を書き出しました`);
    exported = true;
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('yayoi-ledger-download').click()]);
    const file = await savedFile(download);
    expect(file.name).toMatch(FILE_NAME);
    expect(file.rows).toHaveLength(ready.count);
    const marks = (n: string) => file.rows.filter((r) => r.includes(`[KB ${n}`)).map((r) => r.match(/\[KB [^\]]+\]/)![0]);
    expect(marks(owed.number)).toEqual([`[KB ${owed.number}/発生]`, `[KB ${owed.number}/決済]`]);
    expect(marks(early.number)).toEqual([`[KB ${early.number}/決済]`, `[KB ${early.number}/発生]`]);
    expect(file.rows.every((r) => r.startsWith('2000,'))).toBe(true);

    // Nothing of the year is left to write; the file is listed and saved again under the same kind of name.
    await expect(page.getByTestId('yayoi-ledger-export')).toHaveText('書き出す仕訳はありません');
    await expect(page.getByTestId('yayoi-ledger-summary')).toContainText('弥生にまだ無い仕訳はありません');
    const list = page.getByTestId('yayoi-ledger-exports');
    await list.locator('summary').click();
    await expect(list.getByTestId('yayoi-ledger-export-row').first()).toContainText(`${y}年度 · ${ready.count} 本`);
    const [again] = await Promise.all([page.waitForEvent('download'), list.getByTestId('yayoi-ledger-save-again').first().click()]);
    const second = await savedFile(again);
    expect(second.name).toMatch(FILE_NAME);
    expect(second.rows).toEqual(file.rows);

    // Withdrawn after it went to 弥生: both halves are listed to fix in 弥生 by hand, and each is taken off once fixed.
    await book.voidTx(owed.id);
    await page.reload();
    await expect(page.getByTestId('yayoi-ledger')).toBeVisible();
    const fixes = page.getByTestId('yayoi-ledger-fix');
    for (const half of ['accrual', 'payment']) {
      const row = fixes.and(page.locator(`[data-subject-id="${owed.id}:${half}"]`));
      await expect(row).toContainText(owed.number);
      await expect(row).toContainText('取り消し');
      await row.getByTestId('yayoi-ledger-fixed').click();
      await expect(row).toHaveCount(0);
    }
    // Not written again: nothing of it is to write.
    expect((await book.plan()).entries.filter((e) => e.txId === owed.id)).toEqual([]);
  } finally {
    if (!exported) {
      await book.voidTx(owed.id);
      await book.voidTx(early.id);
    }
    await book.defaultBridge('deferred');
    await api.dispose();
  }
});

test('版 2 の弥生から取り込む: the preview, every choice, a refused choice, a 409, the import and its record', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, EDITOR);
  const book = await bookApi(api);
  const y = book.year;
  const B = amountBase();
  const NO = String(100_000 + Math.floor(Math.random() * 900_000));
  const d = (n: number) => `${y}-01-${String(n).padStart(2, '0')}`;
  // Entered here by hand, and in 弥生 as well (line 7): matched, not imported twice.
  const same = await book.make({ kind: 'expense', date: d(17), accrualDate: d(17), amountYen: B + 17, account: '普通預金', category: '消耗品費', memo: `${MARK} 合成の記録済み ${RUN}` });
  const first = yrow({ date: d(11), debit: '消耗品費', credit: '普通預金', yen: B + 11, memo: `${MARK} 合成の画鋲 ${RUN}` });
  const file = yfile([
    first, // 1 a 支出
    yrow({ date: d(12), debit: '旅費交通費', credit: '立替金', yen: B + 12, memo: `${MARK} 合成の交通費A ${RUN}` }), // 2 an advance (発生)
    yrow({ date: d(13), debit: '旅費交通費', credit: '立替金', yen: B + 12, memo: `${MARK} 合成の交通費B ${RUN}` }), // 3 another, the same amount
    yrow({ date: d(14), debit: '立替金', credit: '普通預金', yen: B + 12, memo: `${MARK} 合成の返金1 ${RUN}` }), // 4 paid back (the sums: 2)
    yrow({ date: d(15), debit: '立替金', credit: '普通預金', yen: B + 12, memo: `${MARK} 合成の返金2 ${RUN}` }), // 5 paid back (the sums: 3)
    yrow({ date: d(16), debit: '立替金', credit: '普通預金', yen: B + 16, memo: `${MARK} 合成の返金3 ${RUN}` }), // 6 pays nothing in the file
    yrow({ date: d(17), debit: '消耗品費', credit: '普通預金', yen: B + 17, memo: `${MARK} 合成の記録済み ${RUN}` }), // 7 = `same`
    yrow({ date: d(18), debit: UNKNOWN, credit: '普通預金', yen: B + 18, memo: `${MARK} 合成の勘定 ${RUN}` }), // 8 a 科目 of unknown kind
    '2000,読めない行', // 9
    first, // 10 twice in the file
    // 11 an income: 普通預金 gets back what lines 1, 4, 5, 6 and `same` take out (with a 伝票No: changed in 弥生 below).
    yrow({ no: NO, date: d(18), debit: '普通預金', credit: '雑収入', yen: 5 * B + 68, memo: `${MARK} 合成の戻し ${RUN}` }),
  ]);
  const NAME = `p1y-e2e-${RUN}.csv`;
  const isPreview = (url: URL) => url.pathname === '/api/books/ledger/yayoi/import' && url.searchParams.get('dryRun') === '1';
  let imported = false;
  try {
    await openYayoi(page);
    // The first preview fails (the server, made up here once): said, and read again from the same file.
    let failed = false;
    const failOnce = async (route: import('@playwright/test').Route) => {
      if (failed) return route.continue();
      failed = true;
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal', message: 'サーバー内部でエラーが発生しました。' }) });
    };
    await page.route(isPreview, failOnce);
    await chooseFile(page, 'yayoi-import-file', NAME, file);
    await expect(page.getByTestId('yayoi-import-error')).toContainText('下見を読めませんでした：サーバー内部でエラーが発生しました。');
    await expect(page.getByTestId('yayoi-import-preview')).toHaveCount(0);
    await page.unroute(isPreview, failOnce);
    await page.getByTestId('yayoi-import-retry').click();

    // The preview, read as soon as the file is chosen: the counts, and the import waits for the two that do not fit.
    await expect(page.getByTestId('yayoi-import-summary')).toContainText(`${NAME}（Shift_JIS・弥生の標準）の仕訳 11 件`);
    await expect(page.getByTestId('yayoi-import-count-new')).toHaveText('取り込む 7 件');
    await expect(page.getByTestId('yayoi-import-count-mismatch')).toContainText('扱いを決める 2 件');
    await expect(page.getByTestId('yayoi-import-count-unreadable')).toContainText('読めない 1 件');
    await expect(page.getByTestId('yayoi-import-count-duplicate')).toContainText('取り込み済み・重複 1 件');
    const run = page.getByTestId('yayoi-import-run');
    await expect(run).toBeDisabled();
    await expect(page.locator('#yl-import-why')).toContainText('扱いを決めていない仕訳が 2 件');
    await expect(line(page, 1)).toContainText('帳簿では：支出 1 件');
    await expect(line(page, 1)).toContainText('消耗品費／普通預金');
    await expect(line(page, 2)).toContainText('未払の項目（立替金）');
    await expect(line(page, 4).getByTestId('yayoi-import-paired')).toContainText('2 行目の発生');
    await expect(line(page, 5).getByTestId('yayoi-import-paired')).toContainText('3 行目の発生');
    await expect(line(page, 6)).toHaveAttribute('data-action', 'mismatch');
    await expect(line(page, 8)).toHaveAttribute('data-action', 'mismatch');
    await expect(line(page, 8).getByTestId('yayoi-import-reason')).toContainText('種類が分からない科目');
    await expect(line(page, 9)).toHaveAttribute('data-action', 'unreadable');
    await expect(line(page, 10)).toHaveAttribute('data-action', 'duplicate');

    // 組む again: line 4 pays the advance of line 3 instead (only a total equal to it can be chosen); line 5 then takes 2.
    const ref2 = (await line(page, 2).getAttribute('data-ref'))!;
    const ref3 = (await line(page, 3).getAttribute('data-ref'))!;
    await line(page, 4).getByTestId('yayoi-import-change').click();
    await line(page, 4).getByTestId('yayoi-import-choice-pair').click();
    const pair = line(page, 4).getByTestId('yayoi-import-panel-pair');
    await expect(pair.locator(`[data-ref="${ref2}"]`)).toBeChecked();
    await pair.locator(`[data-ref="${ref2}"]`).uncheck();
    await expect(pair.getByTestId('yayoi-import-decide')).toBeDisabled();
    await expect(pair).toContainText('今は 5 行目の決済の案に入っています');
    await pair.locator(`[data-ref="${ref3}"]`).check();
    await expect(pair.getByTestId('yayoi-import-sum')).toContainText('（一致）');
    await pair.getByTestId('yayoi-import-decide').click();
    await expect(page.getByTestId('yayoi-import-notice')).toContainText('4 行目を「組む」にして、下見をし直しました');
    await expect(line(page, 4).getByTestId('yayoi-import-chosen')).toContainText('1 件の発生と組む');
    await expect(line(page, 4).getByTestId('yayoi-import-paired')).toContainText('3 行目の発生');
    await expect(line(page, 5).getByTestId('yayoi-import-paired')).toContainText('2 行目の発生');

    // 科目を決める on line 6; the first preview with it is refused for that row (422 decisions.<ref>, made up here):
    // said by the row and above, the choice kept; the preview read again goes through.
    const ref6 = (await line(page, 6).getAttribute('data-ref'))!;
    let refused = false;
    const refuseOnce = async (route: import('@playwright/test').Route) => {
      if (refused) return route.continue();
      refused = true;
      await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'validation', message: 'この仕訳の扱いの形が正しくありません。選び直してください。', details: { field: `decisions.${ref6}` } }) });
    };
    await page.route(isPreview, refuseOnce);
    await line(page, 6).getByTestId('yayoi-import-choice-categorize').click();
    const cat = line(page, 6).getByTestId('yayoi-import-panel-categorize');
    await expect(cat.getByTestId('yayoi-import-decide')).toBeDisabled();
    await cat.getByTestId('yayoi-import-category').selectOption({ label: '旅費交通費' });
    await cat.getByTestId('yayoi-import-decide').click();
    await expect(line(page, 6).getByTestId('yayoi-import-row-error')).toContainText('選び直してください');
    await expect(page.getByTestId('yayoi-import-error')).toContainText('6 行目の選んだ扱いを受け付けられませんでした');
    await expect(line(page, 6).getByTestId('yayoi-import-unsent')).toContainText('旅費交通費');
    await expect(run).toHaveCount(0);
    await page.unroute(isPreview, refuseOnce);
    await page.getByTestId('yayoi-import-reread').click();
    await expect(line(page, 6)).toHaveAttribute('data-action', 'new');
    await expect(line(page, 6)).toContainText('支出 1 件（科目を決めた）');
    await expect(page.getByTestId('yayoi-import-error')).toHaveCount(0);

    // 基盤で記録済み on line 7: the transaction entered by hand (its total equal to the journal's).
    await line(page, 7).getByTestId('yayoi-import-change').click();
    await line(page, 7).getByTestId('yayoi-import-choice-matched').click();
    const match = line(page, 7).getByTestId('yayoi-import-panel-matched');
    await match.locator(`[data-tx="${same.number}"]`).check();
    await expect(match.getByTestId('yayoi-import-sum')).toContainText('（一致）');
    await match.getByTestId('yayoi-import-decide').click();
    await expect(line(page, 7)).toHaveAttribute('data-action', 'matched');
    await expect(line(page, 7)).toContainText(`${same.number} と同じお金の動き`);

    // The kind of the new 科目: line 8 then fits (the 科目 would be made); left for later, it is not.
    await page.getByTestId('yayoi-import-kinds').locator(`[data-name="${UNKNOWN}"]`).selectOption({ label: '支出' });
    await expect(line(page, 8)).toHaveAttribute('data-action', 'new');
    await expect(line(page, 8)).toContainText('支出 1 件');
    await expect(page.getByTestId('yayoi-import-new-accounts')).toContainText(`${UNKNOWN} · 支出`);
    await line(page, 8).getByTestId('yayoi-import-change').click();
    await line(page, 8).getByTestId('yayoi-import-choice-later').click();
    await expect(line(page, 8)).toHaveAttribute('data-action', 'later');
    await expect(page.getByTestId('yayoi-import-new-accounts')).toHaveCount(0);

    await expect(page.getByTestId('yayoi-import-count-mismatch')).toHaveCount(0);
    await expect(page.getByTestId('yayoi-import-count-new')).toHaveText('取り込む 7 件');
    await expect(page.getByTestId('yayoi-import-writes')).toContainText('取引 5 件（うち未払・未収の項目を減らすもの 2 件）・未払・未収の項目 2 件');
    await expect(run).toHaveText('仕訳 7 件を取り込む');

    // The book changes after the preview (the matched transaction is edited): refused (409), read again, choices kept.
    const now = (await (await api.get(`/api/books/ledger/tx/${same.id}`)).json()).tx as Record<string, unknown> & { version: number; memo: string };
    const edit = await api.put(`/api/books/ledger/tx/${same.id}`, {
      data: { expectedVersion: now.version, reason: '試験で摘要を直す', tx: { kind: now.kind, date: now.date, accrualDate: now.accrualDate, amountYen: now.amountYen, accountId: now.accountId, categoryId: now.categoryId, counterparty: now.counterparty, memo: `${now.memo} 直した`, department: now.department } },
    });
    expect(edit.ok(), await edit.text()).toBe(true);
    await run.click();
    await expect(page.getByTestId('yayoi-import-error')).toContainText('下見のあとで帳簿が変わったため');
    await expect(run).toBeEnabled();
    await expect(line(page, 7)).toHaveAttribute('data-action', 'matched');
    await expect(line(page, 4).getByTestId('yayoi-import-chosen')).toContainText('1 件の発生と組む');
    await run.click();
    const done = page.getByTestId('yayoi-import-done');
    await expect(done).toContainText(`${NAME} から、仕訳 7 件を取り込みました（取引 5 件・未払・未収の項目 2 件・基盤で記録済み 1 件・あとで 1 件）`);
    imported = true;
    await expect(page.getByTestId('yayoi-import-preview')).toHaveCount(0);
    const records = page.getByTestId('yayoi-import-records');
    await records.locator('summary').click();
    await expect(records.getByTestId('yayoi-import-record').first()).toContainText(`${NAME} · 仕訳 7 件（取引 5 件・項目 2 件・基盤で記録済み 1 件・あとで 1 件）`);
    // The matched transaction's halves are in 弥生 now: not written to 弥生 again.
    expect((await book.plan()).entries.filter((e) => e.txId === same.id)).toEqual([]);

    // The same file again: nothing new (line 8, left for later, asks for its kind again).
    await chooseFile(page, 'yayoi-import-file', NAME, file);
    await expect(page.getByTestId('yayoi-import-count-new')).toHaveText('取り込む 0 件');
    await expect(page.getByTestId('yayoi-import-count-duplicate')).toContainText('取り込み済み・重複 9 件');
    await expect(page.getByTestId('yayoi-import-count-mismatch')).toContainText('扱いを決める 1 件');
    await page.getByTestId('yayoi-import-cancel').click();
    await expect(page.getByTestId('yayoi-import-preview')).toHaveCount(0);

    // The income of line 11 changed in 弥生 since (the same 伝票No and day, another amount): shown with what it became
    // here, not changed here, and nothing to choose for it.
    const changedName = `p1y-e2e-changed-${RUN}.csv`;
    await chooseFile(page, 'yayoi-import-file', changedName, yfile([yrow({ no: NO, date: d(18), debit: '普通預金', credit: '雑収入', yen: 5 * B + 69, memo: `${MARK} 合成の戻し ${RUN}` })]));
    await expect(page.getByTestId('yayoi-import-count-changed')).toContainText('弥生で変わった 1 件');
    const changed = page.getByTestId('yayoi-import-changed');
    await expect(changed).toHaveAttribute('open', '');
    await expect(line(page, 1)).toHaveAttribute('data-action', 'changed');
    await expect(line(page, 1).getByTestId('yayoi-import-becomes')).toContainText(/基盤では：T-\d{4}-\d{6}/);
    await expect(line(page, 1).getByTestId('yayoi-import-reason')).toContainText('自動では直しません');
    await expect(line(page, 1).locator('button')).toHaveCount(0);
    await expect(run).toHaveText('取り込む仕訳はありません');
    await expect(run).toBeDisabled();
    await page.getByTestId('yayoi-import-cancel').click();
  } finally {
    if (!imported) await book.voidTx(same.id);
    await api.dispose();
  }
});

test('a file written to 弥生, read back, imports nothing: only 弥生’s keys of what was sent from here are kept', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, EDITOR);
  const book = await bookApi(api);
  await book.clearLeftovers();
  const y = book.year;
  const made = await book.make({ kind: 'income', date: `${y}-01-19`, accrualDate: `${y}-01-19`, amountYen: amountBase() + 19, account: '普通預金', category: '学内寄付金', memo: `${MARK} 合成の往復 ${RUN}` });
  let exported = false;
  try {
    const plan = await book.plan();
    expect(plan.entries.some((e) => e.txId === made.id)).toBe(true);
    const res = await api.post('/api/books/ledger/yayoi/export', { data: { fiscalYear: y, to: null, planHash: plan.planHash } });
    expect(res.ok(), await res.text()).toBe(true);
    exported = true;
    const { exportId, count } = (await res.json()) as { exportId: string; count: number };
    const bytes = await (await api.get(`/api/books/ledger/yayoi/exports/${exportId}`)).body();
    const NAME = `p1y-e2e-back-${RUN}.csv`;

    await openYayoi(page);
    await chooseFile(page, 'yayoi-import-file', NAME, bytes);
    await expect(page.getByTestId('yayoi-import-summary')).toContainText(`の仕訳 ${count} 件`);
    await expect(page.getByTestId('yayoi-import-count-new')).toHaveText('取り込む 0 件');
    await expect(page.getByTestId('yayoi-import-count-ours')).toContainText(`基盤から書き出したもの ${count} 件`);
    await expect(page.getByTestId('yayoi-import-count-mismatch')).toHaveCount(0);
    const run = page.getByTestId('yayoi-import-run');
    await expect(run).toHaveText(`弥生の番号だけ控える（${count} 件）`);
    await run.click();
    await expect(page.getByTestId('yayoi-import-done')).toContainText(`${NAME} の、基盤から書き出したもの ${count} 件の弥生での番号を控えました（帳簿に入れた仕訳はありません）`);

    // Read again: nothing to import, nothing to keep.
    await chooseFile(page, 'yayoi-import-file', NAME, bytes);
    await expect(page.getByTestId('yayoi-import-count-new')).toHaveText('取り込む 0 件');
    await expect(page.getByTestId('yayoi-import-count-ours')).toContainText(`基盤から書き出したもの ${count} 件`);
    await expect(run).toHaveText('取り込む仕訳はありません');
    await expect(run).toBeDisabled();
  } finally {
    if (!exported) await book.voidTx(made.id);
    await api.dispose();
  }
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });

  /** Nothing wider than the screen (the page and the section), and every visible control at least 44px high. */
  async function fits(page: Page, where: string) {
    const size = await page.evaluate(() => {
      const section = document.querySelector('[data-testid="yayoi-ledger"]')!;
      const inner = [...section.querySelectorAll<HTMLElement>('*')].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible');
      return { content: document.documentElement.scrollWidth, viewport: innerWidth, inner: inner.map((el) => el.className || el.tagName) };
    });
    expect(size.content, `${where}: no sideways scroll`).toBeLessThanOrEqual(size.viewport);
    expect(size.inner, `${where}: nothing scrolls sideways inside`).toEqual([]);
    // A checkbox is tapped through its whole row (the label around it), so the row is measured instead.
    const small = await page.getByTestId('yayoi-ledger').evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>('button, a, select, input:not([type="checkbox"]):not([type="radio"]), summary, label:has(input[type="checkbox"]), label:has(input[type="radio"])')]
        .filter((el) => el.offsetParent !== null && !el.classList.contains('sr-only'))
        .map((el) => ({ what: el.dataset.testid ?? el.textContent?.trim().slice(0, 20) ?? el.tagName, h: el.getBoundingClientRect().height }))
        .filter((r) => r.h < 44),
    );
    expect(small, `${where}: controls under 44px`).toEqual([]);
  }

  test('the preview, the bridges, the export and its file, and 弥生で手で直す fit and are done by tapping', async ({ page, playwright, baseURL }) => {
    const api = await as(playwright, baseURL!, EDITOR);
    const book = await bookApi(api);
    await book.clearLeftovers();
    const y = book.year;
    // A long 摘要 without a break (a pasted reference) wraps instead of widening the page.
    const made = await book.make({ kind: 'expense', date: `${y}-01-05`, accrualDate: `${y}-01-04`, amountYen: 880, account: '現金', category: '消耗品費', memo: `${MARK} 合成の画用紙 ${RUN} ${'X'.repeat(120)}` });
    try {
      await openYayoi(page);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a touch screen').toBe(true);
      await openEntries(page);
      await expect(page.locator(`[data-testid="yayoi-ledger-tx"][data-number="${made.number}"]`)).toContainText('2 本（発生と決済）');
      await fits(page, 'the preview');
      const bridges = page.getByTestId('yayoi-ledger-bridges');
      if (!(await bridges.evaluate((d) => (d as HTMLDetailsElement).open))) await bridges.locator('summary').tap();
      await expect(page.getByTestId('yayoi-ledger-bridge-payable')).toContainText('今使う科目：未払金');
      await fits(page, 'the bridge accounts');

      const count = (await book.plan()).count;
      await page.getByTestId('yayoi-ledger-export').tap();
      await expect(page.getByTestId('yayoi-ledger-done')).toContainText(`${count} 本を書き出しました`);
      await fits(page, 'written');
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('yayoi-ledger-download').tap()]);
      expect(download.suggestedFilename()).toMatch(FILE_NAME);
      await page.getByTestId('yayoi-ledger-exports').locator('summary').tap();
      await fits(page, 'the files written');

      await book.voidTx(made.id);
      await page.reload();
      const row = page.getByTestId('yayoi-ledger-fix').and(page.locator(`[data-subject-id="${made.id}:accrual"]`));
      await expect(row).toBeVisible();
      await fits(page, 'to fix by hand');
      await row.getByTestId('yayoi-ledger-fixed').tap();
      await expect(row).toHaveCount(0);
      const other = page.getByTestId('yayoi-ledger-fix').and(page.locator(`[data-subject-id="${made.id}:payment"]`));
      await other.getByTestId('yayoi-ledger-fixed').tap();
      await expect(other).toHaveCount(0);
    } finally {
      await book.voidTx(made.id);
      await api.dispose();
    }
  });

  test('the import, its choices, the import done and the opening balances fit and are done by tapping', async ({ page, playwright, baseURL }) => {
    const api = await as(playwright, baseURL!, EDITOR);
    const book = await bookApi(api);
    const y = book.year;
    const B = amountBase();
    const NAME = `p1y-e2e-phone-${RUN}.csv`;
    const file = yfile([
      // A long 摘要 without a break wraps instead of widening the page.
      yrow({ date: `${y}-01-21`, debit: '消耗品費', credit: '普通預金', yen: B + 21, memo: `${MARK} 合成の付箋 ${RUN} ${'X'.repeat(80)}` }), // 1
      yrow({ date: `${y}-01-22`, debit: '立替金', credit: '普通預金', yen: B + 22, memo: `${MARK} 合成の返金 ${RUN}` }), // 2 pays nothing
      yrow({ date: `${y}-01-23`, debit: '旅費交通費', credit: '立替金', yen: B + 23, memo: `${MARK} 合成の交通費 ${RUN}` }), // 3
      yrow({ date: `${y}-01-24`, debit: '立替金', credit: '普通預金', yen: B + 23, memo: `${MARK} 合成の返金 ${RUN}` }), // 4 pays 3
      yrow({ date: `${y}-01-25`, debit: '普通預金', credit: '雑収入', yen: 2 * B + 44, memo: `${MARK} 合成の戻し ${RUN}` }), // 5 brings back 1 and 4
    ]);
    try {
      await openYayoi(page);
      await chooseFile(page, 'yayoi-import-file', NAME, file);
      await expect(page.getByTestId('yayoi-import-count-new')).toHaveText('取り込む 4 件');
      await expect(line(page, 2)).toHaveAttribute('data-action', 'mismatch');
      await fits(page, 'the import preview');

      // Each choice's panel: nothing to pair with (the advance of line 3 comes after it), a 科目, the sums' pairing.
      await line(page, 2).getByTestId('yayoi-import-choice-pair').tap();
      await expect(line(page, 2).getByTestId('yayoi-import-panel-pair')).toContainText('組める発生がありません');
      await fits(page, 'nothing to pair with');
      await line(page, 2).getByTestId('yayoi-import-choice-categorize').tap();
      await expect(line(page, 2).getByTestId('yayoi-import-category')).toBeVisible();
      await fits(page, 'a 科目 to choose');
      await line(page, 2).getByTestId('yayoi-import-choice-matched').tap();
      await expect(line(page, 2).getByTestId('yayoi-import-panel-matched')).toBeVisible();
      await fits(page, 'the book’s transactions');
      await line(page, 4).getByTestId('yayoi-import-change').tap();
      await line(page, 4).getByTestId('yayoi-import-choice-pair').tap();
      const pair = line(page, 4).getByTestId('yayoi-import-panel-pair');
      await expect(pair.getByTestId('yayoi-import-pick')).toBeChecked();
      await expect(pair.getByTestId('yayoi-import-sum')).toContainText('（一致）');
      await fits(page, 'the items to pair with');
      await pair.getByRole('button', { name: '閉じる' }).tap();

      // あとで is one tap; the import then goes.
      await line(page, 2).getByTestId('yayoi-import-choice-later').tap();
      await expect(line(page, 2)).toHaveAttribute('data-action', 'later');
      const run = page.getByTestId('yayoi-import-run');
      await expect(run).toHaveText('仕訳 4 件を取り込む');
      await run.tap();
      await expect(page.getByTestId('yayoi-import-done')).toContainText('仕訳 4 件を取り込みました');
      await fits(page, 'imported');
      await page.getByTestId('yayoi-import-records').locator('summary').tap();
      await expect(page.getByTestId('yayoi-import-record').first()).toContainText(NAME);
      await fits(page, 'the imports made');

      // 弥生's opening balances: compared with the demo's (普通預金 800,000円・現金 20,000円 at its start), not imported.
      await chooseFile(page, 'yayoi-openings-file', `p1y-e2e-openings-${RUN}.csv`, shiftJis(`${y}/01/01,普通預金,借方,,,800000\r\n${y}/01/01,現金,借方,,,21000\r\n${y}/01/01,立替金,貸方,,,1500\r\n`));
      await expect(page.getByTestId('yayoi-openings-summary')).toContainText('残高が違う口座が 1 件あります');
      await expect(page.locator('[data-testid="yayoi-openings-row"][data-account="現金"]')).toContainText('差 +1,000円（違います）');
      await expect(page.locator('[data-testid="yayoi-openings-row"][data-account="普通預金"]')).toContainText('差 なし');
      await page.getByTestId('yayoi-openings-others').locator('summary').tap();
      await expect(page.getByTestId('yayoi-openings-others')).toContainText('立替金 · 弥生 1,500円（貸方の残高）');
      await fits(page, 'the opening balances');
    } finally {
      await api.dispose();
    }
  });
});
