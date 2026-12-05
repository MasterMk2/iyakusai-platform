import type { Locator, Page } from '@playwright/test';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// An official LINE conversation opens a little below where this person last read (2026-11-13), as the LINE app does:
// the end of what was read stays in view above, what came since below. A reload while it is open does not move it.
// The place is kept on the server per person, so another device of the same person opens at the same place.

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

/** The fixed menu's height. */
const HEADER = 53;
/**
 * Where the place lands: the page's scroll padding (the row of tabs, --tabs-h, plus 11px: 64px, and 72px on a phone,
 * where the row is 61px since 2026-12-05) plus clamp(72px, 25vh, 200px), as in styles.css.
 */
const expectedTop = (page: Page, viewportHeight: number) =>
  page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)).then((padding) => padding + Math.min(200, Math.max(72, viewportHeight * 0.25)));
/** Within a pixel: the page scrolls by whole pixels, and a row's top can sit at a fraction of one. */
const near = async (got: () => Promise<number>, want: number) => expect.poll(async () => Math.abs((await got()) - want)).toBeLessThanOrEqual(1);

const lineItem = (page: Page, title: string) =>
  page.locator('button.thread[data-conversation-id]', { has: page.locator('.subject', { hasText: new RegExp(`^${title}$`) }) });

/** The account's list without a conversation open (a full load, so the conversation is opened afresh). */
async function openAccount(page: Page) {
  await page.goto('about:blank');
  await page.goto('/#/line/line-oa-support');
  await expect(lineItem(page, '顧客サンプルL1')).toBeVisible();
}

async function openConversation(page: Page, title: string) {
  await lineItem(page, title).click();
  await expect(page.locator('.thread-title')).toContainText(title);
}

const topOf = (el: Locator) => el.evaluate((node) => node.getBoundingClientRect().top);
const bottomOf = (el: Locator) => el.evaluate((node) => node.getBoundingClientRect().bottom);

for (const size of [
  { name: 'desktop', width: 1280, height: 640 },
  { name: 'phone', width: 375, height: 700 },
]) {
  test(`${size.name}: opens at the latest first, then just below the last row read`, async ({ page, request }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await loginAs(page, 'u-editor-c');
    await openAccount(page);

    // First open on this browser: nothing remembered, so the place is the end of the messages (no "unread" line).
    await openConversation(page, '顧客サンプルL1');
    const end = page.locator('.line-read-place');
    await expect(end).toHaveCount(1);
    await expect(page.getByTestId('line-unread-divider')).toHaveCount(0);
    await near(() => topOf(end), await expectedTop(page, size.height));
    const lastRow = page.locator('.line-timeline > li.line-msg').last();
    expect(await bottomOf(lastRow)).toBeGreaterThan(HEADER);

    // A new message comes in while this person is elsewhere.
    expect((await request.post('/api/session', { data: { userId: 'u-admin' } })).ok()).toBe(true);
    expect((await request.post('/api/demo/line/release')).ok()).toBe(true);
    await openAccount(page);
    await openConversation(page, '顧客サンプルL1');
    const divider = page.getByTestId('line-unread-divider');
    await expect(divider).toHaveText('ここから未読');
    await expect(page.locator('.line-read-place')).toHaveCount(0);
    // The new message is right after the line, the last one read just above it and still in view.
    await expect(divider.locator('xpath=following-sibling::li[1]')).toContainText('追加: 配送先を変更したいです。');
    await near(() => topOf(divider), await expectedTop(page, size.height));
    const lastRead = divider.locator('xpath=preceding-sibling::li[1]');
    expect(await bottomOf(lastRead)).toBeGreaterThan(HEADER);
    expect(await bottomOf(lastRead)).toBeLessThanOrEqual(await topOf(divider));

    // A reload after a change (here the handling status, pressed without scrolling to it) keeps where the person is.
    const before = await page.evaluate(() => window.scrollY);
    const inProgress = page.getByRole('region', { name: '会話の対応状況' }).getByRole('button', { name: '対応中' });
    await inProgress.evaluate((b: HTMLButtonElement) => b.click());
    await expect(inProgress).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => window.scrollY)).toBe(before);

    // Opened again with nothing new: back to the end, no line.
    await openAccount(page);
    await openConversation(page, '顧客サンプルL1');
    await expect(page.locator('.line-read-place')).toHaveCount(1);
    await expect(page.getByTestId('line-unread-divider')).toHaveCount(0);

    // A reply sent from here comes in below without a line (the line is decided when the conversation is opened).
    const reply = page.getByRole('region', { name: 'LINE で返信（模擬送信）' });
    await reply.getByRole('textbox', { name: '本文' }).fill('E2E の返信（合成）');
    await reply.getByRole('button', { name: '送信内容を確認' }).click();
    await page.getByLabel('この送信先と内容で送ります').check();
    await page.getByRole('button', { name: '模擬送信する' }).click();
    await expect(page.getByTestId('line-reply-message')).toContainText('受付済み（模擬）');
    await expect(page.locator('.line-timeline > li[data-outbox-message]')).toHaveCount(1);
    await expect(page.getByTestId('line-unread-divider')).toHaveCount(0);
    await expect(page.locator('.line-read-place')).toHaveCount(1);

    // Another person on the same browser has their own place (nothing remembered yet: the end, no line).
    await loginAs(page, 'u-viewer-b');
    await openAccount(page);
    await openConversation(page, '顧客サンプルL1');
    await expect(page.locator('.line-read-place')).toHaveCount(1);
    await expect(page.getByTestId('line-unread-divider')).toHaveCount(0);
  });
}

