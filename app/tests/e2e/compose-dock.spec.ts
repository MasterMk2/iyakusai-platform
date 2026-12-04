import { mkdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailSendOptions, MailSendRequest } from '../../src/shared/mailbox.js';
import { draftsFake } from './drafts-fake.js';
import { expect, test } from './fixtures.js';

// The compose window and the drafts (2026-12-04, docs/ui-guidelines.md §12) on the production UI with synthetic
// responses: new mail is written at the bottom right while other mail is read, it is kept as a draft, and a phone
// shows it full screen with a bar to fold it into. The server's drafts are tested in tests/mailbox/drafts.test.ts.

const box = { id: 'contact', name: '問い合わせ', address: 'contact@committee.example' };
const sponsor = { id: 'sponsorship', name: '協賛', address: 'sponsorship@committee.example' };

function receiptOf(n: number, subject: string, text: string): ReceiptView {
  return {
    receiptId: `rc_000000000000000${n}`, threadId: `th_000000000000000${n}`, mailbox: box, mailboxes: [box],
    access: 'read', canEditAssignmentAndLabels: true, canEditStatus: true,
    receivedAt: `2026-12-0${n}T01:00:00Z`, subject,
    from: { name: `取引先 ${n}`, address: `sender${n}@partner.example` }, to: [{ name: null, address: box.address }], cc: [],
    text, hasHtml: false, sanitizedHtml: null, blockedRemoteResources: 0,
    attachments: [], triage: { version: 1, status: 'unhandled', assignee: null, labels: [] }, notes: [], history: [],
  };
}

async function mailbox(page: Page, o: { drafts?: boolean } = {}) {
  const receipts = [receiptOf(1, '見積もりのご依頼', '発電機の見積もりをお願いします。\n台数は 3 台です。'), receiptOf(2, '搬入時間のご相談', '搬入は 9 時からでよいでしょうか。')];
  const options: MailSendOptions = {
    enabled: true, from: [box, sponsor].map((b) => ({ mailboxId: b.id, name: b.name, address: b.address })),
    fromName: '合成 医学薬学祭実行委員会', bcc: 'archive@committee.example', maxAttachmentBytes: 15 * 1024 * 1024, maxRecipients: 30, senderName: '合成 太郎',
  };
  const sent: MailSendRequest[] = [];
  const drafts = draftsFake({ [box.id]: box.name, [sponsor.id]: sponsor.name });
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === '/api/session') return respond({
      demoAuthentication: false, authMode: 'discord', user: { id: 'iy-000001', displayName: '合成 太郎', roleLabel: '委員', canManageAccess: false },
      account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: [], signIn: { previousLoginAt: null, failedSince: 0 } },
      degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14,
    });
    if (path === '/api/mail/status') return respond({ enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 2 });
    if (path === '/api/mail/send/options') return respond(options);
    if (path === '/api/mailboxes') return respond([{ ...box, access: 'read', threadCount: 2, unhandledCount: 2 }]);
    if (path === '/api/tasks/context') return respond({ enabled: false, bound: false, memberships: [] });
    if (path === '/api/rental/me') return respond({ permissions: [] });
    if (path === '/api/line/accounts' || path === '/api/inbox/labels') return respond([]);
    if (path === '/api/inbox') {
      return respond({
        items: receipts.map((r) => ({ source: 'email', threadId: r.threadId, mailbox: box, mailboxes: [box], subject: r.subject, latestReceivedAt: r.receivedAt, receiptCount: 1, matchCount: 1, snippet: r.text, senders: [r.from.name], statuses: ['unhandled'], labels: [], assignees: [], canSetStatus: true })),
        total: 2, page: 1, pageSize: 20, counts: { email: 2, line: 0 }, lineEnabled: false,
      });
    }
    const thread = receipts.find((r) => path === `/api/threads/${r.threadId}`);
    if (thread) return respond({ threadId: thread.threadId, mailbox: box, mailboxes: [box], subject: thread.subject, receipts: [thread] });
    if (path === '/api/mail/send' && route.request().method() === 'POST') {
      const text = route.request().postDataBuffer()!.toString('utf8');
      sent.push(JSON.parse(/name="message"\r\n\r\n([\s\S]*?)\r\n--/.exec(text)![1]!) as MailSendRequest);
      return respond({ status: 'sent', receiptId: 'rc_0000000000000009', threadId: 'th_0000000000000002', threadDone: false });
    }
    if (o.drafts !== false && path.startsWith('/api/mail/drafts') && (await drafts.handle(route))) return;
    return respond({ error: 'not_found' }, 404);
  });
  return { sent, drafts };
}

