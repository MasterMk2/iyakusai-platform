import { mkdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailSendOptions, MailSendRequest } from '../../src/shared/mailbox.js';
import { MAIL_SIGNATURE_RULE, type SignatureView } from '../../src/shared/signature.js';
import { installBotFake, MAIL_SUBJECT } from './assistant-fake.js';
import { draftsFake } from './drafts-fake.js';
import { expect, test } from './fixtures.js';

// Sending from the committee mailbox (2026-10-26) on the production UI with synthetic responses; the HTTP
// tests (tests/mailbox/send.test.ts) cover the server, grants and SMTP.
const box = { id: 'contact', name: '問い合わせ', address: 'contact@committee.example' };
const sponsor = { id: 'sponsorship', name: '協賛', address: 'sponsorship@committee.example' };

interface Sent {
  message: MailSendRequest;
  files: string[];
}

function readForm(body: Buffer): Sent {
  const text = body.toString('utf8');
  const json = /name="message"\r\n\r\n([\s\S]*?)\r\n--/.exec(text)?.[1] ?? '{}';
  const files = [...text.matchAll(/name="attachments"; filename="([^"]*)"/g)].map((m) => m[1]!);
  return { message: JSON.parse(json) as MailSendRequest, files };
}

async function mailbox(page: Page, o: { from?: MailSendOptions['from']; sendAnswer?: { status: number; json: unknown }; receipt?: Partial<ReceiptView>; signature?: SignatureView } = {}) {
  const receipt: ReceiptView = {
    receiptId: 'rc_0000000000000001', threadId: 'th_0000000000000001', mailbox: box, mailboxes: [box],
    access: 'read', canEditAssignmentAndLabels: true, canEditStatus: true,
    receivedAt: '2026-10-14T01:00:00Z', subject: '合成メールの問い合わせ',
    from: { name: '取引先', address: 'sender@partner.example' }, to: [{ name: null, address: box.address }], cc: [{ name: '取引先 上長', address: 'boss@partner.example' }],
    text: '合成テストの本文です。\n二行目です。', hasHtml: false, sanitizedHtml: null, blockedRemoteResources: 0,
    attachments: [], triage: { version: 1, status: 'unhandled', assignee: null, labels: [] }, notes: [], history: [],
    ...o.receipt,
  };
  const options: MailSendOptions = {
    enabled: true, from: o.from ?? [box, sponsor].map((b) => ({ mailboxId: b.id, name: b.name, address: b.address })),
    fromName: '合成 医学薬学祭実行委員会', bcc: 'archive@committee.example', maxAttachmentBytes: 15 * 1024 * 1024, maxRecipients: 30, senderName: '合成 太郎',
    // The committee's signature (2026-11-10); without it, the earlier one (an older server).
    ...(o.signature ? { signature: { organization: o.signature.organization, name: o.signature.name, title: o.signature.title, address: o.signature.address, contactEmail: o.signature.contactEmail, personalEmail: o.signature.personalEmail } } : {}),
  };
  const sent: Sent[] = [];
  // The compose window keeps drafts (2026-12-04): answered in memory.
  const drafts = draftsFake({ [box.id]: box.name, [sponsor.id]: sponsor.name });
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === '/api/session') return respond({
      demoAuthentication: false, authMode: 'discord', user: { id: 'iy-000001', displayName: '合成 太郎', roleLabel: '委員', canManageAccess: false },
      account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: [], signIn: { previousLoginAt: null, failedSince: 0 } },
      degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14,
    });
    if (path === '/api/mail/status') return respond({ enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 1 });
    if (path === '/api/mail/send/options') return respond(options);
    if (path === '/api/signature' && o.signature) {
      if (route.request().method() === 'PUT') {
        const typed = route.request().postDataJSON() as { title: string; personalEmail: string };
        o.signature = { ...o.signature, title: typed.title || o.signature.defaultTitle, personalEmail: typed.personalEmail, own: typed, updatedAt: '2026-11-10T00:00:00Z' };
      }
      return respond(o.signature);
    }
    if (path === '/api/mailboxes') return respond([{ ...box, access: 'read', threadCount: 1, unhandledCount: 1 }]);
    if (path === '/api/tasks/context') return respond({ enabled: false, bound: false, memberships: [] });
    if (path === '/api/rental/me') return respond({ permissions: [] });
    if (path === '/api/line/accounts' || path === '/api/inbox/labels') return respond([]);
    if (path === '/api/inbox') {
      return respond({
        items: [{ source: 'email', threadId: receipt.threadId, mailbox: box, mailboxes: [box], subject: receipt.subject, latestReceivedAt: receipt.receivedAt, receiptCount: 1, matchCount: 1, snippet: receipt.text, senders: ['取引先'], statuses: [receipt.triage.status], labels: [], assignees: [], canSetStatus: true }],
        total: 1, page: 1, pageSize: 5, counts: { email: 1, line: 0 }, lineEnabled: false,
      });
    }
    if (path === `/api/threads/${receipt.threadId}`) return respond({ threadId: receipt.threadId, mailbox: box, mailboxes: [box], subject: receipt.subject, receipts: [receipt] });
    if (path === '/api/mail/send' && route.request().method() === 'POST') {
      sent.push(readForm(route.request().postDataBuffer()!));
      if (o.sendAnswer) return respond(o.sendAnswer.json, o.sendAnswer.status);
      receipt.triage = { ...receipt.triage, status: 'done' };
      return respond({ status: 'sent', receiptId: 'rc_0000000000000002', threadId: receipt.threadId, threadDone: sent[sent.length - 1]!.message.markThreadDone });
    }
    if (path.startsWith('/api/mail/drafts') && (await drafts.handle(route))) return;
    return respond({ error: 'not_found' }, 404);
  });
  return { receipt, sent, drafts };
}

