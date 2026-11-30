import type { Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// Synthetic LINE inbox in demo mode: mock data and the mock push connector only.
// The shared fixture also asserts that no external network request is attempted.

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

const lineItem = (page: Page, title: string) =>
  page.locator('button.thread[data-conversation-id]', { has: page.locator('.subject', { hasText: new RegExp(`^${title}$`) }) });

// The official LINE has its own tab (2026-11-03), apart from the mail tab.
const openLineTab = (page: Page) => openTab(page, 'line');

async function openLine(page: Page, accountId: string, title: string) {
  await openLineTab(page);
  await page.locator(`button[data-line-account-id="${accountId}"]`).click();
  await lineItem(page, title).click();
  await expect(page.locator('.thread-title')).toContainText(title);
}

test('editor sees email and LINE on their own tabs, previews the exact reply, edits require re-confirmation, and one mock send is recorded', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  // The mail tab lists mail only; the 公式LINE tab lists the LINE conversations only.
  await expect(page.getByTestId('thread-count')).toHaveText(/^全 9 件中/);
  await expect(page.getByLabel('種類')).toHaveCount(0);
  await expect(page.locator('button.thread[data-conversation-id]')).toHaveCount(0);
  await openLineTab(page);
  await expect(page.getByTestId('thread-count')).toHaveText(/^全 7 件中/);
  await expect(page.locator('button.thread .source-email')).toHaveCount(0);

  await openLine(page, 'line-oa-support', '顧客サンプルL1');
  const detail = page.locator('.thread-detail');
  await expect(page.getByTestId('line-mock-notice')).toContainText('実際の LINE への送信は接続されていません');
  // A received image is shown (the demo's synthetic picture), not a placeholder.
  const received = detail.getByRole('img', { name: '受け取った画像' }).first();
  await expect(received).toBeVisible();
  await expect.poll(() => received.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

  // The reply is written like a mail reply (2026-11-09): the fixed target, 本文, then 送信内容を確認.
  const reply = detail.getByRole('region', { name: 'LINE で返信（模擬送信）' });
  await expect(reply.getByTestId('line-reply-target')).toHaveText('顧客サンプルL1（1:1 トーク・ID …c001）');
  const box = reply.getByRole('textbox', { name: '本文' });
  await reply.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(reply.locator('#line-reply-body-error')).toHaveText('本文を入力してください。');
  await box.fill('E2E の返信（合成）。2026年11月13日（木）に伺います。');
  await reply.getByRole('button', { name: '送信内容を確認' }).click();
  const preview = page.getByTestId('line-reply-preview');
  await expect(page.getByTestId('preview-account')).toHaveText('LINE公式 サポート（模擬）');
  await expect(page.getByTestId('preview-target')).toHaveText('顧客サンプルL1（1:1 トーク・ID …c001）');
  await expect(page.getByTestId('preview-recipients')).toContainText('1 人');
  await expect(page.getByTestId('preview-method')).toHaveText('プッシュメッセージ（模擬）');
  await expect(page.getByTestId('preview-body')).toHaveText('E2E の返信（合成）。2026年11月13日（木）に伺います。');
  await expect(preview).toContainText('月間のメッセージ通数');
  // The checks before sending run on the confirmed text; the form is hidden while checking.
  await expect(preview.getByTestId('line-screen')).toContainText('「2026年11月13日(木)」の曜日が違います');
  await expect(preview).toContainText('注意 1 件を確かめたうえで、この送信先と内容で送ります');
  await expect(box).toHaveCount(0);
  await expect(preview.getByRole('button', { name: '模擬送信する' })).toBeDisabled();

  // Going back to edit discards the confirmation; the changed text is confirmed again.
  await preview.getByRole('button', { name: '編集に戻る' }).click();
  await expect(preview).toHaveCount(0);
  await expect(box).toHaveValue('E2E の返信（合成）。2026年11月13日（木）に伺います。');
  await box.fill('E2E の返信（合成・修正）');
  await reply.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(page.getByTestId('preview-body')).toHaveText('E2E の返信（合成・修正）');
  await expect(preview.getByTestId('line-screen')).toContainText('気になる点は見つかりませんでした');
  await page.getByLabel('この送信先と内容で送ります').check();
  await page.getByRole('button', { name: '模擬送信する' }).dblclick();

  await expect(page.getByTestId('line-reply-message')).toContainText('受付済み（模擬）');
  const outbox = page.locator('li.outbox');
  await expect(outbox).toHaveCount(1);
  await expect(outbox.getByTestId('outbox-status')).toHaveText('受付済み（模擬）');
  await expect(outbox).toContainText('配信や既読は確認できません');
  await expect(outbox).toContainText('E2E の返信（合成・修正）');
  await expect(detail).not.toContainText('配信済み');

  await page.reload();
  await expect(page.locator('li.outbox')).toHaveCount(1);
  await page.locator('details.history summary').click();
  await expect(page.locator('details.history')).toContainText('返信の送信を開始');
  await expect(page.locator('details.history')).not.toContainText('E2E の返信');
});

test('the status is set from the LINE list row and from the top of the conversation, as for mail', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  await openLineTab(page);
  await page.locator('button[data-line-account-id="line-oa-support"]').click();
  const rowButtons = page.locator('ul.threads').getByRole('group', { name: '「顧客サンプルL1」の対応状況' });
  await rowButtons.getByRole('button', { name: '対応中' }).click();
  await expect(rowButtons.getByRole('button', { name: '対応中' })).toHaveAttribute('aria-pressed', 'true');

  await lineItem(page, '顧客サンプルL1').click();
  const detail = page.locator('.thread-detail');
  const top = detail.getByRole('region', { name: '会話の対応状況' });
  await expect(top.getByRole('button', { name: '対応中' })).toHaveAttribute('aria-pressed', 'true');
  // Handling comes before the messages.
  const before = await top.evaluate((el) => !!(el.compareDocumentPosition(document.querySelector('.line-timeline')!) & Node.DOCUMENT_POSITION_FOLLOWING));
  expect(before).toBe(true);
  await expect(detail.getByRole('region', { name: '対応情報' }).getByLabel('対応状況')).toHaveCount(0);
  await top.getByRole('button', { name: '完了' }).click();
  await expect(rowButtons.getByRole('button', { name: '完了' })).toHaveAttribute('aria-pressed', 'true');
  await page.locator('details.history summary').click();
  await expect(page.locator('details.history')).toContainText('「対応中」→「完了」');

  await loginAs(page, 'u-viewer-b');
  await openLineTab(page);
  await expect(lineItem(page, '顧客サンプルL1')).toBeVisible();
  await expect(page.locator('ul.threads').getByRole('group', { name: '「顧客サンプルL1」の対応状況' })).toHaveCount(0);
});