test('new mail is written in a window while other mail is read; it is kept as a draft and opens again from 下書き', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { drafts, sent } = await mailbox(page);
  await page.goto('/#/all?thread=th_0000000000000001');
  await expect(page.getByRole('heading', { name: '見積もりのご依頼' })).toBeVisible();

  await page.getByRole('button', { name: 'メールを送信' }).click();
  await expect(page.getByRole('dialog', { name: '新しいメール' })).toBeVisible();
  // The mail being answered stays readable beside the window, and the To field has the focus.
  await expect(page.getByRole('heading', { name: '見積もりのご依頼' })).toBeVisible();
  const compose = page.getByTestId('compose-dock').getByRole('region', { name: '新しいメール' });
  await expect(compose.getByLabel('宛先', { exact: true })).toBeFocused();
  await compose.getByLabel('宛先', { exact: true }).fill('取引先 1 様 <sender1@partner.example>');
  await compose.getByLabel('件名').fill('お見積もりについて');
  const body = compose.getByLabel('本文', { exact: true });
  await body.fill('取引先 1 様\n\n発電機 3 台のお見積もりを');
  // The window's bar follows the subject, and the draft is kept a moment after typing stops.
  const named = page.getByRole('dialog', { name: 'お見積もりについて' });
  await expect(named.getByTestId('compose-dock-state')).toHaveText(/^下書き保存 \d\d:\d\d$/);
  expect(drafts.calls).toEqual(['POST']);
  await expect(page.getByTestId('drafts-open')).toContainText('1');

  // At 1440px the window sits over the list column: the open mail beside it is not covered.
  const dockBox = (await page.getByTestId('compose-dock').boundingBox())!;
  const detailBox = (await page.locator('.detail-pane').boundingBox())!;
  expect(dockBox.x + dockBox.width).toBeLessThanOrEqual(detailBox.x);
  // Folded, the list is there: another mail opens in the detail column; the window and what was written stay.
  await named.getByRole('button', { name: '最小化' }).click();
  await page.getByRole('region', { name: 'スレッド一覧' }).getByText('搬入時間のご相談').click();
  await expect(page.getByRole('heading', { name: '搬入時間のご相談' })).toBeVisible();
  await expect(named).toBeVisible();
  await named.getByRole('button', { name: '元の大きさに戻す' }).click();
  await expect(body).toHaveValue(/発電機 3 台のお見積もりを$/);
  await body.press('End');
  await body.pressSequentially('お送りします。');
  await expect(named.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  await expect.poll(() => drafts.calls).toEqual(['POST', 'PUT md_0000000000000001 v1']);
  mkdirSync('.tmp', { recursive: true });
  await page.screenshot({ path: '.tmp/compose-dock-1440.png' });

  // Folded to its bar, then back as it was.
  await named.getByRole('button', { name: '最小化' }).click();
  await expect(body).toBeHidden();
  await expect(named.getByTestId('compose-dock-toggle')).toHaveAttribute('aria-expanded', 'false');
  await named.getByRole('button', { name: '元の大きさに戻す' }).click();
  await expect(body).toHaveValue(/お送りします。$/);
  // Larger, and back.
  await named.getByRole('button', { name: '大きくする' }).click();
  await expect(named).toHaveClass(/is-max/);
  await named.getByRole('button', { name: '小さくする' }).click();

  // Closed: kept as a draft (no question), and it opens again from 下書き with the same text.
  await named.getByRole('button', { name: '閉じる（下書きに保存）' }).click();
  await expect(named).toHaveCount(0);
  await expect(page.getByTestId('dock-notice')).toContainText('下書きに保存しました。');
  await page.getByTestId('drafts-open').click();
  // The mail being read stays beside the drafts.
  await expect(page).toHaveURL(/drafts=1/);
  await expect(page).toHaveURL(/thread=th_0000000000000002/);
  const list = page.getByTestId('draft-list');
  await expect(list.getByText('お見積もりについて')).toBeVisible();
  await expect(list).toContainText('宛先: 取引先 1 様 <sender1@partner.example>');
  await list.getByText('お見積もりについて').click();
  const again = page.getByRole('dialog', { name: 'お見積もりについて' });
  await expect(again.getByLabel('本文', { exact: true })).toHaveValue(/発電機 3 台のお見積もりをお送りします。$/);
  await expect(again.getByLabel('件名')).toHaveValue('お見積もりについて');

  // Sent from the draft: with the token the draft kept, and the draft goes.
  const token = drafts.drafts.get('md_0000000000000001')!.content.clientToken;
  await again.getByRole('button', { name: '送信内容を確認' }).click();
  await again.getByLabel('この宛先と内容で、委員会のアドレスから送ります').check();
  await again.getByRole('button', { name: '送信する' }).click();
  await expect(again).toHaveCount(0);
  await expect(page.getByTestId('dock-notice')).toContainText('送信しました。');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.clientToken).toBe(token);
  await expect.poll(() => drafts.calls.at(-1)).toBe('DELETE md_0000000000000001');
  await expect(list.getByTestId('draft-empty')).toBeVisible();
  await expect(page.getByTestId('drafts-open')).not.toContainText('1');
});

