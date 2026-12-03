import { describe, expect, it } from 'vitest';
import { withoutGroupFooter } from '../../src/shared/groupFooter.js';
import { botReplyRequest } from '../../src/shared/mailHandoff.js';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailSendOptions } from '../../src/shared/mailbox.js';
import { replyDraft } from '../../src/client/components/mailDrafts.js';

// The note Google Groups adds under the mail it passes on (2026-12-03), in the shapes found in the committee's mail:
// one line each, wrapped, "に登録しているユーザーに", English, and inside quoted mail. Synthetic addresses only.

const JA = [
  '-- ',
  'このメールは Google グループのグループ「一般窓口」の登録者に送られています。',
  'このグループから退会し、グループからのメールの配信を停止するには desk+unsubscribe@committee.example にメールを送信してください。',
  'このディスカッションを表示するには、https://groups.google.com/a/committee.example/d/msgid/desk/0001%40partner.example にアクセスしてください。',
].join('\n');

const JA_WRAPPED = [
  '--',
  'このメールは Google グループのグループ「一般窓口」に登録しているユーザーに送られています。',
  'このグループから退会し、グループからのメールの配信を停止するには desk+unsubscribe@committee.example',
  'にメールを送信してください。',
  'このディスカッションを表示するには、',
  'https://groups.google.com/a/committee.example/d/msgid/desk/0001%40partner.example',
  '<https://groups.google.com/a/committee.example/d/msgid/desk/0001%40partner.example?utm_medium=email&utm_source=footer>',
].join('\n');

const EN = [
  '--',
  'You received this message because you are subscribed to the Google Groups "desk" group.',
  'To unsubscribe from this group and stop receiving emails from it, send an email to desk+unsubscribe@committee.example.',
  'To view this discussion visit https://groups.google.com/a/committee.example/d/msgid/desk/0001.',
].join('\n');

const LS = String.fromCharCode(0x2028);

describe('withoutGroupFooter', () => {
  it('drops the note at the end, with the blank lines it leaves', () => {
    expect(withoutGroupFooter(`ご確認ください。\n\n${JA}\n`)).toBe('ご確認ください。');
    expect(withoutGroupFooter(`Thanks.\r\n\r\n${EN.replace(/\n/g, '\r\n')}\r\n`)).toBe('Thanks.');
  });

  it('drops a wrapped note and one inside quoted mail, keeping what follows', () => {
    const quoted = JA_WRAPPED.split('\n').map((l) => `> ${l}`).join('\n');
    const text = `お世話になっております。\n\n2026年11月1日 担当:\n> 前回の本文です。\n>\n${quoted}\n>\n> 以前の続き`;
    expect(withoutGroupFooter(text)).toBe('お世話になっております。\n\n2026年11月1日 担当:\n> 前回の本文です。\n>\n>\n> 以前の続き');
    const deeper = JA.split('\n').map((l) => `>> ${l}`).join('\n');
    expect(withoutGroupFooter(`本文\n${deeper}`)).toBe('本文');
    // Deep quotes rewrapped by a client: the note's lines at other depths than its "--".
    const uneven = JA.split('\n').map((l, i) => `${'>'.repeat(i === 0 ? 9 : 7)} ${l}`).join('\n');
    expect(withoutGroupFooter(`本文\n${uneven}\n>>>>>>>>>`)).toBe('本文');
  });

  it('keeps a sender own signature and any line that is not part of the note', () => {
    const own = '本文\n\n-- \n取引先 担当\n電話 000-0000-0000';
    expect(withoutGroupFooter(own)).toBe(own);
    expect(withoutGroupFooter(`本文\n${JA}\n以降も本文が続く`)).toBe('本文\n以降も本文が続く');
    expect(withoutGroupFooter('a\r\nb')).toBe('a\nb');
    // A line with U+2028 (seen in real mail) is read, not refused.
    expect(withoutGroupFooter(`行の${LS}途中\n${JA}`)).toBe(`行の${LS}途中`);
  });
});

const box = { id: 'desk', name: '一般窓口', address: 'desk@committee.example' };
const options: MailSendOptions = {
  enabled: true,
  from: [{ mailboxId: 'desk', name: '一般窓口', address: box.address }],
  fromName: '合成実行委員会',
  bcc: 'archive@committee.example',
  maxAttachmentBytes: 1024,
  maxRecipients: 50,
  senderName: '合成 太郎',
};

function receipt(text: string): ReceiptView {
  return {
    receiptId: 'rc_0000000000000001',
    threadId: 'th_0000000000000001',
    mailbox: box,
    mailboxes: [box],
    access: 'read',
    receivedAt: '2026-11-19T00:47:29.000Z',
    subject: '原稿送付のお願い',
    from: { name: '取引先 担当', address: 'person@partner.example' },
    to: [{ name: null, address: box.address }],
    cc: [],
    text,
    hasHtml: false,
    sanitizedHtml: null,
    blockedRemoteResources: 0,
    attachments: [],
    triage: { version: 1, status: 'unhandled', assignee: null, labels: [] },
    notes: [],
    history: [],
  } as ReceiptView;
}

describe('a reply and the Bot leave the note out', () => {
  it('quotes the message without the note', () => {
    const draft = replyDraft(options, receipt(`原稿をお送りします。\n\n${JA}\n`), 'reply');
    expect(draft.body).toContain('> 原稿をお送りします。');
    expect(draft.body).not.toContain('Google グループ');
    expect(draft.body).not.toContain('unsubscribe');
    expect(draft.body.trimEnd().endsWith('> 原稿をお送りします。')).toBe(true);
  });

  it('gives the Bot the message without the note', () => {
    expect(botReplyRequest(receipt(`原稿をお送りします。\n\n${JA_WRAPPED}`)).received).toBe('原稿をお送りします。');
  });
});