test('a member with a send grant replies from the thread after checking what will be sent', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { sent } = await mailbox(page);
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: '返信', exact: true }).click();
  const compose = page.getByRole('region', { name: '返信' });
  await expect(compose).toBeVisible();
  await expect(compose.getByLabel('差出人')).toHaveValue('contact');
  await expect(compose.getByLabel('宛先', { exact: true })).toHaveValue('取引先 <sender@partner.example>');
  // CC, BCC and the reply-to address are folded while empty; one press opens them, on the CC field.
  await expect(compose.getByLabel('CC', { exact: true })).toHaveCount(0);
  const more = compose.getByRole('button', { name: '＋ CC・BCC・返信先' });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  await expect(compose.getByLabel('CC', { exact: true })).toBeFocused();
  await expect(compose.getByLabel('CC', { exact: true })).toHaveValue('');
  await expect(compose.getByLabel('返信先（任意）')).toHaveValue('');
  await expect(more).toHaveCount(0);
  await expect(compose.getByLabel('件名')).toHaveValue('Re: 合成メールの問い合わせ');
  const body = await compose.getByLabel('本文', { exact: true }).inputValue();
  expect(body).toContain('合成 医学薬学祭実行委員会\n問い合わせ（contact@committee.example）\n合成 太郎');
  expect(body).toContain('> 合成テストの本文です。\n> 二行目です。');
  await expect(compose.getByText('archive@committee.example にも BCC で届きます')).toBeVisible();
  await compose.getByLabel('本文', { exact: true }).fill(`取引先 様\n\nお問い合わせありがとうございます。\n${body}`);

  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  const send = compose.getByRole('button', { name: '送信する' });
  await expect(send).toBeDisabled();
  await expect(compose.getByTestId('preview-to')).toHaveText('取引先 <sender@partner.example>');
  mkdirSync('.tmp', { recursive: true });
  await page.screenshot({ path: '.tmp/mail-send-reply-mobile.png', fullPage: true });
  await compose.getByLabel('この宛先と内容で、委員会のアドレスから送ります').check();
  await send.click();
  await expect(page.getByTestId('compose-sent')).toHaveText('送信しました。スレッドを「完了」にしました。');
  await expect(compose).toBeHidden();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.message).toMatchObject({ mailboxId: 'contact', to: ['取引先 <sender@partner.example>'], cc: [], bcc: [], subject: 'Re: 合成メールの問い合わせ', replyToReceiptId: 'rc_0000000000000001', markThreadDone: true });
  expect(sent[0]!.message.clientToken).toMatch(/^[0-9a-f]{32}$/);
  expect(sent[0]!.message.body.startsWith('取引先 様')).toBe(true);
});