test('on a very wide screen the window is at the bottom right, with the open mail readable beside it', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await mailbox(page);
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  const dockBox = (await page.getByTestId('compose-dock').boundingBox())!;
  const detailBox = (await page.locator('.detail-pane').boundingBox())!;
  expect(dockBox.x + dockBox.width).toBeGreaterThan(1880);
  expect(dockBox.x - detailBox.x).toBeGreaterThanOrEqual(450);
  await page.getByRole('region', { name: '新しいメール' }).getByLabel('件名').fill('暗い色でも読める');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.screenshot({ path: '.tmp/compose-dock-1920-dark.png' });
});

test('the window stays over other tabs, files are not kept in a draft and are named to attach again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await mailbox(page);
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  const compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByLabel('件名').fill('資料の送付');
  await compose.getByTestId('compose-files').setInputFiles([{ name: '見積書.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(3000, 1) }]);
  const dock = page.getByRole('dialog', { name: '資料の送付' });
  await expect(dock.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  // Another tab: the window is still there with its file.
  await page.goto('/#/settings');
  await expect(dock).toBeVisible();
  await expect(dock.getByText('見積書.pdf')).toBeVisible();
  await dock.getByRole('button', { name: '閉じる（下書きに保存）' }).click();
  await expect(page.getByTestId('dock-notice')).toHaveText(/下書きに保存しました。添付ファイルは下書きに残りません。/);

  await page.goto('/#/all?drafts=1');
  const list = page.getByTestId('draft-list');
  await expect(list).toContainText('添付 1（付け直しが必要）');
  await list.getByText('資料の送付').click();
  const again = page.getByRole('dialog', { name: '資料の送付' });
  await expect(again.getByTestId('compose-dock-files')).toContainText('見積書.pdf・3 KB');
  await again.getByTestId('compose-files').setInputFiles([{ name: '見積書.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(3000, 1) }]);
  await expect(again.getByTestId('compose-dock-files')).toHaveCount(0);
});

test('破棄 removes the mail and its draft at once, with 元に戻す; opening new mail keeps the one being written', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { drafts } = await mailbox(page);
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  let compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByLabel('件名').fill('一つ目');
  await expect(page.getByRole('dialog', { name: '一つ目' }).getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  // Another new mail: the first is kept as a draft and said so.
  await page.getByRole('button', { name: 'メールを送信' }).click();
  await expect(page.getByTestId('dock-notice')).toContainText('書いていたメールを下書きに保存しました。');
  compose = page.getByRole('region', { name: '新しいメール' });
  await expect(compose.getByLabel('件名')).toHaveValue('');
  await compose.getByLabel('件名').fill('二つ目');
  await expect(page.getByRole('dialog', { name: '二つ目' }).getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  expect(drafts.drafts.size).toBe(2);

  await compose.getByRole('button', { name: '破棄' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const notice = page.getByTestId('dock-notice');
  await expect(notice).toContainText('メールを破棄しました。');
  expect(drafts.drafts.size).toBe(1);
  await notice.getByRole('button', { name: '元に戻す' }).click();
  const back = page.getByRole('dialog', { name: '二つ目' });
  await expect(back.getByLabel('件名')).toHaveValue('二つ目');
  await expect(back.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  expect(drafts.drafts.size).toBe(2);

  // Nothing written: 破棄 just closes.
  await page.getByRole('button', { name: 'メールを送信' }).click();
  await page.getByRole('region', { name: '新しいメール' }).getByRole('button', { name: '破棄' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // From the list too, with 元に戻す.
  await page.goto('/#/all?drafts=1');
  const list = page.getByTestId('draft-list');
  await list.getByRole('button', { name: '下書き「一つ目」を破棄' }).click();
  await expect(list.getByTestId('draft-gone')).toContainText('下書き「一つ目」を破棄しました。');
  await expect(list.getByText('一つ目', { exact: true })).toHaveCount(0);
  await list.getByTestId('draft-gone').getByRole('button', { name: '元に戻す' }).click();
  await expect(list.getByText('一つ目', { exact: true })).toBeVisible();
});

test('a draft sent or discarded elsewhere is kept again as a new draft with a new send token', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { drafts, sent } = await mailbox(page);
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  const compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByLabel('宛先', { exact: true }).fill('取引先 1 様 <sender1@partner.example>');
  await compose.getByLabel('件名').fill('二つの画面');
  await expect(page.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  const first = drafts.drafts.get('md_0000000000000001')!.content.clientToken;
  // Another tab sent it (its draft went with the send).
  drafts.drafts.delete('md_0000000000000001');
  await compose.getByLabel('件名').fill('二つの画面（続き）');
  await expect(page.getByTestId('compose-dock-renewed')).toContainText('新しい下書きとして残しました');
  await expect.poll(() => drafts.calls).toEqual(['POST', 'PUT md_0000000000000001 v1', 'POST']);
  const second = drafts.drafts.get('md_0000000000000002')!.content.clientToken;
  expect(second).not.toBe(first);
  // Sent from here: a new mail, with the new token.
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  await compose.getByLabel('この宛先と内容で、委員会のアドレスから送ります').check();
  await compose.getByRole('button', { name: '送信する' }).click();
  await expect(page.getByTestId('dock-notice')).toContainText('送信しました。');
  expect(sent[0]!.clientToken).toBe(second);
});

test('a window opened to someone and closed untouched keeps no draft; the keyboard goes back to メールを送信', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { drafts } = await mailbox(page);
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  await expect(page.getByRole('region', { name: '新しいメール' }).getByLabel('宛先', { exact: true })).toBeFocused();
  await page.getByTestId('compose-dock-close').click();
  await expect(page.getByTestId('compose-dock')).toHaveCount(0);
  await expect(page.getByTestId('compose-new')).toBeFocused();
  expect(drafts.calls).toEqual([]);
});

test('a draft saved elsewhere first says so, and can be saved over on purpose', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { drafts } = await mailbox(page);
  await page.goto('/#/all');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  const compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByLabel('件名').fill('版の確認');
  const dock = page.getByRole('dialog', { name: '版の確認' });
  await expect(dock.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  drafts.conflictNext = true;
  await compose.getByLabel('件名').fill('版の確認（直し）');
  const changed = page.getByRole('dialog', { name: '版の確認（直し）' });
  await expect(changed.getByTestId('compose-dock-conflict')).toContainText('別の画面か端末で先に保存されました');
  await expect(changed.getByTestId('compose-dock-state')).toHaveText('別の画面で更新されました');
  await changed.getByRole('button', { name: 'この画面の内容で上書きする' }).click();
  await expect(changed.getByTestId('compose-dock-state')).toHaveText(/^下書き保存/);
  expect(drafts.calls).toEqual(['POST', 'PUT md_0000000000000001 v1', 'PUT md_0000000000000001 v2']);
  expect(drafts.drafts.get('md_0000000000000001')!.content.subject).toBe('版の確認（直し）');
});

test('on a phone the window fills the screen and folds into a bar, so mail can be read and the writing goes on', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mailbox(page);
  await page.goto('/#/all');
  await page.getByTestId('compose-new-list').click();
  const dock = page.getByTestId('compose-dock');
  const box390 = await dock.boundingBox();
  expect(box390).toMatchObject({ x: 0, y: 0, width: 390, height: 844 });
  await expect(dock.getByRole('button', { name: '大きくする' })).toBeHidden();
  const compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByLabel('件名').fill('搬入の件');
  await page.screenshot({ path: '.tmp/compose-dock-390-open.png' });
  await dock.getByRole('button', { name: '最小化' }).click();
  const bar = await dock.boundingBox();
  expect(bar!.y + bar!.height).toBe(844);
  expect(bar!.height).toBeLessThan(80);
  // The list is reachable: a mail opens and is read, then the bar brings the writing back.
  await page.getByRole('region', { name: 'スレッド一覧' }).getByText('搬入時間のご相談').click();
  await expect(page.getByRole('heading', { name: '搬入時間のご相談' })).toBeVisible();
  await page.screenshot({ path: '.tmp/compose-dock-390-folded.png' });
  await dock.getByTestId('compose-dock-toggle').click();
  await expect(compose.getByLabel('件名')).toHaveValue('搬入の件');
  // No sideways scroll with the window open.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test.describe('a server without drafts', () => {
  // Closing what cannot be kept asks first: this test answers the question itself.
  const t = test.extend<{ dialogs: string[] }>({
    dialogs: async ({ page }, use) => {
      const dialogs: string[] = [];
      page.on('dialog', (d) => {
        dialogs.push(d.message());
        void d.accept();
      });
      await use(dialogs);
    },
  });

  t('keeps the text in memory, says it is not saved, and asks before closing', async ({ page, dialogs }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await mailbox(page, { drafts: false });
    await page.goto('/#/all?thread=th_0000000000000001');
    await expect(page.getByTestId('drafts-open')).toHaveCount(0);
    await page.getByRole('button', { name: 'メールを送信' }).click();
    const compose = page.getByRole('region', { name: '新しいメール' });
    await compose.getByLabel('件名').fill('保存できない');
    const dock = page.getByRole('dialog', { name: '保存できない' });
    await expect(dock.getByTestId('compose-dock-off')).toContainText('このサーバーでは下書きを保存できません。');
    await expect(dock.getByTestId('compose-dock-state')).toHaveText('下書きは保存されません');
    // Still kept while other mail is read (folded, then back).
    await dock.getByRole('button', { name: '最小化' }).click();
    await page.getByRole('region', { name: 'スレッド一覧' }).getByText('搬入時間のご相談').click();
    await dock.getByRole('button', { name: '元の大きさに戻す' }).click();
    await expect(compose.getByLabel('件名')).toHaveValue('保存できない');
    await dock.getByRole('button', { name: '閉じる', exact: true }).click();
    await expect(dock).toHaveCount(0);
    expect(dialogs).toEqual(['下書きを保存できませんでした。閉じると、書いた内容は消えます。閉じますか？']);
  });
});
