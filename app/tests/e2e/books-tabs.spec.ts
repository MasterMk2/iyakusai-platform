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
  await expect(page.getByTestId('books-section-yayoi')).toContainText('弥生会計');
});
