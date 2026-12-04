import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { cleanText, type AssistantJob, type AssistantMeta } from '../../shared/assistant';
import { composeMailRequest, MAIL_LIMITS, MAIL_RELATIONS, splitMailDraft, type MailRelation } from '../../shared/mailDraft';
import type { BotReplyRequest } from '../../shared/mailHandoff';
import { api, toFailure, type ApiFailure } from '../api';
import { BotText } from './bot/BotText';
import { ErrorLine, operationFor, settleOperation, type OperationSlots } from './bot/common';
import { JobPanel } from './bot/JobPanel';
import { useJobPoll } from './bot/useJobPoll';

const MODEL_FALLBACK = { id: 'auto', label: '自動' };
type Field = 'to' | 'purpose' | 'received';

/** 相手 as first written: the name of the person answered, or the names typed in 宛先 (never an address). */
function firstTo(reply: BotReplyRequest | null, toNames: string[]): string {
  if (reply) return reply.to.includes('@') ? '' : reply.to;
  return toNames
    .filter((n) => n !== '（名前なし）')
    .join('、')
    .slice(0, MAIL_LIMITS.toMax);
}

/**
 * The Bot's mail draft, asked for in the compose form (2026-12-03; before, on the Bot tab's メール screen).
 * 相手 and 要件 (and for a reply, the message answered) go to the Bot as the same /doc job as Discord's /mail
 * (shared/mailDraft.ts), so the Bot tab still lists every draft. A finished draft is put into 件名 and 本文 only
 * when the person presses the button (the form then says so above 件名, with 元に戻す). It sits above the compose
 * form and stays while what will be sent is checked; Enter in 相手 asks for the draft.
 */