test('reply to all keeps the other recipients; new mail checks addresses and carries attachments', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { sent } = await mailbox(page);
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: '全員に返信' }).click();
  const all = page.getByRole('region', { name: '全員に返信' });
  // A reply to all brings CC, so the folded fields are open from the start.
  await expect(all.getByLabel('CC', { exact: true })).toHaveValue('取引先 上長 <boss@partner.example>');
  await expect(all.getByRole('button', { name: '＋ CC・BCC・返信先' })).toHaveCount(0);
  await all.getByRole('button', { name: '閉じる' }).click();
  await expect(all).toBeHidden();

  await page.getByRole('button', { name: 'メールを送信' }).click();
  // New mail opens in the compose window (2026-12-04): the address stays the thread's.
  await expect(page).toHaveURL(/thread=th_0000000000000001$/);
  const compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByLabel('差出人').selectOption('sponsorship');
  await compose.getByLabel('宛先', { exact: true }).fill('株式会社 合成 ご担当者様 <contact@partner.example>, 山田 様');
  await compose.getByLabel('件名').fill('協賛のお願い');
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(compose.getByText('宛先の「山田 様」はメールアドレスとして読めません。', { exact: false })).toBeVisible();
  await expect(compose.getByLabel('宛先', { exact: true })).toHaveAttribute('aria-invalid', 'true');
  expect(sent).toHaveLength(0);

  await compose.getByLabel('宛先', { exact: true }).fill('株式会社 合成 ご担当者様 <contact@partner.example>\n"山田, 太郎" <yamada@partner.example>');
  await compose.getByTestId('compose-files').setInputFiles([{ name: '協賛申込書.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-synthetic') }]);
  await expect(compose.getByText('協賛申込書.pdf')).toBeVisible();
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(compose.getByTestId('preview-to')).toHaveText('株式会社 合成 ご担当者様 <contact@partner.example>、"山田, 太郎" <yamada@partner.example>');
  await expect(compose.getByText('協賛申込書.pdf（1 KB）')).toBeVisible();
  await page.screenshot({ path: '.tmp/mail-send-new-desktop.png', fullPage: true });
  await compose.getByLabel('この宛先と内容で、委員会のアドレスから送ります').check();
  await compose.getByRole('button', { name: '送信する' }).click();
  // The window closes and a line says it went, with the way to the sent message's thread.
  await expect(compose).toBeHidden();
  const notice = page.getByTestId('dock-notice');
  await expect(notice).toContainText('送信しました。');
  await notice.getByRole('button', { name: '送ったメールを開く' }).click();
  await expect(page).toHaveURL(/thread=th_0000000000000001/);
  await expect(page.getByRole('heading', { name: '合成メールの問い合わせ' })).toBeVisible();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.message).toMatchObject({ mailboxId: 'sponsorship', to: ['株式会社 合成 ご担当者様 <contact@partner.example>', '"山田, 太郎" <yamada@partner.example>'], replyToReceiptId: null, markThreadDone: false });
  expect(sent[0]!.message.body).toContain('協賛（sponsorship@committee.example）');
  expect(sent[0]!.files).toEqual(['協賛申込書.pdf']);
});

test('new mail can name a reply-to address other than From; it shows when checking, and one outside is pointed out', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { sent } = await mailbox(page);
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: 'メールを送信' }).click();
  const compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByLabel('差出人').selectOption('sponsorship');
  await compose.getByLabel('宛先', { exact: true }).fill('株式会社 合成 ご担当者様 <company@partner.example>');
  await compose.getByLabel('件名').fill('協賛のお願い');
  await compose.getByLabel('本文', { exact: true }).fill('株式会社 合成 ご担当者様\n\n協賛のお願いでご連絡いたしました。よろしくお願いいたします。\n\n--\n合成 医学薬学祭実行委員会\n合成 太郎\n');
  // Two addresses, then one outside the committee.
  await compose.getByRole('button', { name: '＋ CC・BCC・返信先' }).click();
  // The toggle moves the focus to CC on the next frame: wait for it, or the text typed next can land in CC.
  await expect(compose.getByLabel('CC', { exact: true })).toBeFocused();
  const replyTo = compose.getByLabel('返信先（任意）');
  await replyTo.fill('contact@committee.example, someone@partner.example');
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(compose.getByText('返信先は 1 件だけ指定できます。')).toBeVisible();
  await expect(replyTo).toHaveAttribute('aria-invalid', 'true');
  await replyTo.fill('個人 <someone@partner.example>');
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(compose.getByTestId('compose-screen')).toContainText('返信先（someone@partner.example）が委員会の外のアドレスです。');
  await compose.getByRole('button', { name: '編集に戻る' }).click();
  // The committee's other address, as offered for the field.
  await expect(compose.locator('#dock-reply-to-list option')).toHaveAttribute('value', 'contact@committee.example');
  await replyTo.fill('contact@committee.example');
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(compose.getByTestId('preview-reply-to')).toContainText('contact@committee.example');
  await expect(compose.getByTestId('compose-screen')).not.toContainText('返信先');
  await page.screenshot({ path: '.tmp/mail-send-reply-to.png', fullPage: true });
  await compose.getByLabel('この宛先と内容で、委員会のアドレスから送ります').check();
  await compose.getByRole('button', { name: '送信する' }).click();
  await expect(page.getByTestId('dock-notice')).toContainText('送信しました。');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.message).toMatchObject({ mailboxId: 'sponsorship', replyTo: 'contact@committee.example' });
});

