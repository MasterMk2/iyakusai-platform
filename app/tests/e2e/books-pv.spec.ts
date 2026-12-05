import type { Page, Route } from '@playwright/test';
import type { AccountView } from '../../src/shared/books.js';
import type { BooksFeaturesResponse } from '../../src/shared/books-features.js';
import type { ConversionDecision, ConversionPreview, OldJournal, PlanItem, StoredDecisions } from '../../src/shared/books-conversion.js';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 切り替えの下見の画面 (P1-PV, 2026-12-04): choosing the items a settlement pays (only a total equal to it can be
// chosen), a 科目 for an opening item, confirming a proposed pairing, what the save sends (every decision, the saved
// ones too), the answer to someone else saving first (409), and the screen at 375px on a touch device. The preview is a
// synthetic answer (page.route) built on the demo's own accounts; one test opens the demo's real preview. Every name,
// number and amount is made up.

const BASE = 'http://127.0.0.1:5179';
const SWITCH = 'ledger-switch';

/** Turns the part on or off as 会計の確定 (the books stay between runs, so the version is read, not assumed). */
async function setSwitch(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<import('@playwright/test').APIRequestContext> } }, enabled: boolean): Promise<AccountView[]> {
  const ctx = await playwright.request.newContext({ baseURL: BASE });
  expect((await ctx.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  const now = (await (await ctx.get('/api/books/features')).json()) as BooksFeaturesResponse;
  if (now.features.find((f) => f.key === SWITCH)?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: now.version, key: SWITCH, enabled } })).ok()).toBe(true);
  }
  const accounts = ((await (await ctx.get('/api/books/settings')).json()) as { accounts: AccountView[] }).accounts;
  await ctx.dispose();
  return accounts;
}

test.afterAll(async ({ playwright }) => {
  await setSwitch(playwright, false);
});

interface Ids {
  bank: string;
  cash: string;
  adv: string;
  pay: string;
  supp: string;
  meet: string;
}

function idsOf(accounts: AccountView[]): Ids {
  const find = (name: string) => {
    const a = accounts.find((x) => x.name === name);
    expect(a, `the demo has ${name}`).toBeTruthy();
    return a!.id;
  };
  return { bank: find('普通預金'), cash: find('現金'), adv: find('立替金'), pay: find('未払金'), supp: find('消耗品費'), meet: find('会議費') };
}

// ---- the synthetic preview

function journal(ref: string, date: string, debit: [string, number], credit: [string, number], counterparty = '', memo = ''): OldJournal {
  return {
    ref,
    date,
    counterparty,
    memo,
    department: '',
    lines: [
      { side: 'debit', accountId: debit[0], amountYen: debit[1], partner: '', department: '' },
      { side: 'credit', accountId: credit[0], amountYen: credit[1], partner: '', department: '' },
    ],
  };
}

function accrual(ref: string, date: string, ids: Ids, amountYen: number, categoryId: string, who: string, memo: string): PlanItem {
  return { ref, kind: 'payable', listAccountId: ids.adv, accrualDate: date, amountYen, categoryId, counterparty: who, memo, department: '', journalRef: ref };
}

