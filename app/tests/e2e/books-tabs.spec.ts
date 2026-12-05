import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 会計's row of screens and やること (2026-12-05, docs/ui-guidelines.md §11): the row is links shown as tabs (not the
// filter chips), the accounting section starts at やること, what waits is said in words with the way to it, and a
// summary that could not be read is said, not shown as "nothing waits". The demo's synthetic books; every name is
// synthetic.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('the accounting section starts at やること, and a waiting claim leads to its screen', async ({ page, playwright, baseURL }) => {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  const res = await ctx.post('/api/books/claims', {
    data: { clientToken: `e2e-books-tabs-${RUN}`, claim: { spentOn: '2026-01-10', amountYen: 1200, payee: '合成ホームセンター', purpose: `合成の養生テープ ${RUN}`, department: '', accountId: null, preapproval: '' } },
  });
  expect(res.ok()).toBe(true);
  const claim = (await res.json()).claim as { id: string };
  expect((await ctx.post(`/api/books/claims/${claim.id}/receipts`, { multipart: { file: { name: 'IMG_1.png', mimeType: 'image/png', buffer: PNG } } })).ok()).toBe(true);
  await ctx.dispose();

  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-todo')).toBeVisible();
  await expect(page.getByTestId('books-section-todo')).toHaveAttribute('aria-current', 'page');
  // The tabs are links, not pressed buttons.
  await expect(page.getByTestId('books-section-ledger')).toHaveAttribute('href', '#/books/ledger');
  await expect(page.getByTestId('books-section-ledger')).not.toHaveAttribute('aria-pressed', /.*/);
  // The count on the tab has its word, and やること says what it is.
  await expect(page.getByTestId('books-section-claims')).toContainText('確認待ち');
  const row = page.getByTestId('books-todo-claims');
  await expect(row).toContainText('確認待ちの立替精算');
  await expect(row).toContainText('立替精算を開く');
  await expect(page.getByTestId('books-todo-figures')).toContainText('口座の残高');
  await row.click();
  await expect(page).toHaveURL(/#\/books\/claims$/);
  await expect(page.getByTestId('books-section-claims')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('books-todo')).toHaveCount(0);
});

test('やること says when the counts could not be read, and reads them again', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  let fail = true;
  await page.route('**/api/books/summary**', (route) => (fail ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"synthetic"}' }) : route.continue()));
  await openTab(page, 'books');
  const todo = page.getByTestId('books-todo');
  await expect(todo.getByRole('alert')).toContainText('件数を読み込めませんでした');
  await expect(page.getByTestId('books-todo-none')).toHaveCount(0);
  fail = false;
  await todo.getByRole('button', { name: '再試行' }).click();
  await expect(todo.getByRole('alert')).toHaveCount(0);
  await expect(page.getByTestId('books-todo-figures')).toBeVisible();
});

test('on a phone the row is one line inside its own scroll, with the current tab in view', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await loginAs(page, 'u-editor-c');
  await page.goto('/#/books/settings');
  const tab = page.getByTestId('books-section-settings');
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(tab).toBeInViewport({ ratio: 1 });
  const sizes = await page.evaluate(() => {
    const row = document.querySelector('nav[aria-label="会計の画面"]') as HTMLElement;
    return { rowHeight: row.getBoundingClientRect().height, page: document.documentElement.scrollWidth, view: document.documentElement.clientWidth };
  });
  expect(sizes.rowHeight).toBeLessThan(70);
  expect(sizes.page).toBeLessThanOrEqual(sizes.view);
});

test('the way of a deposit: 入金確認 then 入金から記帳, side by side, each with the two steps on top', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  await page.goto('/#/books/payments');
  const flow = page.getByTestId('deposits-flow');
  await expect(flow).toBeVisible();
  await expect(page.getByTestId('deposits-flow-payments')).toHaveAttribute('aria-current', 'step');
  // The tabs: 入金から記帳 right after 入金確認 (before the switch it was a pane of 帳簿).
  const order = await page.locator('nav[aria-label="会計の画面"] a').evaluateAll((links) => links.map((a) => a.getAttribute('data-testid')));
  expect(order.indexOf('books-section-deposits')).toBe(order.indexOf('books-section-payments') + 1);
  await page.getByTestId('deposits-flow-deposits').click();
  await expect(page).toHaveURL(/#\/books\/deposits$/);
  await expect(page.getByTestId('books-section-deposits')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('deposits-flow-deposits')).toHaveAttribute('aria-current', 'step');
  await expect(page.getByTestId('deposits-journals')).toBeVisible();
  // 帳簿 keeps the way to it, as a link to the tab.
  await page.getByTestId('books-section-ledger').click();
  await expect(page.getByTestId('ledger-deposits')).toHaveAttribute('href', '#/books/deposits');
  // The screens' names say what they are.
  await expect(page.getByTestId('books-section-yayoi')).toContainText('弥生会計連携');
});