test('a reply-to address that is From itself is not sent', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { sent } = await mailbox(page);
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: '返信', exact: true }).click();
  const reply = page.getByRole('region', { name: '返信' });
  await reply.getByRole('button', { name: '＋ CC・BCC・返信先' }).click();
  await expect(reply.getByLabel('CC', { exact: true })).toBeFocused();
  await expect(reply.getByLabel('返信先（任意）')).toHaveValue('');
  await reply.getByLabel('返信先（任意）').fill('CONTACT@committee.example');
  await reply.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(reply.getByTestId('preview-reply-to')).toHaveCount(0);
  await reply.getByLabel('この宛先と内容で、委員会のアドレスから送ります').check();
  await reply.getByRole('button', { name: '送信する' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.message.replyTo).toBeNull();
});

test('sending has its own place apart from the mailboxes: the side column on a wide screen, above the list on a narrow one', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mailbox(page);
  await page.goto('/#/all');
  const send = page.getByRole('region', { name: '送信' });
  await expect(send).toBeVisible();
  await expect(send).toContainText('委員会のアドレスから送ります。');
  // One way in on a wide screen, outside the mailbox list.
  await expect(page.getByRole('button', { name: 'メールを送信' })).toHaveCount(1);
  await expect(page.getByRole('navigation', { name: '受信箱' }).getByRole('button', { name: 'メールを送信' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'スレッド一覧' }).getByRole('button', { name: 'メールを送信' })).toHaveCount(0);
  await send.getByRole('button', { name: 'メールを送信' }).click();
  // The mail is written in the compose window (2026-12-04): the mailbox being read stays the current place.
  await expect(page.getByRole('dialog', { name: '新しいメール' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '受信箱' }).getByRole('button', { name: /すべての受信箱/ })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '新しいメール' })).toContainText('送ったメールは、差出人の受信箱に「完了」で残ります。');
  mkdirSync('.tmp', { recursive: true });
  await page.screenshot({ path: '.tmp/mail-send-entry-1280.png' });
  // Nothing written: closing the window keeps nothing.
  await page.getByTestId('compose-dock-close').click();
  await expect(page.getByRole('dialog', { name: '新しいメール' })).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/all');
  const narrow = page.getByRole('region', { name: 'スレッド一覧' }).getByRole('region', { name: '送信' });
  await expect(narrow).toBeVisible();
  await expect(page.getByRole('button', { name: 'メールを送信' })).toHaveCount(1);
  await page.screenshot({ path: '.tmp/mail-send-entry-390.png' });
  await narrow.getByRole('button', { name: 'メールを送信' }).click();
  await expect(page.getByRole('region', { name: '新しいメール' })).toBeVisible();
});

test('a send that may have gone out cannot be sent again from the form', async ({ page }) => {
  const { sent } = await mailbox(page, { sendAnswer: { status: 502, json: { error: 'send_unknown', message: '送信できたか確認できませんでした（合成）。' } } });
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: '返信', exact: true }).click();
  const compose = page.getByRole('region', { name: '返信' });
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  await compose.getByLabel('この宛先と内容で、委員会のアドレスから送ります').check();
  await compose.getByRole('button', { name: '送信する' }).click();
  await expect(compose.getByRole('alert')).toHaveText('送信できたか確認できませんでした（合成）。');
  await expect(compose.getByRole('button', { name: '送信する' })).toBeDisabled();
  expect(sent).toHaveLength(1);
});

test('replies to the committee own mail go back to its recipients, never to our own addresses or the archive', async ({ page }) => {
  // Sent from contact@ to the partner, with the archive, another sendable address and the partner's boss in Cc.
  await mailbox(page, {
    receipt: {
      from: { name: '合成 医学薬学祭実行委員会', address: box.address },
      to: [{ name: '取引先', address: 'sender@partner.example' }],
      cc: [{ name: null, address: 'archive@committee.example' }, { name: null, address: sponsor.address }, { name: '上長', address: 'boss@partner.example' }],
    },
  });
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: '全員に返信' }).click();
  const all = page.getByRole('region', { name: '全員に返信' });
  await expect(all.getByLabel('宛先', { exact: true })).toHaveValue('取引先 <sender@partner.example>');
  await expect(all.getByLabel('CC', { exact: true })).toHaveValue('上長 <boss@partner.example>');
  // The CC the reply to all brought is asked about before sending: every recipient sees it.
  await all.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(all.getByTestId('compose-screen')).toContainText('CC にアドレスが 1 件入っています。このままでよいですか？ 宛先・CC のアドレスは、受け取った人どうしでお互いに見えます。');
});