test('read-only viewer cannot reply, legacy history is read-only, and users without LINE access see nothing', async ({ page }) => {
  await loginAs(page, 'u-viewer-b');
  await expect(page.getByRole('navigation', { name: '受信箱' })).not.toContainText('LINE');
  await openLineTab(page);
  const sidebar = page.getByRole('navigation', { name: '公式LINE のアカウント' });
  await expect(sidebar).toContainText('LINE公式 サポート（模擬）');
  await expect(sidebar).not.toContainText('店舗');

  await openLine(page, 'line-oa-support', '顧客サンプルL1');
  await expect(page.getByTestId('line-reply-unavailable')).toContainText('返信する権限がありません');
  await expect(page.getByTestId('line-reply-body')).toHaveCount(0);
  await expect(page.getByText('閲覧のみの権限です')).toBeVisible();
  const convUrl = page.url();
  const conversationId = new URL(convUrl).hash.split('conv=')[1]!;

  // A forged send from this session is refused by the server.
  const forged = await page.request.post(`/api/line/conversations/${conversationId}/reply/send`, {
    data: { consentId: 'A'.repeat(43), operationId: '00000000-0000-4000-8000-000000000001', draftId: `ld_${'0'.repeat(16)}`, draftVersion: 1, body: '偽装した送信' },
  });
  expect(forged.status()).toBe(403);

  await openLine(page, 'line-legacy', '旧履歴の会話サンプル');
  await expect(page.getByTestId('line-reply-unavailable')).toContainText('旧履歴の会話は');
  await expect(page.locator('.thread-detail')).toContainText('［暗号化のため内容を取得できませんでした］');

  await loginAs(page, 'u-noaccess-d');
  await openLineTab(page);
  await expect(page.locator('[data-line-account-id]')).toHaveCount(0);
  await expect(page.getByTestId('line-unavailable')).toBeVisible();
  await page.goto(convUrl);
  await expect(page.getByTestId('line-unavailable')).toBeVisible();
  await expect(page.locator('.thread-detail')).toHaveCount(0);
});