/** First: three mismatches to decide or fix, two proposals, one saved decision. After the save: what the plan becomes. */
function previewOf(ids: Ids, stage: 'first' | 'saved', decisions: StoredDecisions): ConversionPreview {
  const items: PlanItem[] = [
    { ref: `opening:${ids.pay}`, kind: 'payable', listAccountId: ids.pay, accrualDate: '2025-12-31', amountYen: 4_000, categoryId: stage === 'saved' ? ids.supp : null, counterparty: '', memo: '期首残高', department: '', journalRef: null },
    accrual('J-000801', '2026-04-01', ids, 3_000, ids.supp, '合成の委員イ', '合成の文具'),
    accrual('J-000802', '2026-04-02', ids, 2_000, ids.supp, '合成の委員ロ', '合成の電池'),
    accrual('J-000803', '2026-04-03', ids, 4_000, ids.supp, '合成の委員ハ', '合成の模造紙'),
    accrual('J-000804', '2026-04-04', ids, 1_500, ids.meet, '合成の委員ニ', '合成の茶菓'),
  ];
  const journals: Record<string, OldJournal> = {
    'J-000801': journal('J-000801', '2026-04-01', [ids.supp, 3_000], [ids.adv, 3_000], '合成の委員イ', '合成の文具'),
    'J-000802': journal('J-000802', '2026-04-02', [ids.supp, 2_000], [ids.adv, 2_000], '合成の委員ロ', '合成の電池'),
    'J-000803': journal('J-000803', '2026-04-03', [ids.supp, 4_000], [ids.adv, 4_000], '合成の委員ハ', '合成の模造紙'),
    'J-000804': journal('J-000804', '2026-04-04', [ids.meet, 1_500], [ids.adv, 1_500], '合成の委員ニ', '合成の茶菓'),
    'J-000900': journal('J-000900', '2026-05-15', [ids.adv, 3_000], [ids.bank, 3_000], '', '合成の立替の返金'),
    'J-000901': journal('J-000901', '2026-05-20', [ids.adv, 5_000], [ids.bank, 5_000], '', '合成の立替の返金（まとめて）'),
    'J-000905': journal('J-000905', '2026-06-01', [ids.supp, 1_000], [ids.cash, 900], '合成の店', '合成の合わない仕訳'),
    'J-000910': journal('J-000910', '2026-05-25', [ids.adv, 1_500], [ids.bank, 1_500], '', '合成の立替の返金'),
    'J-000920': journal('J-000920', '2026-06-10', [ids.adv, 777], [ids.bank, 777], '', '合成の端数'),
  };
  const first = stage === 'first';
  return {
    version: '1',
    switchedAt: null,
    planHash: first ? '0123456789abcdef' : 'fedcba9876543210',
    summary: {
      journals: 9,
      txs: { income: 0, expense: first ? 3 : 4, move: 0, reclass: 0 },
      items: { total: 5, settled: first ? 2 : 3, open: first ? 3 : 2 },
      pairs: first ? { sum: 2, decision: 0 } : { sum: 0, decision: 2 },
      mismatches: first ? { unpaired_settlement: 1, opening_category: 1, unbalanced: 1 } : { unpaired_settlement: 1, unbalanced: 1 },
    },
    notes: ['合成の注意：期首残高は 2026年度のものを使います。'],
    blockers: [
      { key: 'mismatches', message: `合わない仕訳が ${first ? 3 : 2} 件あります。下見で扱いを決めてください。` },
      { key: 'daily_balance', message: '口座の日ごとの残高が、古い帳簿と 1 日ずれています。' },
    ],
    plan: {
      txs: [],
      items,
      openings: [{ accountId: ids.bank, onDate: '2026-01-01', amountYen: 100_000 }],
      pairs: first
        ? [
            { settlementRef: 'J-000900', itemRefs: ['J-000801'], pairedBy: 'sum' },
            { settlementRef: 'J-000910', itemRefs: ['J-000804'], pairedBy: 'sum' },
          ]
        : [
            { settlementRef: 'J-000901', itemRefs: ['J-000801', 'J-000802'], pairedBy: 'decision' },
            { settlementRef: 'J-000910', itemRefs: ['J-000804'], pairedBy: 'decision' },
          ],
      mismatches: first
        ? [
            { ref: 'J-000901', reason: 'unpaired_settlement', note: '決済の金額に合う、前の日付の発生（の合計）が見つかりません。組む発生か、科目を選んでください。', candidates: ['J-000802', 'J-000803', 'J-000804'] },
            { ref: 'J-000905', reason: 'unbalanced', note: '借方と貸方の合計が合いません。' },
            { ref: `opening:${ids.pay}`, reason: 'opening_category', note: '期首の残高を一覧の項目にするための科目を選んでください。' },
          ]
        : [
            { ref: 'J-000900', reason: 'unpaired_settlement', note: '決済の金額に合う、前の日付の発生（の合計）が見つかりません。組む発生か、科目を選んでください。', candidates: ['J-000803'] },
            { ref: 'J-000905', reason: 'unbalanced', note: '借方と貸方の合計が合いません。' },
          ],
    },
    journals,
    dailyDiffs: [{ accountId: ids.bank, date: '2026-05-20', oldYen: 95_000, newYen: 100_000 }],
    dailyDiffCount: 1,
    categoryDiffs: [{ fiscalYear: 2026, rows: [{ categoryId: ids.supp, oldYen: -9_000, newYen: -3_000, refs: ['J-000802', 'J-000803'] }] }],
    claimJournals: [],
    depositLinks: { booked: 0, marked: 0 },
    ledgerRows: 0,
    invalidRows: [],
    decisions,
  };
}