test('a reply to mail from another committee address goes to that address', async ({ page }) => {
  await mailbox(page, { receipt: { from: { name: '総務', address: 'soumu@committee.example' }, to: [{ name: null, address: box.address }], cc: [] } });
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: '返信', exact: true }).click();
  await expect(page.getByRole('region', { name: '返信' }).getByLabel('宛先', { exact: true })).toHaveValue('総務 <soumu@committee.example>');
});

test('without a send grant there is no reply or new mail button', async ({ page }) => {
  await mailbox(page, { from: [] });
  await page.goto('/#/all?thread=th_0000000000000001');
  await expect(page.getByRole('heading', { name: '合成メールの問い合わせ' })).toBeVisible();
  await expect(page.getByRole('button', { name: '返信', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'メールを送信' })).toHaveCount(0);
});

test('a reply drafted by the Bot in the reply form: asked for from the thread, put into the form, undone, and checked', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mailbox(page);
  const fake = await installBotFake(page);
  const jobsBefore = fake.jobs.size;
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: 'Bot に返信の草案を頼む' }).click();

  // The reply opens in the thread (no trip to the Bot tab) with the draft form open at 要件.
  await expect(page).toHaveURL(/thread=th_0000000000000001/);
  const compose = page.getByRole('region', { name: '返信' });
  const ask = compose.getByTestId('compose-bot');
  await expect(ask).toBeVisible();
  await expect(ask.getByLabel('相手', { exact: true })).toHaveValue('取引先 様');
  await expect(ask.getByTestId('compose-bot-purpose')).toBeFocused();
  await expect(ask.getByTestId('compose-bot-details').locator('summary')).toContainText('返信先のメールあり');
  await ask.getByTestId('compose-bot-details').locator('summary').click();
  await expect(ask.getByLabel('返信先のメール本文')).toHaveValue('合成テストの本文です。\n二行目です。');
  // Nothing went to the Bot yet.
  expect(fake.jobs.size).toBe(jobsBefore);
  // What the person already wrote stays until a draft is put in.
  await compose.getByLabel('本文', { exact: true }).fill('自分で書きかけた本文');
  await ask.getByTestId('compose-bot-purpose').fill('問い合わせに回答する');
  await ask.getByRole('button', { name: '草案を作る' }).click();
  await expect(ask.getByTestId('compose-bot-draft')).toBeVisible({ timeout: 15_000 });
  await expect(ask.getByTestId('compose-bot-subject')).toHaveText(MAIL_SUBJECT);
  await expect(compose.getByLabel('本文', { exact: true })).toHaveValue('自分で書きかけた本文');

  // What reached the Bot: the same /doc job as /mail, with the person's name and the message answered, no addresses.
  const job = [...fake.jobs.values()].find((j) => j.input.docType === 'mail')!;
  expect(job.kind).toBe('doc');
  expect(job.input).toMatchObject({ docType: 'mail', format: 'txt', useSources: true, model: 'auto' });
  expect(job.input.content).toBe('【相手】取引先 様\n【差出人】合成 太郎\n【要件】\n問い合わせに回答する\n【届いたメール(これへの返信を書く)】\n合成テストの本文です。\n二行目です。');

  await ask.getByRole('button', { name: '件名と本文に入れる' }).click();
  await expect(compose.getByLabel('件名')).toHaveValue(MAIL_SUBJECT);
  await expect(compose.getByLabel('宛先', { exact: true })).toHaveValue('取引先 <sender@partner.example>');
  await expect(compose.getByLabel('本文', { exact: true })).toBeFocused();
  const body = await compose.getByLabel('本文', { exact: true }).inputValue();
  expect(body.startsWith('株式会社サンプル\n【担当者名】様')).toBe(true);
  // The committee's signature is added (the Bot wrote another name) and the message answered is quoted.
  expect(body).toContain('合成 医学薬学祭実行委員会\n問い合わせ（contact@committee.example）');
  expect(body).toContain('> 合成テストの本文です。');
  mkdirSync('.tmp', { recursive: true });
  await page.screenshot({ path: '.tmp/mail-send-bot-draft.png', fullPage: true });

  // 元に戻す brings back what was there before.
  await compose.getByRole('button', { name: '元に戻す' }).click();
  await expect(compose.getByLabel('件名')).toHaveValue('Re: 合成メールの問い合わせ');
  await expect(compose.getByLabel('本文', { exact: true })).toHaveValue('自分で書きかけた本文');
  await expect(compose.getByTestId('compose-bot-used')).toHaveCount(0);

  await ask.getByRole('button', { name: '件名と本文に入れる' }).click();
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  // While what will be sent is checked, the draft form is out of sight but kept.
  await expect(ask).toBeHidden();
  await expect(compose.getByTestId('compose-screen')).toContainText('書きかけの箇所が残っているようです：【担当者名】、【氏名】');
  await expect(compose.getByLabel(/注意 1 件を確かめたうえで/)).toBeVisible();
  await compose.getByRole('button', { name: '編集に戻る' }).click();
  await expect(ask.getByTestId('compose-bot-subject')).toHaveText(MAIL_SUBJECT);
  // Changed by hand: no way back to before the draft any more.
  await compose.getByLabel('本文', { exact: true }).fill('書き直した本文');
  await expect(compose.getByTestId('compose-bot-used')).toHaveCount(0);
});