test('an editor names a conversation and shows a history conversation inside a 1:1 conversation, then undoes both', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  await openLine(page, 'line-oa-support', '顧客サンプルL1');
  const detail = page.locator('.thread-detail');
  await detail.getByTestId('line-rename-open').click();
  await detail.getByTestId('line-rename-input').fill('合成の団体　顧客サンプルL1');
  await detail.getByTestId('line-rename-save').click();
  await expect(page.locator('.thread-title')).toContainText('合成の団体　顧客サンプルL1');
  await expect(detail.getByTestId('line-own-name')).toContainText('LINE の名前: 顧客サンプルL1');
  await expect(lineItem(page, '合成の団体　顧客サンプルL1')).toHaveCount(1);

  await openLine(page, 'line-legacy', '旧履歴の会話サンプル');
  await detail.getByTestId('line-merge-open').click();
  await detail.getByTestId('line-merge-search').fill('合成の団体');
  await detail.getByTestId('line-merge-targets').getByText('合成の団体　顧客サンプルL1').click();
  await expect(detail.getByTestId('line-merge-confirm')).toContainText('旧履歴「旧履歴の会話サンプル」');
  await expect(detail.getByTestId('line-merge-confirm')).toContainText('LINE の名前: 顧客サンプルL1');
  await detail.getByTestId('line-merge-confirm-button').click();
  await expect(detail.getByTestId('line-merged-into')).toContainText('「合成の団体　顧客サンプルL1」の会話にまとめて表示しています');
  // Still read-only where it is opened directly.
  await expect(page.getByTestId('line-reply-unavailable')).toContainText('旧履歴の会話は');
  await expect(lineItem(page, '旧履歴の会話サンプル')).toHaveCount(0);

  await detail.getByTestId('line-merged-into').getByRole('link', { name: '合成の団体　顧客サンプルL1' }).click();
  await expect(page.locator('.thread-title')).toContainText('合成の団体　顧客サンプルL1');
  await expect(detail.getByTestId('line-merged-from')).toContainText('旧履歴「旧履歴の会話サンプル」');
  await expect(detail).toContainText('以前のやり取りのサンプルです（旧履歴・合成）。');
  await detail.getByTestId('line-merged-from').getByTestId('line-unmerge').click();
  await expect(detail.getByTestId('line-merged-from')).toHaveCount(0);
  await expect(detail).not.toContainText('以前のやり取りのサンプルです（旧履歴・合成）。');

  await detail.getByTestId('line-rename-open').click();
  await detail.getByTestId('line-rename-reset').click();
  await expect(page.locator('.thread-title')).toContainText('顧客サンプルL1');
  await expect(page.locator('.thread-title')).not.toContainText('合成の団体');
  await expect(detail.getByTestId('line-own-name')).toHaveCount(0);
  await detail.locator('details.history summary').click();
  await expect(detail.locator('details.history')).toContainText('旧履歴のまとめをやめた');
  await expect(detail.locator('details.history')).toContainText('名前の変更');
});

test('administrator manages LINE grants and releases synthetic events without reading contents; unsend hides the text', async ({ page }) => {
  await loginAs(page, 'u-admin');
  await expect(page.getByRole('heading', { name: 'LINE アカウントごとの権限' })).toBeVisible();
  await expect(page.getByLabel('閲覧担当B の LINE「LINE公式 サポート（模擬）」返信権限')).not.toBeChecked();
  await page.getByRole('button', { name: 'LINE の模擬イベントを取り込む' }).click();
  await expect(page.getByText(/LINE の模擬イベントを取り込みました: 追加 2 ／ 重複 1 ／ 競合 1 ／ 抑止 1 ／ 拒否 2 ／ 送信取消 1/)).toBeVisible();
  await expect(page.locator('ul.line-audit')).toContainText('送信取消を反映');
  await expect(page.locator('ul.line-audit')).not.toContainText('SAMPLE-0001');
  await expect(page.locator('button.thread')).toHaveCount(0);

  await loginAs(page, 'u-editor-c');
  await openLine(page, 'line-oa-support', '顧客サンプルL1');
  await expect(page.locator('.thread-detail')).toContainText('［送信者がこのメッセージの送信を取り消しました］');
  await expect(page.locator('.thread-detail')).not.toContainText('SAMPLE-0001');
  await expect(page.locator('.thread-detail')).toContainText('追加: 配送先を変更したいです。');
});

test('a LINE reply starts with the committee short signature, which alone is not a message, and a saved draft gets no second one', async ({ page }) => {
  // The demo has no committee mailbox (no signature settings): the person's signature is answered here.
  await page.route('**/api/signature', (route) =>
    route.fulfill({
      json: {
        organization: '合成 医学薬学祭実行委員会', name: '合成 次郎', title: '内務部', address: '', contactEmail: '', personalEmail: '',
        defaultTitle: '内務部', own: { title: '', personalEmail: '' }, canEditCommittee: false, updatedAt: null, committeeUpdatedAt: null,
      },
    }),
  );
  await loginAs(page, 'u-editor-c');
  await openLine(page, 'line-oa-support', '顧客サンプルL1');
  const reply = page.locator('.thread-detail').getByRole('region', { name: 'LINE で返信（模擬送信）' });
  const box = reply.getByRole('textbox', { name: '本文' });
  const signature = 'ーーー\n合成 医学薬学祭実行委員会\n内務部 合成 次郎';
  await expect(box).toHaveValue(`\n\n${signature}`);
  await reply.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(reply.locator('#line-reply-body-error')).toHaveText('本文を入力してください。');

  await box.fill(`ご連絡ありがとうございます。\n\n${signature}`);
  await reply.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(page.getByTestId('preview-body')).toContainText('内務部 合成 次郎');
  // The text was saved as the draft: opened again, it is the draft as it is, without a second signature.
  await page.reload();
  await expect(box).toHaveValue(`ご連絡ありがとうございます。\n\n${signature}`);
});