const SAVED_BEFORE: StoredDecisions = { version: 3, decisions: [], updatedAt: '2026-12-04T09:00:00.000Z', updatedBy: 'u-editor-c' };

/** The preview and the save answered here; returns what the screen sent. */
async function fakeApi(page: Page, ids: Ids, opts: { conflictOnSecondSave?: boolean } = {}) {
  const categorized: ConversionDecision = { kind: 'categorize', settlementRef: 'J-000920', categoryId: ids.meet };
  let stored: StoredDecisions = { ...SAVED_BEFORE, decisions: [categorized] };
  let stage: 'first' | 'saved' = 'first';
  const sent: unknown[] = [];
  let reads = 0;
  await page.route('**/api/books/conversion', async (route: Route) => {
    reads += 1;
    await route.fulfill({ json: previewOf(ids, stage, stored) });
  });
  await page.route('**/api/books/conversion/decisions', async (route: Route) => {
    const body = route.request().postDataJSON() as { expectedVersion: number; decisions: ConversionDecision[] };
    sent.push(body);
    if (opts.conflictOnSecondSave && sent.length > 1) {
      await route.fulfill({ status: 409, json: { error: 'conflict', message: 'ほかの人が先に変更しました。最新の内容を読み込み直してから、もう一度操作してください。' } });
      return;
    }
    stored = { version: body.expectedVersion + 1, decisions: body.decisions, updatedAt: '2026-12-04T10:00:00.000Z', updatedBy: 'u-editor-c' };
    stage = 'saved';
    await route.fulfill({ json: stored });
  });
  return { sent, reads: () => reads };
}