test('new mail: the Bot draft form is folded to one line, takes 相手 from 宛先, and keeps the recipients when the draft is put in', async ({ page }) => {
  await mailbox(page);
  const fake = await installBotFake(page);
  await page.goto('/#/all?compose=1');
  const compose = page.getByRole('region', { name: '新しいメール' });
  await expect(compose.getByTestId('compose-bot')).toHaveCount(0);
  await compose.getByLabel('宛先', { exact: true }).fill('株式会社サンプル 営業部 <sales@partner.example>');
  await compose.getByRole('button', { name: '＋ Bot に草案を頼む' }).click();
  const ask = compose.getByTestId('compose-bot');
  await expect(ask.getByLabel('相手', { exact: true })).toHaveValue('株式会社サンプル 営業部');
  await expect(ask.getByTestId('compose-bot-purpose')).toBeFocused();
  // No 返信先 field for new mail; nothing typed: the reason is said beside the field.
  await expect(ask.getByLabel('返信先のメール本文')).toHaveCount(0);
  await ask.getByRole('button', { name: '草案を作る' }).click();
  await expect(ask.locator('#dock-bot-purpose-error')).toHaveText('要件を入力してください。');
  await expect(ask.getByTestId('compose-bot-purpose')).toBeFocused();
  await ask.getByTestId('compose-bot-purpose').fill('発電機 3 台の見積依頼');
  await ask.getByRole('button', { name: '草案を作る' }).click();
  await ask.getByRole('button', { name: '件名と本文に入れる' }).click({ timeout: 15_000 });
  await expect(compose.getByLabel('件名')).toHaveValue(MAIL_SUBJECT);
  await expect(compose.getByLabel('宛先', { exact: true })).toHaveValue('株式会社サンプル 営業部 <sales@partner.example>');
  const body = await compose.getByLabel('本文', { exact: true }).inputValue();
  expect(body.startsWith('株式会社サンプル\n【担当者名】様')).toBe(true);
  expect(body).toContain('合成 医学薬学祭実行委員会\n問い合わせ（contact@committee.example）');
  const job = [...fake.jobs.values()].find((j) => j.input.docType === 'mail')!;
  expect(String(job.input.content)).not.toContain('@');
  expect(String(job.input.content)).not.toContain('【届いたメール');
});

test('the Bot tab keeps the record of the drafts; those who can send are sent to the mail form, and a draft opens as new mail', async ({ page }) => {
  await mailbox(page);
  const fake = await installBotFake(page);
  await page.goto('/#/all?compose=1');
  const compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByRole('button', { name: '＋ Bot に草案を頼む' }).click();
  const ask = compose.getByTestId('compose-bot');
  await ask.getByLabel('相手', { exact: true }).fill('株式会社サンプル ご担当者様');
  await ask.getByTestId('compose-bot-purpose').fill('お礼');
  await ask.getByLabel('相手', { exact: true }).press('Enter');
  await expect(ask.getByTestId('compose-bot-draft')).toBeVisible({ timeout: 15_000 });
  // Enter in 相手 asked for the draft and did not check the mail.
  await expect(compose.getByTestId('compose-preview')).toHaveCount(0);
  expect([...fake.jobs.values()].filter((j) => j.input.docType === 'mail')).toHaveLength(1);

  await page.goto('/#/bot/mail');
  await expect(page.getByTestId('mail-moved')).toContainText('メールの草案は「メール」で頼めます');
  await expect(page.getByTestId('mail-submit')).toHaveCount(0);
  const recent = page.getByTestId('recent-mail');
  await expect(recent).toContainText('メールの草案の記録（全員）');
  await expect(recent).toContainText('株式会社サンプル ご担当者様 宛：お礼');
  await recent.getByTestId('recent-item').first().click();
  await page.getByRole('button', { name: 'この草案でメールを作る' }).click();
  const fromRecord = page.getByRole('region', { name: '新しいメール' });
  await expect(fromRecord.getByLabel('件名')).toHaveValue(MAIL_SUBJECT);
  await expect(fromRecord.getByLabel('宛先', { exact: true })).toHaveValue('');

  await page.goto('/#/bot/mail');
  await page.getByRole('button', { name: '新しいメールを書く' }).click();
  await expect(page.getByRole('region', { name: '新しいメール' }).getByLabel('件名')).toHaveValue('');
});

