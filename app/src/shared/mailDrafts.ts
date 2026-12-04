import { MAIL_APPROVAL_NOTE_MAX, MAIL_BODY_MAX, MAIL_SUBJECT_MAX } from './mailbox.js';

// Drafts of mail (2026-12-04): what a person was writing in the compose window, kept on the server so it is there
// again on another device, after a reload, or after the window was closed. Only the person who wrote it reads it.
// The text fields are kept as typed (the recipients are checked only when the mail is checked before sending).
// Files are not kept: a draft remembers their names and sizes so the screen can say what to attach again.
// clientToken is the send token of the mail (MailSender never sends a token twice), kept so a mail whose send was
// not answered cannot go twice when it is sent again from its draft.

export const MAIL_DRAFTS_MAX = 100;
/** One recipients field (宛先・CC・BCC・返信先) as typed. */
export const MAIL_DRAFT_RECIPIENTS_MAX = 20_000;
export const MAIL_DRAFT_ATTACHMENT_NAMES_MAX = 10;
export const MAIL_DRAFT_ID_PATTERN = /^md_[0-9a-f]{16}$/;
/** The same shape the send and the approval routes take. */
export const MAIL_DRAFT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
export { MAIL_APPROVAL_NOTE_MAX as MAIL_DRAFT_NOTE_MAX, MAIL_BODY_MAX as MAIL_DRAFT_BODY_MAX, MAIL_SUBJECT_MAX as MAIL_DRAFT_SUBJECT_MAX };

export interface MailDraftContent {
  /** The From mailbox chosen when it was saved. */
  mailboxId: string;
  to: string;
  cc: string;
  bcc: string;
  replyTo: string;
  subject: string;
  body: string;
  /** The reply deadline as typed (YYYY-MM-DD or empty) and whether its sentence goes into the body. */
  replyDue: string;
  dueSentence: boolean;
  /** The words to the reviewer, for a mailbox where the mail waits for an approval. */
  note: string;
  clientToken: string;
  /** Files that were attached when it was saved (names and sizes only; the files themselves are not kept). */
  attachments: { filename: string; size: number }[];
}

export interface MailDraftView {
  id: string;
  version: number;
  content: MailDraftContent;
  createdAt: string;
  updatedAt: string;
}

export interface MailDraftSummary {
  id: string;
  version: number;
  mailboxId: string;
  /** The From mailbox's name, or null when the mailbox is no longer one of the committee's. */
  mailboxName: string | null;
  to: string;
  subject: string;
  /** The start of the body, on one line. */
  snippet: string;
  attachments: number;
  updatedAt: string;
}

export interface MailDraftsResponse {
  drafts: MailDraftSummary[];
  max: number;
}

/** POST /api/mail/drafts (a new draft) and PUT /api/mail/drafts/:id (expectedVersion: the version the screen saved last). */
export interface MailDraftSaveRequest {
  expectedVersion?: number;
  content: MailDraftContent;
}

/** 409 on PUT: someone (another tab or device) saved the draft after this screen did; details.version is the newer one. */
export const MAIL_DRAFT_CHANGED = 'conflict';

/** The start of a body on one line, for the drafts list. */
export function draftSnippet(body: string, max = 100): string {
  const line = body.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
