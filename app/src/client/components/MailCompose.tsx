import { useEffect, useRef, useState } from 'react';
import { MAIL_LIMITS } from '../../shared/mailDraft';
import type { BotReplyRequest } from '../../shared/mailHandoff';
import {
  MAIL_APPROVAL_NOTE_MAX,
  MAIL_ATTACHMENTS_MAX,
  MAIL_BODY_MAX,
  MAIL_SUBJECT_MAX,
  parseRecipient,
  SEND_UNKNOWN,
  splitRecipients,
  type MailApprovalDetail,
  type MailApprovalSubmitRequest,
  type MailSendOptions,
  type MailSendRequest,
  type MailSendResponse,
} from '../../shared/mailbox';
import { isDueDate, japaneseDay, jstDay, replyDueSentence } from '../../shared/mailDue';
import { screenMail, type ScreenFinding } from '../../shared/mailScreen';
import { apiForm, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { loadAssistantMeta } from './BotReview';
import { MailDraftAsk } from './MailDraftAsk';
import { MailReview } from './MailReview';
import { signature, withBotDraft, type ComposeDraft, type ComposeMode } from './mailDrafts.js';
import { RecipientInput } from './RecipientInput';

// Writing and sending mail from a committee address (2026-10-26): a reply, a reply to all, or new mail.
// Write → check what will be sent (with a confirmation tick) → send once. The browser makes one token per
// message, so pressing again after a lost answer never sends it twice. Mail also goes as BCC to the archive.
// A reply-to address other than From can be given. The first text of the form is made in mailDrafts.ts.
// Approval before sending (2026-11-11): from a mailbox where this person's mail needs an approval, the same form
// asks a reviewer instead of sending ("承認を依頼する"); a returned mail opens here again with its files (`resubmit`).
// The Bot's mail draft is asked for here (2026-12-03; before, on the Bot tab): MailDraftAsk, above the form.

function fmtSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface Checked {
  to: string[];
  cc: string[];
  bcc: string[];
  /** Null when none is needed (empty, or From itself). */
  replyTo: string | null;
  /** The body as it will be sent: with the reply deadline sentence when it is asked for. */
  body: string;
  /** The reply deadline (YYYY-MM-DD), or null: the sent message then waits for the reply (2026-11-03). */
  replyDue: string | null;
}

/** The deadline sentence goes at the end of what the sender wrote: before the signature when there is one. */
export function withDueSentence(options: MailSendOptions, mailboxId: string, body: string, sentence: string): string {
  const sig = signature(options, mailboxId);
  if (body.includes(sig)) return body.replace(sig, () => `${sentence}\n\n${sig}`);
  return `${body.replace(/\s+$/, '')}\n\n${sentence}`;
}

const TITLES: Record<ComposeMode, string> = { new: '新しいメール', reply: '返信', replyAll: '全員に返信' };

/** A returned request opened in the form again: what it was, and the files kept with it. */
export interface ComposeResubmit {
  id: string;
  version: number;
  note: string;
  returnComment: string | null;
  attachments: { idx: number; filename: string; size: number }[];
}

/** The form of a returned request, to change and ask again. */
export function resubmitDraft(detail: MailApprovalDetail): { initial: ComposeDraft; resubmit: ComposeResubmit; mode: ComposeMode; replyDue: string; markDone: boolean } {
  const m = detail.message;
  return {
    initial: { mailboxId: detail.mailbox.id, to: m.to.join(', '), cc: m.cc.join(', '), bcc: m.bcc.join(', '), subject: m.subject, body: m.body, replyToReceiptId: m.replyToReceiptId, replyTo: m.replyTo ?? '' },
    resubmit: { id: detail.id, version: detail.version, note: detail.note, returnComment: detail.returnComment, attachments: detail.attachments },
    mode: m.replyToReceiptId ? 'reply' : 'new',
    replyDue: m.replyDue ?? '',
    markDone: m.markThreadDone,
  };
}

/** The line shown after an approval was asked for. */
export const SUBMITTED_NOTE = '承認を依頼しました。校閲者が承認すると送信されます。状況は「承認待ち」で確かめられます。';

/** The line shown after a send: that it went, and whether its reply deadline was kept (the thread and the app use it). */
export function sentNoteText(result: MailSendResponse): string {
  const base = result.threadDone ? '送信しました。スレッドを「完了」にしました。' : '送信しました。';
  const waitNote = result.replyWait === 'set' ? ' 返事待ちとして記録しました。' : result.replyWait === 'failed' ? ' ただし回答期限は保存できませんでした。下の「期限」から付け直してください。' : '';
  return base + waitNote;
}

export { newDraft, replyDraft, signature, type ComposeDraft, type ComposeMode } from './mailDrafts.js';

/** What the form holds now, for the compose window's draft (2026-12-04): files by name and size only. */
export interface ComposeSnapshot {
  draft: ComposeDraft;
  replyDue: string;
  dueSentence: boolean;
  note: string;
  files: { filename: string; size: number }[];
}

export function MailCompose({
  options,
  initial,
  mode,
  onSent,
  onSubmitted,
  onCancel,
  resubmit,
  initialReplyDue = '',
  initialMarkDone,
  botDraft,
  idPrefix = 'compose',
  clientToken,
  initialDueSentence,
  initialNote,
  onSnapshot,
  inWindow = false,
  cancelLabel = 'やめる',
}: {
  options: MailSendOptions;
  initial: ComposeDraft;
  mode: ComposeMode;
  onSent: (result: MailSendResponse) => void;
  /** An approval was asked for (the From mailbox needs one for this person). */
  onSubmitted?: (detail: MailApprovalDetail) => void;
  onCancel: () => void;
  /** A returned request, changed and asked again. */
  resubmit?: ComposeResubmit;
  initialReplyDue?: string;
  initialMarkDone?: boolean;
  /** Offers the Bot's draft (not for a returned request): for a reply, the message answered; startOpen when asked for from the thread. */
  botDraft?: { reply: BotReplyRequest | null; startOpen?: boolean };
  /** The start of the form's ids: the compose window and a reply in a thread can be open at once (2026-12-04). */
  idPrefix?: string;
  /** The send token kept with a draft, so a mail sent again from its draft is never sent twice. */
  clientToken?: string;
  initialDueSentence?: boolean;
  initialNote?: string;
  /** Called with what the form holds whenever it changes (the compose window saves it as a draft). */
  onSnapshot?: (snapshot: ComposeSnapshot) => void;
  /** In the compose window: the window's bar has the title and the close button. */
  inWindow?: boolean;
  cancelLabel?: string;
}) {
  const p = idPrefix;
  const [draft, setDraft] = useState<ComposeDraft>(initial);
  // The Bot's state, read once for its two panels (the draft above the form, the proofreading below).
  const metaLoader = useLoader(loadAssistantMeta);
  const meta = metaLoader.data;
  // The subject and the body before a Bot draft was put in, until either is changed by hand.
  const [beforeBot, setBeforeBot] = useState<{ subject: string; body: string } | null>(null);
  const bodyInput = useRef<HTMLTextAreaElement>(null);
  const usedLine = useRef<HTMLParagraphElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  // The files kept from a returned request (by idx), and the words to the reviewer.
  const [kept, setKept] = useState<ComposeResubmit['attachments']>(resubmit?.attachments ?? []);
  const [note, setNote] = useState(resubmit?.note ?? initialNote ?? '');
  const [markDone, setMarkDone] = useState(initialMarkDone ?? mode !== 'new');
  const [preview, setPreview] = useState<Checked | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<'to' | 'cc' | 'bcc' | 'replyTo' | 'subject' | 'body' | 'attachments' | 'replyDue' | 'note', string>>>({});
  // Reply deadline (2026-11-03): only for a From mailbox the sender may edit; the sentence is on by default.
  const [replyDue, setReplyDue] = useState(initialReplyDue);
  // A returned mail already has its deadline sentence in the text.
  const [dueSentence, setDueSentence] = useState(initialDueSentence ?? !resubmit);
  const [message, setMessage] = useState<{ kind: 'error' | 'warning'; text: string } | null>(null);
  const [locked, setLocked] = useState(false);
  // CC, BCC and the reply-to address are folded until asked for, and open from the start when any of them has
  // something (a reply to all brings CC), so the form does not show eight fields at once.
  const [more, setMore] = useState(() => !!(initial.cc.trim() || initial.bcc.trim() || (initial.replyTo ?? '').trim()));
  const ccInput = useRef<HTMLTextAreaElement>(null);
  // One token per message: a second press after a lost answer gets the first result.
  const token = useRef(clientToken ?? crypto.randomUUID().replace(/-/g, ''));
  // The compose window gives a new token when its draft was sent or discarded elsewhere (2026-12-04).
  useEffect(() => {
    if (clientToken) token.current = clientToken;
  }, [clientToken]);
  const sending = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // The compose window keeps what is written as a draft: it hears of every change (its callback is stable).
  useEffect(() => {
    onSnapshot?.({ draft, replyDue, dueSentence, note, files: files.map((f) => ({ filename: f.name, size: f.size })) });
  }, [draft, replyDue, dueSentence, note, files, onSnapshot]);

  const from = options.from.find((f) => f.mailboxId === draft.mailboxId) ?? null;
  // From this mailbox the mail is not sent now: a reviewer approves it first.
  const needsApproval = !!resubmit || (options.approvalMailboxIds?.includes(draft.mailboxId) ?? false);
  const fileCount = kept.length + files.length;
  const size = kept.reduce((n, f) => n + f.size, 0) + files.reduce((n, f) => n + f.size, 0);
  const parsed = (values: string[]) => values.flatMap((v) => parseRecipient(v) ?? []);
  const dueHere = options.dueMailboxIds?.includes(draft.mailboxId) ?? false;
  const today = jstDay(new Date());
  // Checks before sending (fixed rules): shown with what will be sent.
  // A reply to mail a group passed on that goes back to the group itself (2026-11-27).
  const backToGroup = !!preview && !!initial.viaGroupAddress && parsed(preview.to).some((a) => a.address.toLowerCase() === initial.viaGroupAddress);
  const findings: ScreenFinding[] = preview
    ? [
        ...(backToGroup ? [{ level: 'warning' as const, text: `宛先の ${initial.viaGroupAddress} は委員会のグループです。返信元のメールはこのグループを通って届いたもので、ここに送っても相手には届きません。相手のアドレスを宛先に入れてください。` }] : []),
        ...screenMail({ subject: draft.subject, body: preview.body, to: parsed(preview.to), cc: parsed(preview.cc), replyTo: preview.replyTo ? parseRecipient(preview.replyTo) : null, fromAddress: from?.address ?? '', fromName: options.fromName, attachments: fileCount }),
      ]
    : [];
  const warnings = findings.filter((f) => f.level === 'warning').length;
  const toNames = parsed(splitRecipients(draft.to)).map((a) => a.name ?? '（名前なし）');

  function edit<K extends keyof ComposeDraft>(key: K, value: ComposeDraft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
    if (key === 'subject' || key === 'body') setBeforeBot(null);
    // What was checked is no longer what would be sent.
    setPreview(null);
    setConfirmed(false);
  }

  /** A Bot draft into 件名 and 本文 (with the committee's signature, and the quote of a reply); the rest stays. */
  function putBotDraft(bot: { subject: string; body: string }) {
    setBeforeBot((b) => b ?? { subject: draft.subject, body: draft.body });
    setDraft((d) => ({ ...d, ...withBotDraft(options, { mailboxId: d.mailboxId, subject: initial.subject, quote: d.quote }, bot) }));
    setPreview(null);
    setConfirmed(false);
    // Down to what was put in (the line above 件名 says so and offers the way back), the caret at the body's start.
    requestAnimationFrame(() => {
      usedLine.current?.scrollIntoView({ block: 'start' });
      bodyInput.current?.focus({ preventScroll: true });
      bodyInput.current?.setSelectionRange(0, 0);
    });
  }

  function undoBotDraft() {
    if (!beforeBot) return;
    setDraft((d) => ({ ...d, ...beforeBot }));
    setBeforeBot(null);
    setPreview(null);
    setConfirmed(false);
  }

  /** Another From: the signature follows it while it is still the one this form put in. */
  function changeFrom(mailboxId: string) {
    const before = signature(options, draft.mailboxId);
    const body = draft.body.includes(before) ? draft.body.replace(before, signature(options, mailboxId)) : draft.body;
    setDraft((d) => ({ ...d, mailboxId, body }));
    setBeforeBot(null);
    setPreview(null);
    setConfirmed(false);
  }

  /** The deadline or whether its sentence is added: what was checked is no longer what would be sent. */
  function changeDue(value: string | null, sentence: boolean) {
    if (value !== null) setReplyDue(value);
    setDueSentence(sentence);
    setPreview(null);
    setConfirmed(false);
  }

  function addFiles(list: FileList | null) {
    if (!list) return;
    // Copied first: clearing the input below empties the live FileList.
    const picked = Array.from(list);
    setFiles((f) => [...f, ...picked]);
    setPreview(null);
    setConfirmed(false);
    if (fileInput.current) fileInput.current.value = '';
  }

  function check(): Checked | null {
    const next: typeof errors = {};
    const read = (field: 'to' | 'cc' | 'bcc', label: string) => {
      const values = splitRecipients(draft[field]);
      const bad = values.filter((v) => !parseRecipient(v));
      if (bad.length > 0) next[field] = `${label}の「${bad[0]!.slice(0, 60)}」はメールアドレスとして読めません。「名前 <アドレス>」かアドレスだけで書き、複数はカンマか改行で区切ります。`;
      return values;
    };
    const to = read('to', '宛先');
    const cc = read('cc', 'CC');
    const bcc = read('bcc', 'BCC');
    if (to.length === 0 && !next.to) next.to = '宛先を入力してください。';
    const replyText = (draft.replyTo ?? '').trim();
    let replyTo: string | null = null;
    if (replyText) {
      const typed = splitRecipients(replyText);
      const one = typed.length === 1 ? parseRecipient(typed[0]!) : null;
      if (typed.length > 1) next.replyTo = '返信先は 1 件だけ指定できます。';
      else if (!one) next.replyTo = `返信先の「${replyText.slice(0, 60)}」はメールアドレスとして読めません。「名前 <アドレス>」かアドレスだけで書きます。`;
      // From itself needs no Reply-To.
      else if (one.address.toLowerCase() !== (from?.address ?? '').toLowerCase()) replyTo = typed[0]!;
    }
    if (to.length + cc.length + bcc.length > options.maxRecipients) next.to = `宛先・CC・BCC は合わせて ${options.maxRecipients} 件までです。`;
    if (!draft.subject.trim()) next.subject = '件名を入力してください。';
    else if (draft.subject.length > MAIL_SUBJECT_MAX) next.subject = `件名は ${MAIL_SUBJECT_MAX} 文字以内にしてください。`;
    if (fileCount > MAIL_ATTACHMENTS_MAX) next.attachments = `添付ファイルは ${MAIL_ATTACHMENTS_MAX} 個までです。`;
    else if (size > options.maxAttachmentBytes) next.attachments = `添付ファイルは合わせて ${fmtSize(options.maxAttachmentBytes)} までです（いま ${fmtSize(size)}）。`;
    const due = dueHere && replyDue ? replyDue : null;
    if (due && !isDueDate(due)) next.replyDue = '回答期限は、実在する日付で入力してください。';
    else if (due && due < today) next.replyDue = '回答期限は今日以降の日付にしてください。';
    const body = due && dueSentence && isDueDate(due) ? withDueSentence(options, draft.mailboxId, draft.body, replyDueSentence(due, today)) : draft.body;
    if (body.length > MAIL_BODY_MAX) next.body = `本文は ${MAIL_BODY_MAX.toLocaleString('ja-JP')} 文字以内にしてください。`;
    if (needsApproval && note.trim().length > MAIL_APPROVAL_NOTE_MAX) next.note = `校閲者へのひとことは ${MAIL_APPROVAL_NOTE_MAX} 文字以内にしてください。`;
    setErrors(next);
    return Object.keys(next).length === 0 ? { to, cc, bcc, replyTo, body, replyDue: due } : null;
  }

  async function send() {
    if (!preview || !confirmed || !from || sending.current || locked) return;
    sending.current = true;
    setBusy(true);
    setMessage(null);
    const body: MailSendRequest = {
      clientToken: token.current,
      mailboxId: from.mailboxId,
      to: preview.to,
      cc: preview.cc,
      bcc: preview.bcc,
      subject: draft.subject,
      body: preview.body,
      replyToReceiptId: draft.replyToReceiptId,
      markThreadDone: !!draft.replyToReceiptId && markDone,
      replyTo: preview.replyTo,
      replyDue: preview.replyDue,
    };
    const form = new FormData();
    const asked: MailApprovalSubmitRequest = { ...body, note: note.trim(), ...(resubmit ? { expectedVersion: resubmit.version, keepAttachments: kept.map((a) => a.idx) } : {}) };
    form.append('message', JSON.stringify(needsApproval ? asked : body));
    for (const f of files) form.append('attachments', f, f.name);
    try {
      if (needsApproval) {
        const detail = await apiForm<MailApprovalDetail>(resubmit ? `/api/mail/approvals/${resubmit.id}` : '/api/mail/approvals', form, resubmit ? 'PUT' : 'POST');
        onSubmitted?.(detail);
        return;
      }
      const result = await apiForm<MailSendResponse>('/api/mail/send', form);
      onSent(result);
    } catch (err) {
      const failure = toFailure(err);
      const badField = (failure.body?.details as { field?: string } | undefined)?.field;
      if (failure.body?.error === SEND_UNKNOWN) {
        setLocked(true);
        setMessage({ kind: 'warning', text: failure.message });
      } else {
        if (badField) setPreview(null);
        // No answer, or a server error other than a refusal the server explained: it may have been sent.
        const unsure = failure.status === 0 || (failure.status >= 500 && !['send_failed', 'send_unavailable'].includes(failure.body?.error ?? ''));
        const again = needsApproval ? '依頼できたかどうかは、もう一度「承認を依頼する」を押すと確かめられます（二重には出ません）。' : '届いたかどうかは、もう一度「送信する」を押すと確かめられます（二重には送られません）。';
        setMessage({ kind: 'error', text: unsure ? `${failure.message} ${again}` : failure.message });
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const field = (name: keyof typeof errors) => (errors[name] ? { 'aria-invalid': true as const, 'aria-describedby': `${p}-${name}-error` } : {});
  const errorOf = (name: keyof typeof errors) =>
    errors[name] ? (
      <p className="field-error" id={`${p}-${name}-error`}>
        {errors[name]}
      </p>
    ) : null;

  return (
    <section className={`mail-compose ${inWindow ? 'in-window' : ''}`} aria-labelledby={inWindow ? undefined : `${p}-title`} aria-label={inWindow ? (resubmit ? '差し戻されたメールを直す' : TITLES[mode]) : undefined} data-testid="mail-compose">
      <div className="compose-head">
        <div>
          {!inWindow && <h3 id={`${p}-title`}>{resubmit ? '差し戻されたメールを直す' : TITLES[mode]}</h3>}
          <p className="hint compose-sub">
            {needsApproval ? 'この差出人のメールは、校閲者が承認すると委員会のアドレスから送られます（承認されるまでは送られません）。' : '委員会のアドレスから送ります。送ったメールは、差出人の受信箱に「完了」で残ります。'}
          </p>
        </div>
        {!inWindow && (
          <button type="button" className="quiet" onClick={onCancel} disabled={busy}>
            閉じる
          </button>
        )}
      </div>
      {resubmit?.returnComment && (
        <p className="status warning approval-return" role="status" data-testid="compose-return-comment">
          <strong>差し戻しの理由</strong>
          <span className="approval-comment">{resubmit.returnComment}</span>
        </p>
      )}
      {botDraft && !resubmit && (
        // Above the form and kept while what will be sent is checked, so a draft being made is not lost.
        <div hidden={!!preview}>
          <MailDraftAsk
            meta={meta}
            metaLoading={metaLoader.loading}
            reply={botDraft.reply}
            toNames={toNames}
            sender={[options.signature?.title, options.senderName].filter(Boolean).join(' ').slice(0, MAIL_LIMITS.senderMax)}
            startOpen={!!botDraft.startOpen}
            onUse={putBotDraft}
            idPrefix={`${p}-bot`}
          />
        </div>
      )}
      {!preview ? (
        <form
          className="compose-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const checked = check();
            if (checked) {
              setPreview(checked);
              setConfirmed(false);
            }
          }}
        >
          <label htmlFor={`${p}-from`}>差出人</label>
          <select id={`${p}-from`} value={draft.mailboxId} onChange={(e) => changeFrom(e.target.value)} disabled={busy || !!resubmit} data-testid="compose-from">
            {options.from.map((f) => (
              <option key={f.mailboxId} value={f.mailboxId}>
                {f.name}（{f.address}）{options.approvalMailboxIds?.includes(f.mailboxId) ? '・承認が必要' : ''}
              </option>
            ))}
          </select>
          {initial.notice && (
            <p className="status warning" role="status" data-testid="compose-notice">
              {initial.notice}
            </p>
          )}
          <label htmlFor={`${p}-to`}>宛先</label>
          <RecipientInput id={`${p}-to`} rows={1} value={draft.to} onValueChange={(v) => edit('to', v)} {...field('to')} data-testid="compose-to" />
          {errorOf('to')}
          {more ? (
            <>
              <label htmlFor={`${p}-cc`}>CC</label>
              <RecipientInput ref={ccInput} id={`${p}-cc`} rows={1} value={draft.cc} onValueChange={(v) => edit('cc', v)} {...field('cc')} data-testid="compose-cc" />
              {errorOf('cc')}
              <label htmlFor={`${p}-bcc`}>BCC</label>
              <RecipientInput id={`${p}-bcc`} rows={1} value={draft.bcc} onValueChange={(v) => edit('bcc', v)} aria-describedby={`${p}-bcc-hint`} {...field('bcc')} data-testid="compose-bcc" />
              {errorOf('bcc')}
              {options.bcc && (
                <p className="field-hint" id={`${p}-bcc-hint`}>
                  委員会の記録用に {options.bcc} にも BCC で届きます（自動）。
                </p>
              )}
              <label htmlFor={`${p}-reply-to`}>返信先（任意）</label>
              <input
                id={`${p}-reply-to`}
                type="text"
                list={`${p}-reply-to-list`}
                autoComplete="off"
                value={draft.replyTo ?? ''}
                onChange={(e) => edit('replyTo', e.target.value)}
                aria-describedby={`${p}-reply-to-hint`}
                {...field('replyTo')}
                data-testid="compose-reply-to"
              />
              <datalist id={`${p}-reply-to-list`}>
                {options.from
                  .filter((f) => f.mailboxId !== draft.mailboxId)
                  .map((f) => (
                    <option key={f.mailboxId} value={f.address}>
                      {f.name}
                    </option>
                  ))}
              </datalist>
              {errorOf('replyTo')}
              <p className="field-hint" id={`${p}-reply-to-hint`}>
                空欄なら、相手の返信は差出人のアドレスに届きます。別のアドレスで返信を受けたいときだけ、1 件入れます。
              </p>
            </>
          ) : (
            <button
              type="button"
              className="quiet compose-more-toggle"
              aria-expanded={false}
              onClick={() => {
                setMore(true);
                requestAnimationFrame(() => ccInput.current?.focus());
              }}
              data-testid="compose-more"
            >
              ＋ CC・BCC・返信先
            </button>
          )}
          {beforeBot && (
            <p className="status ok compose-bot-used" role="status" ref={usedLine} data-testid="compose-bot-used">
              <span>件名と本文に Bot の草案を入れました。【 】の箇所を埋め、宛先・日時・金額などを確かめてから送ってください。</span>
              <button type="button" className="quiet" onClick={undoBotDraft} data-testid="compose-bot-undo">
                元に戻す
              </button>
            </p>
          )}
          <label htmlFor={`${p}-subject`}>件名</label>
          <input id={`${p}-subject`} type="text" value={draft.subject} maxLength={MAIL_SUBJECT_MAX} onChange={(e) => edit('subject', e.target.value)} {...field('subject')} data-testid="compose-subject" />
          {errorOf('subject')}
          <label htmlFor={`${p}-body`}>本文</label>
          <textarea id={`${p}-body`} className="compose-body" ref={bodyInput} rows={14} value={draft.body} onChange={(e) => edit('body', e.target.value)} {...field('body')} data-testid="compose-body" />
          {errorOf('body')}
          <div className="compose-files">
            <span className="compose-files-label">添付ファイル</span>
            {fileCount > 0 && (
              <ul>
                {kept.map((a) => (
                  <li key={`kept-${a.idx}`}>
                    <span className="compose-file-name">{a.filename}</span> <span className="hint">{fmtSize(a.size)}・前回の添付</span>
                    <button
                      type="button"
                      className="quiet"
                      aria-label={`${a.filename} を外す`}
                      onClick={() => {
                        setKept((all) => all.filter((k) => k.idx !== a.idx));
                        setPreview(null);
                      }}
                    >
                      外す
                    </button>
                  </li>
                ))}
                {files.map((f, i) => (
                  <li key={`${f.name}-${i}`}>
                    <span className="compose-file-name">{f.name}</span> <span className="hint">{fmtSize(f.size)}</span>
                    <button
                      type="button"
                      className="quiet"
                      aria-label={`${f.name} を外す`}
                      onClick={() => {
                        setFiles((all) => all.filter((_, j) => j !== i));
                        setPreview(null);
                      }}
                    >
                      外す
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <label className="button secondary compose-file-button">
              ファイルを選ぶ
              <input ref={fileInput} type="file" multiple className="sr-only" onChange={(e) => addFiles(e.target.files)} data-testid="compose-files" />
            </label>
            <p className="hint">
              {MAIL_ATTACHMENTS_MAX} 個・合わせて {fmtSize(options.maxAttachmentBytes)} まで{fileCount > 0 ? `（いま ${fileCount} 個・${fmtSize(size)}）` : ''}
            </p>
            {errorOf('attachments')}
          </div>
          {dueHere && (
            <div className="compose-due">
              <label htmlFor={`${p}-reply-due`}>回答期限（任意）</label>
              <input id={`${p}-reply-due`} type="date" min={today} value={replyDue} onChange={(e) => changeDue(e.target.value, dueSentence)} disabled={busy} {...field('replyDue')} data-testid="compose-reply-due" />
              <p className="hint">期限を入れると、送ったスレッドは「返事待ち」になり、相手の返信が届くまで期限の一覧に出ます。</p>
              {replyDue && isDueDate(replyDue) && (
                <label className="confirm-check plain">
                  <input type="checkbox" checked={dueSentence} onChange={(e) => changeDue(null, e.target.checked)} disabled={busy} />
                  本文の末尾に「{replyDueSentence(replyDue, today)}」を入れる
                </label>
              )}
              {errorOf('replyDue')}
            </div>
          )}
          {draft.replyToReceiptId && (
            <label className="confirm-check plain">
              <input type="checkbox" checked={markDone} onChange={(e) => setMarkDone(e.target.checked)} />
              送ったら、このスレッドを「完了」にする
            </label>
          )}
          {needsApproval && (
            <>
              <label htmlFor={`${p}-note`}>校閲者へのひとこと（任意）</label>
              <textarea
                id={`${p}-note`}
                rows={2}
                value={note}
                maxLength={MAIL_APPROVAL_NOTE_MAX}
                onChange={(e) => {
                  setNote(e.target.value);
                  setPreview(null);
                  setConfirmed(false);
                }}
                aria-describedby={`${p}-note-hint`}
                {...field('note')}
                data-testid="compose-note"
              />
              {errorOf('note')}
              <p className="field-hint" id={`${p}-note-hint`}>
                見てほしい所や急ぎの事情があれば書きます。相手には送られません。
              </p>
            </>
          )}
          <div className="actions">
            <button type="submit" data-testid="compose-check">
              {needsApproval ? '依頼内容を確認' : '送信内容を確認'}
            </button>
            <button type="button" className="secondary" onClick={onCancel} data-testid="compose-cancel">
              {cancelLabel}
            </button>
          </div>
        </form>
      ) : (
        <div className="compose-preview" data-testid="compose-preview">
          <h4>{needsApproval ? '依頼内容の確認' : '送信内容の確認'}</h4>
          <dl>
            <dt>差出人</dt>
            <dd>
              {options.fromName} &lt;{from?.address}&gt;
            </dd>
            {preview.replyTo && (
              <>
                <dt>返信先</dt>
                <dd data-testid="preview-reply-to">
                  {preview.replyTo} <span className="hint">（相手の返信はこのアドレスに届きます）</span>
                </dd>
              </>
            )}
            <dt>宛先</dt>
            <dd data-testid="preview-to">{preview.to.join('、')}</dd>
            {preview.cc.length > 0 && (
              <>
                <dt>CC</dt>
                <dd>{preview.cc.join('、')}</dd>
              </>
            )}
            {(preview.bcc.length > 0 || options.bcc) && (
              <>
                <dt>BCC</dt>
                <dd>
                  {preview.bcc.join('、')}
                  {preview.bcc.length > 0 && options.bcc ? '、' : ''}
                  {options.bcc && <span className="hint">{options.bcc}（記録用・自動）</span>}
                </dd>
              </>
            )}
            <dt>件名</dt>
            <dd data-testid="preview-subject">{draft.subject}</dd>
            {fileCount > 0 && (
              <>
                <dt>添付</dt>
                <dd>{[...kept.map((a) => `${a.filename}（${fmtSize(a.size)}）`), ...files.map((f) => `${f.name}（${fmtSize(f.size)}）`)].join('、')}</dd>
              </>
            )}
            {preview.replyDue && (
              <>
                <dt>回答期限</dt>
                <dd data-testid="preview-reply-due">
                  {japaneseDay(preview.replyDue, today)}まで <span className="hint">（送ったあと、このスレッドは「返事待ち」になります）</span>
                </dd>
              </>
            )}
          </dl>
          {!dueHere && replyDue.trim() !== '' && (
            <p className="status warning" role="status" data-testid="preview-due-unavailable">
              この受信箱では回答期限を付けられないため、期限は付きません。
            </p>
          )}
          <pre className="mail-text compose-preview-body" data-testid="preview-body">
            {preview.body}
          </pre>
          {draft.replyToReceiptId && markDone && <p className="hint">送ったあと、このスレッドを「完了」にします。</p>}
          {needsApproval && note.trim() && (
            <p className="hint approval-note" data-testid="preview-note">
              校閲者へのひとこと：{note.trim()}
            </p>
          )}
          <section className="compose-screen" aria-labelledby={`${p}-screen-title`} data-testid="compose-screen">
            <h5 id={`${p}-screen-title`}>送信前のチェック</h5>
            {findings.length === 0 ? (
              <p className="status ok">署名・宛名・書きかけ・添付・日付と曜日・宛先で、気になる点は見つかりませんでした。</p>
            ) : (
              <ul>
                {findings.map((f) => (
                  <li key={f.text} className={`screen-${f.level}`}>
                    <strong>{f.level === 'warning' ? '注意' : '参考'}</strong> {f.text}
                  </li>
                ))}
              </ul>
            )}
            {warnings > 0 && <p className="hint">直すときは「編集に戻る」。このままで良ければ、確かめたうえで送れます。</p>}
          </section>
          <label className="confirm-check">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={busy || locked} data-testid="compose-confirm" />
            {warnings > 0 ? `注意 ${warnings} 件を確かめたうえで、` : ''}
            {needsApproval ? 'この宛先と内容で、承認を依頼します（校閲者が承認すると送られます）' : 'この宛先と内容で、委員会のアドレスから送ります'}
          </label>
          <div className="actions">
            <button type="button" onClick={() => void send()} disabled={!confirmed || busy || locked} data-testid="compose-send">
              {needsApproval ? (busy ? '依頼しています…' : '承認を依頼する') : busy ? '送信しています…' : '送信する'}
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setPreview(null)}>
              編集に戻る
            </button>
          </div>
        </div>
      )}
      {message && (
        <p className={`status ${message.kind}`} role="alert" data-testid="compose-message">
          {message.text}
        </p>
      )}
      <MailReview subject={draft.subject} body={draft.body} toNames={toNames} fromName={options.fromName} meta={meta} />
    </section>
  );
}