test('the Bot tab: those who can send never see the old form, not even while the mailbox status is still coming', async ({ page }) => {
  await mailbox(page);
  await installBotFake(page);
  // Registered after mailbox(): answers the status a second late.
  await page.route('**/api/mail/status', async (route) => {
    await new Promise((r) => setTimeout(r, 1000));
    await route.fulfill({ json: { enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 1 } });
  });
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="mail-submit"]')) (window as unknown as { sawForm: boolean }).sawForm = true;
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/#/bot/mail');
  await expect(page.getByTestId('mail-moved')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { sawForm?: boolean }).sawForm ?? false)).toBe(false);
});

test('the Bot tab tells those who can send when the Bot cannot make drafts now', async ({ page }) => {
  await mailbox(page);
  await installBotFake(page, { features: { doc: false } });
  await page.goto('/#/bot/mail');
  await expect(page.getByTestId('mail-moved')).toContainText('メールの草案は、いまこの Bot では使えません。');
  await expect(page.getByTestId('mail-submit')).toHaveCount(0);
});

test('the reply form says the Bot cannot draft now when its documents are off', async ({ page }) => {
  await mailbox(page);
  await installBotFake(page, { features: { doc: false } });
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: 'Bot に返信の草案を頼む' }).click();
  const compose = page.getByRole('region', { name: '返信' });
  await expect(compose.getByTestId('compose-bot-off')).toContainText('草案は頼めません');
  await expect(compose.getByLabel('本文', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '返信', exact: true }).click();
  await expect(compose.getByTestId('compose-bot-off')).toHaveCount(0);
  await expect(compose.getByRole('button', { name: '＋ Bot に草案を頼む' })).toHaveCount(0);
});

test('the checks before sending list a wrong weekday, a missing signature and an attachment not attached', async ({ page }) => {
  await mailbox(page);
  await page.goto('/#/all?compose=1');
  const compose = page.getByRole('region', { name: '新しいメール' });
  await compose.getByLabel('宛先', { exact: true }).fill('<contact@partner.example>');
  await compose.getByLabel('件名').fill('打合せのご案内');
  await compose.getByLabel('本文', { exact: true }).fill('株式会社サンプル 御中\n\n2026年10月27日（月）の打合せの資料を添付します。よろしくお願いいたします。');
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  const checks = compose.getByTestId('compose-screen');
  await expect(checks).toContainText('署名が見当たりません');
  await expect(checks).toContainText('「2026年10月27日(月)」の曜日が違います（2026年10月27日は火曜日）。');
  await expect(checks).toContainText('本文に「添付」とありますが、ファイルが付いていません。');
  await expect(compose.getByLabel(/注意 3 件を確かめたうえで、この宛先と内容で/)).toBeVisible();
  mkdirSync('.tmp', { recursive: true });
  await page.screenshot({ path: '.tmp/mail-send-checks.png', fullPage: true });
  await compose.getByRole('button', { name: '編集に戻る' }).click();
  await expect(compose.getByLabel('本文', { exact: true })).toHaveValue(/2026年10月27日（月）/);
});

test('the Bot proofreads and fact-checks the mail being written, without the addresses', async ({ page }) => {
  await mailbox(page);
  const fake = await installBotFake(page);
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: '返信', exact: true }).click();
  const compose = page.getByRole('region', { name: '返信' });
  await compose.getByLabel('本文', { exact: true }).fill('取引先 様\n\n10月30日（金）に伺います。\n\n--\n合成 医学薬学祭実行委員会\n\n> 合成テストの本文です。');
  const review = compose.getByTestId('mail-review');
  await review.getByRole('button', { name: '校閲・ファクトチェックを頼む' }).click();
  await expect(review.getByTestId('job-panel')).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
  await expect(review).toContainText('文書の本文です。');
  const job = [...fake.jobs.values()].find((j) => j.input.docType === 'free');
  expect(job!.kind).toBe('doc');
  expect(job!.input).toMatchObject({ docType: 'free', format: 'txt', useSources: true });
  const content = String(job!.input.content);
  expect(content).toContain('【件名】Re: 合成メールの問い合わせ');
  expect(content).toContain('【宛先】取引先');
  expect(content).toContain('10月30日（金）に伺います。');
  expect(content).not.toContain('@partner.example');
  expect(content).not.toContain('> 合成テストの本文です。');
  await page.screenshot({ path: '.tmp/mail-send-review.png', fullPage: true });
  // Changing the text after asking says the answer is for the earlier text.
  await compose.getByLabel('本文', { exact: true }).fill('取引先 様\n\n10月30日（金）の午後に伺います。\n\n--\n合成 医学薬学祭実行委員会');
  await expect(review).toContainText('依頼したあとで件名か本文が変わっています。');
});