test('a deposit confirmed in 入金確認 waits at ② at once, is booked there, and leaves the counts', async ({ page, playwright, baseURL }) => {
  // The payments and the books stay in the e2e data between runs: each run makes its own invoice and deposit, of an
  // amount of its own (synthetic organization and statement line).
  const amount = 10_000 + (Date.now() % 89_999);
  const yen = `${amount.toLocaleString('en-US')}円`;
  const name = `合成協賛 ${RUN}`;
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  const year = (await (await ctx.get('/api/books/me')).json()).fiscalYear as number;
  const org = await ctx.post('/api/organizations', { data: { kind: 'sponsor', fiscalYear: year, name, department: '渉外課', ownerId: null, contactId: null, status: '請求済み', amountYen: amount, content: '', nextAction: '', nextDue: null, notes: '' } });
  expect(org.ok()).toBe(true);
  const orgId = (await org.json()).org.id as string;
  const inv = await ctx.post('/api/payments/invoices', { data: { clientToken: `e2e-books-tabs-inv-${RUN}`, invoice: { orgId, number: '', amountYen: amount, issuedOn: `${year}-06-01`, dueOn: `${year}-06-30`, payerKana: 'ゴウセイキヨウサン', memo: '' } } });
  expect(inv.ok()).toBe(true);
  const rows = [{ line: 2, date: `${year}/06/10`, description: `ﾌﾘｺﾐ ｺﾞｳｾｲｷﾖｳｻﾝ ${RUN}`, deposit: amount.toLocaleString('en-US'), withdrawal: '', balance: '9,999,999' }];
  const dry = await (await ctx.post('/api/payments/statements/import', { data: { dryRun: true, rows } })).json();
  expect((await ctx.post('/api/payments/statements/import', { data: { dryRun: false, label: `合成の明細 ${RUN}`, rows, planToken: dry.planToken } })).ok()).toBe(true);
  await ctx.dispose();

  await loginAs(page, 'u-editor-c');
  await page.goto('/#/books/payments');
  const step2 = page.getByTestId('deposits-flow-deposits');
  await expect(step2).toBeVisible();
  const waiting = async () => Number((/記帳待ち (\d+)/.exec((await step2.textContent()) ?? '') ?? [])[1] ?? 0);
  await expect(page.getByRole('list', { name: '未入金の請求' })).toBeVisible();
  const before = await waiting();
  // ① The invoice and its deposit of the same amount.
  await page.getByRole('list', { name: '未入金の請求' }).getByRole('button', { name: new RegExp(name) }).click();
  const invoice = page.getByTestId('accounting-invoice');
  await invoice.getByRole('checkbox', { name: new RegExp(yen) }).first().check();
  await invoice.getByTestId('accounting-confirm').click();
  // The strip and the tab count it without opening 会計 again.
  await expect(step2).toContainText(`記帳待ち ${before + 1}`);
  await expect(page.getByTestId('books-section-deposits')).toContainText(`記帳待ち ${before + 1}`);
  // ② Booked from its own tab.
  await step2.click();
  const pane = page.getByTestId('deposits-pane');
  await pane.getByRole('checkbox', { name: new RegExp(`${name}.*${yen}`) }).check();
  await page.getByTestId('deposits-book').click();
  await expect(page.getByTestId('deposits-journals').getByRole('status')).toBeVisible();
  if (before === 0) {
    await expect(page.getByTestId('books-section-deposits')).not.toContainText('記帳待ち');
    await page.getByTestId('books-section-todo').click();
    await expect(page.getByTestId('books-todo-figures')).toBeVisible();
    await expect(page.getByTestId('books-todo-deposits')).toHaveCount(0);
  } else {
    await expect(page.getByTestId('books-section-deposits')).toContainText(`記帳待ち ${before}`);
  }
});