async function openPreview(page: Page) {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-conversion').click();
  await expect(page.getByTestId('books-conversion').getByRole('heading', { level: 2 })).toHaveText('単式への切り替えの下見');
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('deciding the mismatches: a pairing only when the total fits, an opening item’s 科目, a proposal confirmed, then one save of every decision', async ({ page, playwright }) => {
  const ids = idsOf(await setSwitch(playwright, true));
  const api = await fakeApi(page, ids, { conflictOnSecondSave: true });
  await openPreview(page);
  const view = page.getByTestId('books-conversion');

  // What stops the switch, the plan's mark, and that the switch is not done here.
  await expect(view.getByTestId('conv-blockers').locator('li')).toHaveText(['合わない仕訳が 3 件あります。下見で扱いを決めてください。', '口座の日ごとの残高が、古い帳簿と 1 日ずれています。']);
  await expect(view.getByTestId('conv-plan-hash')).toHaveText('0123456789abcdef');
  await expect(view).toContainText('切り替えは委員長の承認のもとサーバーで行います（この画面では切り替えません）');
  // A mismatch the screen cannot fix says where to fix it, with its old journal's lines.
  const unbalanced = view.getByTestId('conv-mismatch-J-000905');
  await expect(unbalanced).toContainText('帳簿でこの仕訳を直してください');
  await expect(unbalanced.locator('tbody tr')).toHaveCount(2);
  await expect(unbalanced.getByRole('button')).toHaveCount(0);
  await expect(unbalanced.locator('.conv-card-head')).not.toContainText('決済');
  // The saved decision is listed with its journal.
  // Its 発生日 left empty is the settlement's own day.
  await expect(view.getByTestId('conv-decided-J-000920')).toContainText('組まずに「会議費」の取引にする（発生日 2026-06-10）');

  // 1. The settlement nothing pairs with: the total has to be its amount.
  const settlement = view.getByTestId('conv-mismatch-J-000901');
  await settlement.getByTestId('conv-open').click();
  const chooser = settlement.getByTestId('conv-chooser-J-000901');
  // The server's candidates and the item a proposal holds (dated on or before it), in date order.
  await expect(chooser.locator('.conv-pick input')).toHaveCount(4);
  await expect(chooser.locator('.conv-pick', { hasText: '合成の文具' })).toContainText('今は J-000900 の案に入っています');
  await chooser.getByTestId('conv-pick-J-000802').check();
  await expect(chooser.getByTestId('conv-sum')).toContainText('選んだ合計 2,000円');
  await expect(chooser.getByTestId('conv-sum')).toContainText('差 3,000円');
  await expect(chooser.getByTestId('conv-decide')).toBeDisabled();
  await expect(chooser).toContainText('合計が決済の金額より 3,000円 少ないです');
  await chooser.getByTestId('conv-pick-J-000803').check();
  await expect(chooser).toContainText('合計が決済の金額より 1,000円 多いです');
  await expect(chooser.getByTestId('conv-decide')).toBeDisabled();
  await chooser.getByTestId('conv-pick-J-000803').uncheck();
  await chooser.getByTestId('conv-pick-J-000801').check();
  await expect(chooser.getByTestId('conv-sum')).toContainText('差 0円（一致）');
  await chooser.getByTestId('conv-decide').click();
  await expect(settlement.getByTestId('conv-pending')).toContainText('J-000801・J-000802 と組む（合計 5,000円）');
  await expect(settlement.locator('.pay-badge')).toHaveText('決めた（未保存）');

  // 2. The opening 未払金 becomes an item of a 科目 a person chooses (支出 first for a payable).
  const opening = view.getByTestId(`conv-mismatch-opening:${ids.pay}`);
  await opening.getByTestId('conv-open').click();
  await expect(opening.getByTestId('conv-decide')).toBeDisabled();
  await expect(opening.locator('optgroup').first()).toHaveAttribute('label', '支出の科目');
  await opening.getByTestId('conv-category').selectOption(ids.supp);
  await opening.getByTestId('conv-decide').click();
  await expect(opening.getByTestId('conv-pending')).toContainText('「消耗品費」の項目にする（発生日 2025-12-31）');

  // 3. A proposal: open it, read it, これでよい.
  const proposal = view.getByTestId('conv-pair-J-000910');
  await expect(proposal.locator('.pay-badge')).toHaveText('案（まだ確かめていません）');
  await proposal.locator('summary').click();
  await expect(proposal).toContainText('合成の茶菓');
  await proposal.getByTestId('conv-pair-ok').click();
  await expect(proposal.locator('.pay-badge')).toHaveText('これでよい（未保存）');

  // One save: every decision (the one saved before too), with the version read.
  const bar = page.getByTestId('conv-save');
  await expect(bar.getByTestId('conv-change-count')).toHaveText('3 件');
  await expect(view.getByTestId('conv-state')).toContainText('保存すると変わります');
  await bar.getByTestId('conv-save-button').click();
  await expect(bar.getByRole('status')).toContainText('決めた内容を保存しました（全 4 件）');
  expect(api.sent).toEqual([
    {
      expectedVersion: 3,
      decisions: [
        { kind: 'openingItem', accountId: ids.pay, categoryId: ids.supp },
        { kind: 'pair', settlementRef: 'J-000901', itemRefs: ['J-000801', 'J-000802'] },
        { kind: 'pair', settlementRef: 'J-000910', itemRefs: ['J-000804'] },
        { kind: 'categorize', settlementRef: 'J-000920', categoryId: ids.meet },
      ],
    },
  ]);
  // The preview is read again: the decided ones left the mismatches, the taken proposal's settlement is now one.
  await expect(view.getByTestId('conv-plan-hash')).toHaveText('fedcba9876543210');
  await expect(view.getByTestId('conv-mismatch-J-000901')).toHaveCount(0);
  await expect(view.getByTestId('conv-mismatch-J-000900')).toBeVisible();
  await expect(view.getByTestId('conv-pair-J-000901').locator('.pay-badge')).toHaveText('決めた組');
  await expect(view.getByTestId(`conv-decided-opening:${ids.pay}`)).toContainText('保存済み');
  expect(api.reads()).toBe(2);

  // Someone else saved first: 409, said where the save is, and read again on request (what was not saved goes).
  const decided = view.getByTestId('conv-pair-J-000910');
  // Still open from before the save (the same pairing keeps its row).
  await expect(decided.locator('details')).toHaveAttribute('open', '');
  await decided.getByRole('button', { name: '決定を外す（案に戻す）' }).click();
  await expect(bar.getByTestId('conv-change-count')).toHaveText('1 件');
  await bar.getByTestId('conv-save-button').click();
  await expect(bar.getByTestId('conv-save-error')).toContainText('ほかの人が先に変更しました');
  await expect(bar.getByTestId('conv-change-count')).toHaveText('1 件'); // the choice is kept until read again
  await bar.getByTestId('conv-read-again').click();
  await expect(bar).toHaveCount(0);
  await expect(view.getByTestId('conv-pair-J-000910').locator('.pay-badge')).toHaveText('決めた組');
  expect(api.reads()).toBe(3);
  expect(api.sent).toHaveLength(2);

  // The differences, folded.
  const diffs = view.getByTestId('conv-diffs');
  await diffs.locator('summary').click();
  await expect(diffs).toContainText('2026-05-20：古い帳簿 95,000円・単式 100,000円（差 ＋5,000円）');
  await expect(diffs).toContainText('消耗品費：古い帳簿 9,000円・単式 3,000円（差 −6,000円）');
  await expect(diffs).toContainText('元の仕訳：J-000802・J-000803');
  await page.screenshot({ path: '.tmp/books-pv/desktop-after-save.png', fullPage: true });
});

test('the demo’s own preview opens for 会計の確定 only while the part is on', async ({ page, playwright }) => {
  await setSwitch(playwright, false);
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-settings')).toBeVisible();
  await expect(page.getByTestId('books-section-conversion')).toHaveCount(0);

  await setSwitch(playwright, true);
  await loginAs(page, 'u-viewer-b');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-settings')).toBeVisible();
  await expect(page.getByTestId('books-section-conversion')).toHaveCount(0);

  await openPreview(page);
  const view = page.getByTestId('books-conversion');
  await expect(view.getByTestId('conv-blockers')).toBeVisible();
  await expect(view.getByTestId('conv-plan-hash')).toHaveText(/^[0-9a-f]{16}$/);
  await expect(view.locator('.status.error')).toHaveCount(0);
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  test('everything fits the width and every control is 44px high, through a choice and the save', async ({ page, playwright }) => {
    const ids = idsOf(await setSwitch(playwright, true));
    const api = await fakeApi(page, ids);
    await openPreview(page);
    const view = page.getByTestId('books-conversion');
    // Everything open that can be: a chooser, a proposal and the differences.
    const settlement = view.getByTestId('conv-mismatch-J-000901');
    await settlement.getByTestId('conv-open').tap();
    await view.getByTestId('conv-pair-J-000900').locator('summary').tap();
    await view.getByTestId('conv-diffs').locator('summary').tap();
    await settlement.getByTestId('conv-pick-J-000801').tap();
    await settlement.getByTestId('conv-pick-J-000802').tap();
    await expect(settlement.getByTestId('conv-sum')).toContainText('（一致）');

    const measure = () =>
      page.evaluate(() => {
        const root = document.querySelector('[data-testid="books-conversion"]')!;
        const wide = [...root.querySelectorAll<HTMLElement>('*')]
          .filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().right > window.innerWidth + 0.5)
          .map((el) => `${el.tagName.toLowerCase()}.${el.className}`);
        const scrolling = [...root.querySelectorAll<HTMLElement>('.books-report, .conv-body, table')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className);
        const small = [...root.querySelectorAll<HTMLElement>('button, select, input[type="date"], .conv-pick, .books-form-choice, summary')]
          .filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().height < 44)
          .map((el) => `${el.tagName.toLowerCase()}「${(el.textContent ?? '').trim().slice(0, 20)}」${Math.round(el.getBoundingClientRect().height)}px`);
        return { pageWidth: document.documentElement.scrollWidth, width: window.innerWidth, wide, scrolling, small };
      });
    let m = await measure();
    expect(m.pageWidth).toBeLessThanOrEqual(m.width);
    expect(m.wide).toEqual([]);
    expect(m.scrolling).toEqual([]);
    expect(m.small).toEqual([]);
    await page.screenshot({ path: '.tmp/books-pv/phone-choosing.png', fullPage: true });

    await settlement.getByTestId('conv-decide').tap();
    const bar = page.getByTestId('conv-save');
    await expect(bar.getByTestId('conv-change-count')).toHaveText('1 件');
    m = await measure();
    expect(m.pageWidth).toBeLessThanOrEqual(m.width);
    expect(m.small).toEqual([]);
    // The save bar stays at the bottom of the screen while the page scrolls.
    await page.evaluate(() => window.scrollTo(0, 0));
    const box = await bar.boundingBox();
    expect(box && box.y + box.height).toBeLessThanOrEqual(812 + 1);
    await page.screenshot({ path: '.tmp/books-pv/phone-save-bar.png' });
    await bar.getByTestId('conv-save-button').tap();
    await expect(bar.getByRole('status')).toContainText('保存しました');
    expect(api.sent).toHaveLength(1);
  });
});