test('another device of the same person opens at the place read on the first', async ({ page, request }) => {
  await loginAs(page, 'u-editor-c');
  await openAccount(page);
  await openConversation(page, '顧客サンプルL1');
  await expect(page.locator('.line-read-place')).toHaveCount(1);
  const conv = new URLSearchParams(new URL(page.url()).hash.split('?')[1] ?? '').get('conv')!;
  // The screen tells the server once it has shown the rows.
  await expect.poll(async () => (await (await page.request.get(`/api/line/conversations/${conv}`)).json()).lastReadAt).not.toBeNull();

  expect((await request.post('/api/session', { data: { userId: 'u-admin' } })).ok()).toBe(true);
  expect((await request.post('/api/demo/line/release')).ok()).toBe(true);

  // A second browser (nothing kept on it) signed in as the same person.
  const other = await page.context().browser()!.newContext({ baseURL: test.info().project.use.baseURL! });
  try {
    const second = await other.newPage();
    expect(await second.evaluate(() => localStorage.length).catch(() => 0)).toBe(0);
    await loginAs(second, 'u-editor-c');
    await openAccount(second);
    await openConversation(second, '顧客サンプルL1');
    const divider = second.getByTestId('line-unread-divider');
    await expect(divider).toHaveText('ここから未読');
    await expect(divider.locator('xpath=following-sibling::li[1]')).toContainText('追加: 配送先を変更したいです。');
  } finally {
    await other.close();
  }
});

test('the list shows how many messages came since the person last read, and opening the conversation clears it', async ({ page, request }) => {
  await loginAs(page, 'u-editor-c');
  await openAccount(page);
  // Nothing is unread at first: the synthetic messages came before counting began.
  await expect(page.getByTestId('line-unread-count')).toHaveCount(0);
  await openConversation(page, '顧客サンプルL1');
  const conv = new URLSearchParams(new URL(page.url()).hash.split('?')[1] ?? '').get('conv')!;
  await expect.poll(async () => (await (await page.request.get(`/api/line/conversations/${conv}`)).json()).lastReadAt).not.toBeNull();

  expect((await request.post('/api/session', { data: { userId: 'u-admin' } })).ok()).toBe(true);
  expect((await request.post('/api/demo/line/release')).ok()).toBe(true);
  await openAccount(page);
  const row = lineItem(page, '顧客サンプルL1');
  await expect(row.getByTestId('line-unread-count')).toHaveText('未読 1');
  // The sidebar shows the account's total and the total of all accounts.
  const account = page.locator('button[data-line-account-id="line-oa-support"]');
  await expect(account.getByTestId('line-account-unread')).toHaveText('未読 1');
  await expect(page.getByTestId('line-all-unread')).toHaveText('未読 1');

  // The home screen shows the total too; it opens the 公式LINE tab on the account that has them, without a filter.
  await page.getByRole('navigation', { name: '機能' }).getByRole('link', { name: 'ホーム' }).click();
  const homeUnread = page.getByTestId('attention-line-unread');
  await expect(homeUnread).toContainText('1');
  await expect(homeUnread).toContainText('公式LINE の未読');
  await homeUnread.click();
  await expect(page).toHaveURL(/#\/line\/line-oa-support$/);
  await expect(row.getByTestId('line-unread-count')).toHaveText('未読 1');
  // The date stays at the end of the first line.
  await expect(row.locator('.row-line .date')).toBeVisible();

  // Opening it clears the count in the list, without reloading the page; the conversation keeps its place.
  await row.click();
  await expect(page.getByTestId('line-unread-divider')).toHaveText('ここから未読');
  await expect(row.getByTestId('line-unread-count')).toHaveCount(0);
  await expect(account.getByTestId('line-account-unread')).toHaveCount(0);
  await expect(page.getByTestId('line-all-unread')).toHaveCount(0);
  await expect(page.getByTestId('line-unread-divider')).toHaveCount(1);
  await page.getByRole('navigation', { name: '機能' }).getByRole('link', { name: 'ホーム' }).click();
  await expect(page.getByTestId('home-attention')).toBeVisible();
  await expect(page.getByTestId('attention-line-unread')).toHaveCount(0);
});
