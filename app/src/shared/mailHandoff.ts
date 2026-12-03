import type { ReceiptView } from './api.js';
import { withoutGroupFooter } from './groupFooter.js';
import { MAIL_LIMITS } from './mailDraft.js';

// Mail drafts by the Bot (2026-12-03: asked for in the mailbox's compose form, no longer on the Bot tab):
// - the message to answer fills the draft form beside the reply. The Bot gets it only when the person presses
//   草案を作る there (as when the text is pasted by hand).
// - the Bot tab keeps the record of the drafts; a finished one opens the mailbox's compose form as new mail.
// Both are held by the app in memory only (never in browser storage, so no mail text stays on the device).

/** The message to answer, for the draft form. */
export interface BotReplyRequest {
  receiptId: string;
  threadId: string;
  subject: string;
  /** For the draft form's 相手 field. */
  to: string;
  /** The message text without quoted lines, cut to the Bot's limit. */
  received: string;
  /** The text was longer than the Bot's limit and was cut. */
  cut: boolean;
}

/** Bot tab → mailbox: a draft from the record, written as new mail. */
export interface DraftToSend {
  subject: string;
  body: string;
}

/** What the Bot tab's mail screen gets from the app (App holds the state). */
export interface MailBotLink {
  /** Null while it is not known yet whether this person can send from the mailbox. */
  canSend: boolean | null;
  /** Opens the mailbox's compose form with a draft (the record's 「この草案でメールを作る」). */
  onUseDraft: (draft: DraftToSend) => void;
  /** Opens an empty compose form, where the draft is asked for. */
  onCompose: () => void;
}

export function botReplyRequest(receipt: ReceiptView): BotReplyRequest {
  const text = withoutGroupFooter(receipt.text)
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const cut = text.length > MAIL_LIMITS.receivedMax;
  const name = receipt.from.name?.trim();
  return {
    receiptId: receipt.receiptId,
    threadId: receipt.threadId,
    subject: receipt.subject,
    to: (name ? `${name} 様` : receipt.from.address).slice(0, MAIL_LIMITS.toMax),
    received: cut ? text.slice(0, MAIL_LIMITS.receivedMax) : text,
    cut,
  };
}