const SIGNED: SignatureView = {
  organization: '合成 医学薬学祭実行委員会', name: '合成 太郎', title: '副委員長', address: '〒000-0000 合成市 合成キャンパス', contactEmail: 'contact@committee.example', personalEmail: 'taro@committee.example',
  defaultTitle: '企画課', own: { title: '副委員長', personalEmail: 'taro@committee.example' }, canEditCommittee: false, updatedAt: '2026-11-09T00:00:00Z', committeeUpdatedAt: '2026-11-09T00:00:00Z',
};
const SIGNED_TEXT = [MAIL_SIGNATURE_RULE, '送信者', '', '合成 医学薬学祭実行委員会', '副委員長 合成 太郎', '', '〒000-0000 合成市 合成キャンパス', '団体代表email : contact@committee.example', '委員個人email : taro@committee.example', MAIL_SIGNATURE_RULE].join('\n');

test('with the committee signature: a reply and new mail start with it, another From keeps it, and it is sent', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { sent } = await mailbox(page, { signature: { ...SIGNED } });
  await page.goto('/#/all?thread=th_0000000000000001');
  await page.getByRole('button', { name: '返信', exact: true }).click();
  const reply = page.getByRole('region', { name: '返信' });
  const replyBody = await reply.getByLabel('本文').inputValue();
  expect(replyBody.startsWith(`\n\n${SIGNED_TEXT}\n\n`)).toBe(true);
  expect(replyBody).not.toContain('問い合わせ（contact@committee.example）');

  await page.getByRole('button', { name: 'メールを送信' }).click();
  const compose = page.getByRole('region', { name: '新しいメール' });
  await expect(compose.getByLabel('本文', { exact: true })).toHaveValue(`\n\n${SIGNED_TEXT}\n`);
  await compose.getByLabel('差出人').selectOption('sponsorship');
  await expect(compose.getByLabel('本文', { exact: true })).toHaveValue(`\n\n${SIGNED_TEXT}\n`);
  await compose.getByLabel('宛先', { exact: true }).fill('株式会社 合成 ご担当者様 <company@partner.example>');
  await compose.getByLabel('件名').fill('協賛のお願い');
  await compose.getByLabel('本文', { exact: true }).fill(`株式会社 合成 ご担当者様\n\n協賛のお願いでご連絡いたしました。よろしくお願いいたします。\n\n${SIGNED_TEXT}\n`);
  await compose.getByRole('button', { name: '送信内容を確認' }).click();
  await expect(compose.getByTestId('compose-screen')).not.toContainText('署名が見当たりません');
  await page.screenshot({ path: '.tmp/mail-send-signature.png', fullPage: true });
  await compose.getByLabel('この宛先と内容で、委員会のアドレスから送ります').check();
  await compose.getByRole('button', { name: '送信する' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.message.body).toContain(SIGNED_TEXT);
});

test('the settings set the title and the own address of the signature, with a preview of both', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mailbox(page, { signature: { ...SIGNED, title: '企画課', personalEmail: '', own: { title: '', personalEmail: '' }, updatedAt: null } });
  await page.goto('/#/settings/signature');
  const panel = page.getByTestId('signature-settings');
  await expect(panel.getByTestId('signature-title')).toHaveAttribute('placeholder', '企画課');
  await expect(panel.getByTestId('signature-preview-mail')).toContainText('企画課 合成 太郎');
  await expect(panel.getByTestId('signature-preview-mail')).not.toContainText('委員個人email');
  await expect(panel.getByTestId('signature-preview-line')).toHaveText('ーーー\n合成 医学薬学祭実行委員会\n企画課 合成 太郎');
  // Not an access administrator: the committee lines are not editable here.
  await expect(panel.getByTestId('signature-address')).toHaveCount(0);
  await panel.getByTestId('signature-title').fill('副委員長');
  await panel.getByTestId('signature-personal-email').fill('taro@committee.example');
  await expect(panel.getByTestId('signature-preview-mail')).toContainText('副委員長 合成 太郎');
  await expect(panel.getByTestId('signature-preview-mail')).toContainText('委員個人email : taro@committee.example');
  await page.screenshot({ path: '.tmp/settings-signature.png', fullPage: true });
  await panel.getByTestId('signature-save').click();
  await expect(panel.getByTestId('signature-message')).toContainText('自分の署名を保存しました');
  await expect(panel.getByTestId('signature-title')).toHaveValue('副委員長');
});
