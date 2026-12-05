import { useCallback, useState } from 'react';
import { FILEBOX_KIND_LABELS, type FileboxItemView, type FileboxList, type FileboxTarget } from '../../../../shared/books-filebox';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import { fileUrl, isPdf, summaryOf, Thumb } from './parts';

// 証憑から選ぶ (2026-12-05, after freee's 取引の登録 «ファイルボックスから選択»): in 帳簿's 記帳する, one file of 証憑 not
// yet dealt with (未処理) is chosen; the form fills the fields not touched yet from it, and the file is attached once
// the journal or transaction is saved. The list is read only when the person opens it; choosing writes nothing.

/** What an entry form reports after its save (帳簿's 記帳する): the files sent, and the file of 証憑 chosen. */
export interface AfterSave {
  sent: number;
  error: string | null;
  picked: { item: FileboxItemView; error: string | null } | null;
}

/** What the form may take from a file: only what it has. */
export function fieldsOf(item: FileboxItemView): { date: string | null; amountYen: number | null; partner: string; memo: string } {
  return { date: item.docDate, amountYen: item.amountYen, partner: item.partner, memo: item.memo || (item.kind ? FILEBOX_KIND_LABELS[item.kind] : '') };
}

/** After the entry is saved: the chosen file attached to it. Null when it was; the reason when it was not. */
export async function attachPicked(item: FileboxItemView, target: FileboxTarget): Promise<string | null> {
  try {
    await api('POST', `/api/books/filebox/${encodeURIComponent(item.id)}/attach`, { expectedVersion: item.version, target });
    return null;
  } catch (err) {
    return failureOf(err).message;
  }
}

/** What was put on the saved entry, in words (nothing when nothing was chosen). */
export function savedWords(after: AfterSave | undefined): string {
  if (!after) return '';
  const parts = [after.sent > 0 ? `領収書 ${after.sent} 枚` : null, after.picked && !after.picked.error ? `証憑 No.${after.picked.item.no}` : null].filter(Boolean);
  return parts.length > 0 ? `${parts.join('と')}を付けました。` : '';
}

/** What could not be put on it, with where to do it instead (null: all was). */
export function afterError(after: AfterSave | undefined, thing: '仕訳' | '取引'): string | null {
  if (!after) return null;
  const lines = [
    after.error ? `領収書の一部を付けられませんでした（${after.error}）。開いた${thing}の「領収書」から付け直してください。` : null,
    after.picked?.error ? attachFailed(after.picked.item, after.picked.error, thing) : null,
  ].filter((l): l is string => l !== null);
  return lines.length > 0 ? lines.join(' ') : null;
}

/** The words of an attach that failed, with the way to do it on 証憑's screen. */
export const attachFailed = (item: FileboxItemView, reason: string, thing: '仕訳' | '取引') =>
  `証憑 No.${item.no} を付けられませんでした（${reason}）。「証憑」の画面で No.${item.no} を開き、「既存の${thing}に添付」から付けてください。`;

export function FileboxPick({ picked, onPick, filled }: { picked: FileboxItemView | null; onPick: (item: FileboxItemView | null) => void; filled: string[] }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);

  if (picked) {
    return (
      <fieldset className="books-picker filebox-pick" data-testid="filebox-pick">
        <legend>証憑</legend>
        <div className="filebox-pick-chosen" data-testid="filebox-pick-chosen">
          <a className="filebox-thumb filebox-pick-thumb" href={fileUrl(picked)} target="_blank" rel="noopener noreferrer" aria-label={`証憑 No.${picked.no} を新しいタブで大きく開く`}>
            <Thumb item={picked} />
          </a>
          <span className="filebox-pick-what">
            <strong>No.{picked.no}</strong> {summaryOf(picked)}
            {picked.memo && <span className="hint"> {picked.memo}</span>}
            <span className="hint">記帳したあとで、この{isPdf(picked) ? ' PDF' : '写真'}を付けます。押すと大きく開きます。</span>
            {filled.length > 0 && (
              <span className="hint" data-testid="filebox-pick-filled">
                証憑から{filled.join('・')}を入れました。
              </span>
            )}
          </span>
        </div>
        <div className="actions">
          <button type="button" className="secondary" onClick={() => { onPick(null); setOpen(true); }}>
            選び直す
          </button>
          <button type="button" className="secondary" onClick={() => onPick(null)} data-testid="filebox-pick-clear">
            外す
          </button>
        </div>
      </fieldset>
    );
  }
  return (
    <fieldset className="books-picker filebox-pick" data-testid="filebox-pick">
      <legend>証憑</legend>
      {!open ? (
        <button type="button" className="secondary" onClick={() => setOpen(true)} data-testid="filebox-pick-open">
          未処理の証憑から選ぶ
        </button>
      ) : (
        <PickList page={page} onPage={setPage} onPick={(item) => { onPick(item); setOpen(false); }} onClose={() => setOpen(false)} />
      )}
    </fieldset>
  );
}

function PickList({ page, onPage, onPick, onClose }: { page: number; onPage: (page: number) => void; onPick: (item: FileboxItemView) => void; onClose: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<FileboxList>('GET', `/api/books/filebox?state=open&page=${page}`, undefined, signal), [page]);
  const list = useLoader(load);
  const data = list.data;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <div className="filebox-pick-list">
      <LoadStatus loader={list} what="未処理の証憑" compact />
      {data && data.items.length === 0 && <p className="hint">未処理の証憑はありません。</p>}
      {data && data.items.length > 0 && (
        <ul className="filebox-grid filebox-pick-grid" data-testid="filebox-pick-grid">
          {data.items.map((item) => (
            <li key={item.id}>
              <button type="button" className="filebox-card" onClick={() => onPick(item)} data-testid="filebox-pick-card" aria-label={`No.${item.no} ${summaryOf(item)}${item.memo ? ` ${item.memo}` : ''}を選ぶ`}>
                <span className="filebox-card-top">
                  <span className="filebox-no">No.{item.no}</span>
                </span>
                <span className="filebox-thumb">
                  <Thumb item={item} />
                </span>
                <span className="filebox-card-meta">{summaryOf(item)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        {pages > 1 && (
          <>
            <button type="button" className="secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>
              ‹ 前
            </button>
            <span className="hint">
              {page} / {pages}
            </span>
            <button type="button" className="secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>
              次 ›
            </button>
          </>
        )}
        <button type="button" className="secondary" onClick={onClose}>
          閉じる
        </button>
      </div>
    </div>
  );
}
