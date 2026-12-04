import { useCallback, useEffect, useState } from 'react';
import { REAUTH_REQUIRED } from '../../shared/mailbox';
import type { MailDraftsResponse, MailDraftSummary, MailDraftView } from '../../shared/mailDrafts';
import { api, fmtListDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';

// 下書き (2026-12-04): the person's own drafts, newest first. Choosing one opens it in the compose window (the
// detail column is left as it is, so the mail being answered stays beside it).

function DraftRow({ item, current, onOpen, onDiscard }: { item: MailDraftSummary; current: boolean; onOpen: () => void; onDiscard: () => void }) {
  return (
    <li className={`row thread-row draft-row ${current ? 'selected' : ''}`} data-draft-id={item.id}>
      <button type="button" className={`row-open thread ${current ? 'selected' : ''}`} aria-current={current ? 'true' : undefined} onClick={onOpen}>
        <span className="row-line">
          <span className="subject" title={item.subject}>
            {item.subject.trim() || '（件名なし）'}
          </span>
          <span className="date">{fmtListDate(item.updatedAt)}</span>
        </span>
        <span className="row-meta">
          <span className="senders" title={item.to}>
            {item.to.trim() ? `宛先: ${item.to.replace(/\s*[\n,、]\s*/g, '、')}` : '宛先なし'}
          </span>
          {item.mailboxName && <span className="mailbox-names">{item.mailboxName}</span>}
          {item.attachments > 0 && <span>添付 {item.attachments}（付け直しが必要）</span>}
        </span>
        {item.snippet && <span className="snippet">{item.snippet}</span>}
      </button>
      <div className="row-foot draft-foot">
        <button type="button" className="quiet" onClick={onDiscard} aria-label={`下書き「${item.subject.trim() || '件名なし'}」を破棄`}>
          破棄
        </button>
      </div>
    </li>
  );
}

export function MailDraftList(props: { refresh: number; currentId: string | null; onOpen: (id: string) => void; onDiscarded: (id: string) => void; onBack: () => void; onReauthRequired?: () => void }) {
  const { refresh, onReauthRequired } = props;
  const [tick, setTick] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  // The draft just discarded, for 元に戻す (no question before discarding).
  const [gone, setGone] = useState<MailDraftView | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void tick;
      return api<MailDraftsResponse>('GET', '/api/mail/drafts', undefined, signal);
    },
    [refresh, tick],
  );
  const list = useLoader(load);
  const reauth = list.error?.body?.error === REAUTH_REQUIRED;
  useEffect(() => {
    if (reauth) onReauthRequired?.();
  }, [reauth, onReauthRequired]);

  async function discard(item: MailDraftSummary) {
    setProblem(null);
    setGone(null);
    try {
      // Read first, so 元に戻す can keep it again.
      const full = await api<MailDraftView>('GET', `/api/mail/drafts/${item.id}`);
      await api('DELETE', `/api/mail/drafts/${item.id}`);
      setGone(full);
    } catch (err) {
      const failure = toFailure(err);
      if (failure.status !== 404) {
        setProblem(`破棄できませんでした。${failure.message}`);
        return;
      }
    }
    props.onDiscarded(item.id);
    setTick((n) => n + 1);
  }

  async function undo() {
    if (!gone) return;
    setProblem(null);
    try {
      await api<MailDraftView>('POST', '/api/mail/drafts', { content: gone.content });
      setGone(null);
      setTick((n) => n + 1);
    } catch (err) {
      setProblem(`元に戻せませんでした。${toFailure(err).message}`);
    }
  }

  const data = list.data;
  return (
    <div className="thread-list draft-list" data-testid="draft-list">
      <button type="button" className="quiet sent-back" onClick={props.onBack}>
        ← 受信箱の一覧へ
      </button>
      <header className="pane-head">
        <div className="pane-title">
          <h2>下書き</h2>
          <span className="pane-sub">書きかけのメール（自分だけに見えます）。選ぶと右下の窓で続きを書けます。</span>
        </div>
      </header>
      {problem && (
        <p className="status error" role="alert">
          {problem}
        </p>
      )}
      {gone && (
        <p className="status ok draft-gone" role="status" data-testid="draft-gone">
          <span>下書き「{gone.content.subject.trim() || '件名なし'}」を破棄しました。</span>
          <button type="button" className="quiet" onClick={() => void undo()}>
            元に戻す
          </button>
        </p>
      )}
      {list.error?.status === 404 ? (
        <p className="empty">このサーバーでは下書きを使えません。</p>
      ) : (
        <LoadStatus loader={list} what="下書きの一覧" />
      )}
      {data && (
        <>
          <div className="list-bar">
            <p className="count" data-testid="draft-count">
              {data.drafts.length} 件（{data.max} 件まで）
            </p>
          </div>
          {data.drafts.length === 0 ? (
            <p className="empty" data-testid="draft-empty">
              下書きはありません。書いているメールは、閉じたときや書いている途中に、自動でここに残ります。
            </p>
          ) : (
            <ul className="rows-list threads">
              {data.drafts.map((d) => (
                <DraftRow key={d.id} item={d} current={props.currentId === d.id} onOpen={() => props.onOpen(d.id)} onDiscard={() => void discard(d)} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
