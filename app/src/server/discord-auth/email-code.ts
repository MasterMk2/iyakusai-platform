import { buildRawMail, newMessageId } from '../mailbox/compose.js';
import type { MailTransport } from '../mailbox/smtp.js';
import type { EmailCodeSender } from './service.js';

// The login code mail (2026-11-30): one short plain-text message from a committee mailbox, straight through SMTP
// (not through the mail sender, so it has no archive BCC, no send record and no approval). The account's Gmail
// keeps a copy in its sent mail, which the collectors pick up: the mark header below tells them to leave the
// text out, so a code never lands in the shared archive or in the app's sent box.

/** Marks a login code mail; the mail ingest skips it and the archive collector stores it without its text. */
export const LOGIN_CODE_HEADER = 'X-Iyakusai-Login-Code';

/** Matched by the sign-in mail rule (restricted.ts) as well, so only access administrators would see it in any case. */
export const LOGIN_CODE_SUBJECT = '医薬祭 統合システムのログインコード';
/** The code that confirms an address a member sets for themselves (2026-12-01); also a sign-in mail for restricted.ts. */
export const CONFIRM_CODE_SUBJECT = '医薬祭 統合システムのメールアドレスの確認コード';

export function loginCodeText(code: string, minutes: number): string {
  return [
    '医薬祭 統合システムのログインコードです。',
    '',
    `ログインコード: ${code}`,
    '',
    `このコードは ${minutes} 分間、ログインを始めたブラウザでだけ使えます。`,
    'コードはだれにも教えないでください。委員会からコードを聞くことはありません。',
    '',
    '心当たりがないときは、このメールを捨ててください。パスワードは変わらず、だれもログインしていません。',
    '何度も届くときは、委員会のシステム担当に知らせてください。',
  ].join('\n');
}

export function confirmCodeText(code: string, minutes: number): string {
  return [
    '医薬祭 統合システムで、このアドレスをログイン用のメールアドレスにする手続きがありました。',
    '',
    `確認コード: ${code}`,
    '',
    `このコードを、手続きを始めた画面に ${minutes} 分以内に入れると、このアドレスでログインできるようになります。`,
    'コードはだれにも教えないでください。委員会からコードを聞くことはありません。',
    '',
    '心当たりがないときは、このメールを捨ててください。コードを入れなければ何も変わりません。',
  ].join('\n');
}

/** Sends codes from `from` (a committee mailbox the server sends from) to the registered address. */
export function emailCodeSender(options: { transport: MailTransport; from: { name: string; address: string }; now?: () => Date }): EmailCodeSender {
  const now = options.now ?? (() => new Date());
  return async ({ to, code, minutes, purpose }) => {
    const raw = buildRawMail({
      from: { name: options.from.name, address: options.from.address },
      to: [{ name: null, address: to }],
      cc: [],
      subject: purpose === 'confirm' ? CONFIRM_CODE_SUBJECT : LOGIN_CODE_SUBJECT,
      text: purpose === 'confirm' ? confirmCodeText(code, minutes) : loginCodeText(code, minutes),
      messageId: newMessageId(options.from.address),
      inReplyTo: null,
      references: [],
      date: now(),
      attachments: [],
      extraHeaders: [{ name: LOGIN_CODE_HEADER, value: '1' }],
    });
    await options.transport.send({ from: options.from.address, to: [to] }, raw);
  };
}