export function MailDraftAsk({
  meta,
  metaLoading,
  reply,
  toNames,
  sender,
  startOpen,
  onUse,
  idPrefix = 'compose-bot',
}: {
  meta: AssistantMeta | null;
  metaLoading: boolean;
  /** A reply: the message answered (its text goes to the Bot with the request). */
  reply: BotReplyRequest | null;
  /** The names typed in 宛先, for 相手 when the panel is opened. */
  toNames: string[];
  /** For the Bot's 名乗り (the signature is the committee's anyway). */
  sender: string;
  /** Opened from 「Bot に返信の草案を頼む」: open, with the focus on 要件. */
  startOpen: boolean;
  onUse: (draft: { subject: string; body: string }) => void;
  /** The start of the panel's ids (the compose window and a reply in a thread can be open at once). */
  idPrefix?: string;
}) {
  const [open, setOpen] = useState(startOpen);
  const [to, setTo] = useState(() => (startOpen ? firstTo(reply, toNames) : ''));
  const [purpose, setPurpose] = useState('');
  const [received, setReceived] = useState(reply?.received ?? '');
  const [relation, setRelation] = useState<'' | MailRelation>('');
  const [useSources, setUseSources] = useState(true);
  const [model, setModel] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [formMessage, setFormMessage] = useState<{ field: Field; text: string } | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const slots = useRef<OperationSlots>({});
  const toField = useRef<HTMLInputElement>(null);
  const purposeField = useRef<HTMLTextAreaElement>(null);
  const receivedField = useRef<HTMLTextAreaElement>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const poll = useJobPoll(jobId);
  const titleId = useId();
  const enabled = !!meta?.features.doc;

  useEffect(() => {
    if (startOpen && enabled) purposeField.current?.focus();
  }, [startOpen, enabled]);

  if (!enabled) {
    // Asked for from the thread while the Bot cannot make documents: say so where the panel would be.
    if (!startOpen || metaLoading) return null;
    return (
      <p className="status warning" role="status" data-testid="compose-bot-off">
        Bot がいま文書を作れないため、草案は頼めません。返信はこのまま書いて送れます。
      </p>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        className="quiet compose-bot-toggle"
        aria-expanded={false}
        onClick={() => {
          const first = to || firstTo(reply, toNames);
          setOpen(true);
          setTo(first);
          requestAnimationFrame(() => (first ? purposeField : toField).current?.focus());
        }}
        data-testid="compose-bot-open"
      >
        ＋ Bot に草案を頼む
      </button>
    );
  }

  const content = composeMailRequest({ to, purpose, sender, relation: relation || null, received });
  const share = meta?.shareChannel ? `Discord の #${meta.shareChannel.name} にも投稿され、` : '';
  const docModels = meta?.models.filter((m) => m.doc) ?? [];

  function refuse(field: Field, text: string) {
    setFormMessage({ field, text });
    if (field === 'received' && details.current) details.current.open = true;
    ({ to: toField, purpose: purposeField, received: receivedField })[field].current?.focus();
  }

  async function ask() {
    if (busy) return;
    const toText = cleanText(to);
    const purposeText = cleanText(purpose);
    const receivedText = cleanText(received);
    if (!toText) return refuse('to', '相手を入力してください。');
    if (!purposeText) return refuse('purpose', '要件を入力してください。');
    if (purposeText.length > MAIL_LIMITS.purposeMax) return refuse('purpose', `要件は ${MAIL_LIMITS.purposeMax} 字までです。短くしてから頼んでください。`);
    if (receivedText.length > MAIL_LIMITS.receivedMax) return refuse('received', `返信先のメール本文は ${MAIL_LIMITS.receivedMax} 字までです。質問や依頼の部分だけを残してください。`);
    setFormMessage(null);
    setError(null);
    const request = composeMailRequest({ to: toText, purpose: purposeText, sender, relation: relation || null, received: receivedText });
    const input = { docType: 'mail', content: request, format: 'txt', useSources, model };
    const clientOperationId = operationFor(slots.current, 'draft', JSON.stringify({ kind: 'doc', input }));
    setBusy(true);
    try {
      const answer = await api<{ job: AssistantJob }>('POST', '/api/assistant/jobs', { clientOperationId, kind: 'doc', input });
      slots.current.draft = null;
      setJobId(answer.job.id);
      setAsked(content);
    } catch (err) {
      settleOperation(slots.current, 'draft', err);
      setError(toFailure(err));
    } finally {
      setBusy(false);
    }
  }

  const enterAsks = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void ask();
  };
  const errorId = (field: Field) => `${idPrefix}-${field}-error`;
  const invalid = (field: Field) => (formMessage?.field === field ? { 'aria-invalid': true as const } : {});
  const describedBy = (field: Field, hint: string) => (formMessage?.field === field ? `${hint} ${errorId(field)}` : hint);
  const message = (field: Field) =>
    formMessage?.field === field ? (
      <p className="field-error" role="alert" id={errorId(field)}>
        {formMessage.text}
      </p>
    ) : null;

  return (
    <section className="compose-bot" aria-labelledby={titleId} data-testid="compose-bot">
      <div className="compose-bot-head">
        <h4 id={titleId}>Bot に草案を頼む</h4>
        <button type="button" className="quiet" onClick={() => setOpen(false)} aria-expanded={true}>
          たたむ
        </button>
      </div>
      <p className="field-hint">
        相手と要件から、Bot（AI）が件名と本文の草案を作ります。Bot に渡るのは相手・要件・あなたの名前{reply ? '・返信先のメール本文（引用を除く）' : ''}
        で、アドレスは渡しません。依頼と草案は{share}Bot タブの「メール」に記録が残ります（委員の誰でも見られます）。
      </p>
      {reply?.cut && (
        <p className="status info" role="status" data-testid="compose-bot-cut">
          届いたメールが長いので、最初の {MAIL_LIMITS.receivedMax} 字だけを渡します。質問や依頼の部分が入っているか、「詳細」で確かめてください。
        </p>
      )}
      <label htmlFor={`${idPrefix}-to`}>相手</label>
      <p className="field-hint" id={`${idPrefix}-to-hint`}>
        宛名になります。例：〇〇レンタル ご担当者様／学務課 ご担当者様
      </p>
      <input
        id={`${idPrefix}-to`}
        ref={toField}
        type="text"
        maxLength={MAIL_LIMITS.toMax}
        value={to}
        onChange={(e) => setTo(e.target.value)}
        onKeyDown={enterAsks}
        aria-describedby={describedBy('to', `${idPrefix}-to-hint`)}
        {...invalid('to')}
        data-testid="compose-bot-to"
      />
      {message('to')}
      <label htmlFor={`${idPrefix}-purpose`}>要件（伝えたいこと・お願いしたいこと）</label>
      <textarea
        id={`${idPrefix}-purpose`}
        ref={purposeField}
        rows={4}
        value={purpose}
        onChange={(e) => setPurpose(e.target.value)}
        aria-describedby={describedBy('purpose', `${idPrefix}-purpose-count`)}
        {...invalid('purpose')}
        data-testid="compose-bot-purpose"
      />
      <p id={`${idPrefix}-purpose-count`} className={`counter ${purpose.length > MAIL_LIMITS.purposeMax ? 'over' : ''}`}>
        {purpose.length}／{MAIL_LIMITS.purposeMax}字
      </p>
      {message('purpose')}
      <details className="bot-details" ref={details} data-testid="compose-bot-details">
        <summary>
          詳細（{reply ? '返信先のメール・' : ''}やりとり・資料・モデル）
          {reply && cleanText(received) && <span className="bot-tag bot-tag-info">返信先のメールあり</span>}
        </summary>
        {reply && (
          <>
            <label htmlFor={`${idPrefix}-received`}>返信先のメール本文</label>
            <p className="field-hint" id={`${idPrefix}-received-hint`}>
              Bot に渡す部分です。関係のない部分は消してかまいません（届いたメールは変わりません）。
            </p>
            <textarea
              id={`${idPrefix}-received`}
              ref={receivedField}
              rows={5}
              value={received}
              onChange={(e) => setReceived(e.target.value)}
              aria-describedby={describedBy('received', `${idPrefix}-received-hint ${idPrefix}-received-count`)}
              {...invalid('received')}
              data-testid="compose-bot-received"
            />
            <p id={`${idPrefix}-received-count`} className={`counter ${received.length > MAIL_LIMITS.receivedMax ? 'over' : ''}`}>
              {received.length}／{MAIL_LIMITS.receivedMax}字
            </p>
            {message('received')}
          </>
        )}
        <label htmlFor={`${idPrefix}-relation`}>相手とのこれまでのやりとり</label>
        <select id={`${idPrefix}-relation`} value={relation} onChange={(e) => setRelation(e.target.value as '' | MailRelation)}>
          <option value="">資料から判断する</option>
          {(Object.keys(MAIL_RELATIONS) as MailRelation[]).map((key) => (
            <option key={key} value={key}>
              {MAIL_RELATIONS[key]}
            </option>
          ))}
        </select>
        <label className="confirm-check plain">
          <input type="checkbox" checked={useSources} onChange={(e) => setUseSources(e.target.checked)} />
          委員会の資料を参照する
        </label>
        <label htmlFor={`${idPrefix}-model`}>モデル</label>
        <select id={`${idPrefix}-model`} value={model} onChange={(e) => setModel(e.target.value)}>
          {(docModels.length > 0 ? docModels : [MODEL_FALLBACK]).map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </details>
      <div className="actions">
        <button type="button" className="secondary" onClick={() => void ask()} disabled={busy} data-testid="compose-bot-ask">
          {busy ? '依頼しています…' : jobId ? 'もう一度作る' : '草案を作る'}
        </button>
      </div>
      {error && <ErrorLine error={error} what="草案の依頼を送る" />}
      {jobId && (
        <JobPanel
          job={poll.job}
          loading={poll.loading}
          error={poll.error}
          title="メールの草案"
          onRetry={poll.reload}
          showFiles={false}
          renderResult={(job) => <DraftResult key={job.id} text={job.result?.text ?? ''} reply={!!reply} onUse={onUse} />}
        />
      )}
      {asked !== null && asked !== content && <p className="hint">依頼したあとで相手か要件などが変わっています。直した内容で作るときは「もう一度作る」を押してください。</p>}
    </section>
  );
}

/** The finished draft and the button that puts it into the form. Null when the text has no 件名 line (shown as text). */
function DraftResult({ text, reply, onUse }: { text: string; reply: boolean; onUse: (draft: { subject: string; body: string }) => void }) {
  const draft = splitMailDraft(text);
  if (!draft) return null;
  return (
    <div className="mail-draft" data-testid="compose-bot-draft">
      {draft.notes && <BotText text={draft.notes} />}
      <div className="mail-part">
        <h3>件名</h3>
        <p className="mail-subject" data-testid="compose-bot-subject">
          {draft.subject}
        </p>
      </div>
      <div className="mail-part">
        <h3>本文</h3>
        <div className="mail-body" data-testid="compose-bot-body">
          {draft.body}
        </div>
      </div>
      <div className="mail-draft-send">
        <button type="button" onClick={() => onUse({ subject: draft.subject, body: draft.body })} data-testid="compose-bot-use">
          件名と本文に入れる
        </button>
        <p className="hint">いまの件名と本文を、この草案に{reply ? '委員会の署名と返信先の引用' : '委員会の署名'}を付けたものに置き換えます（元に戻せます）。</p>
      </div>
    </div>
  );
}
