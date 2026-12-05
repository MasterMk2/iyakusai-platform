import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { BOOKS_LIMITS, yen, type AccountView, type BooksMe, type BooksSettings, type BooksHistoryView, type JournalView } from '../../../../shared/books';
import {
  FILEBOX_KIND_LABELS,
  FILEBOX_LIMITS,
  FILEBOX_KINDS,
  FILEBOX_STATE_LABELS,
  FILEBOX_STATES,
  type FileboxCandidates,
  type FileboxFields,
  type FileboxFilter,
  type FileboxItemView,
  type FileboxList,
  type FileboxState,
  type FileboxTarget,
} from '../../../../shared/books-filebox';
import { api, apiForm } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf, History, parseYen } from '../common';
import { EntryForm } from '../EntryForm';
import { canShowPdfInPage, PdfPreview } from './PdfPreview';
import { pdfThumbnail } from './pdfThumb';

// 証憑 (2026-12-04, freee会計 の「ファイルボックス」に寄せる). The list: the states as tabs with their counts, the files as
// a grid of pictures (No., the state, the day, amount and partner). A file opened: its picture on the left, what it is
// and what to do with it on the right (記帳して添付 / 既存の仕訳に添付 for 会計の確定), ‹ and › to the next file. On a
// phone the two parts are one column, the picture first. docs/ui-guidelines.md §11.

const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';
const FILTERS: FileboxFilter[] = [...FILEBOX_STATES, 'all'];
const FILTER_LABELS: Record<FileboxFilter, string> = { ...FILEBOX_STATE_LABELS, all: 'すべて' };
const STATE_CLASS: Record<FileboxState, string> = { open: 'partial', attached: 'paid', ignored: '' };

const fileUrl = (item: FileboxItemView) => `/api/books/receipts/${encodeURIComponent(item.file.id)}`;
const isPdf = (item: FileboxItemView) => item.file.type === 'application/pdf';

function StateBadge({ item }: { item: FileboxItemView }) {
  const label = item.removedFromBooks ? '帳簿から外された' : FILEBOX_STATE_LABELS[item.state];
  return <span className={`pay-badge ${STATE_CLASS[item.state]}`}>{label}</span>;
}

/**
 * What a card shows: the file's own fields, and where one is empty on an attached file, the journal's or transaction's
 * (a file put in by the import API often has no memo; its 摘要 is on the journal).
 */
function shownOf(item: FileboxItemView): { date: string | null; amountYen: number | null; partner: string; memo: string } {
  const on = item.attached;
  return {
    date: item.docDate ?? on?.date ?? null,
    amountYen: item.amountYen ?? on?.amountYen ?? null,
    partner: item.partner || on?.counterparty || '',
    memo: item.memo || on?.memo || '',
  };
}

/** One line of what is known about a file ("未入力" when nothing is). */
function summaryOf(item: FileboxItemView): string {
  const s = shownOf(item);
  const parts = [s.date, s.amountYen !== null ? yen(s.amountYen) : null, s.partner || null].filter(Boolean);
  return parts.length > 0 ? parts.join('・') : '日付・金額は未入力';
}

function Thumb({ item, large = false, drawn }: { item: FileboxItemView; large?: boolean; drawn?: string }) {
  if (isPdf(item)) {
    // The list: the first page when there is a picture of it (drawn just now on this screen, or kept), marked PDF.
    const picture = large ? null : (drawn ?? item.thumbUrl);
    if (picture) {
      return (
        <>
          <img src={picture} alt="" loading="lazy" />
          <span className="filebox-pdf-tag">PDF</span>
        </>
      );
    }
    return (
      <span className={`filebox-pdf ${large ? 'large' : ''}`} aria-hidden={!large}>
        <span className="filebox-pdf-mark">PDF</span>
        <span className="filebox-pdf-name">{item.file.name}</span>
      </span>
    );
  }
  return <img src={large ? fileUrl(item) : (item.thumbUrl ?? fileUrl(item))} alt={large ? `${item.file.name}（証憑の写真）` : ''} loading="lazy" />;
}

/** A PDF that is not shown in the page: its mark, and why (the link to open it follows). */
function PdfMark({ item, reason }: { item: FileboxItemView; reason: string }) {
  return (
    <>
      <Thumb item={item} large />
      <p className="hint" data-testid="filebox-pdf-fallback">
        {reason}
      </p>
    </>
  );
}

/**
 * A small JPEG for the list (about 480px), made on this device: a phone's photo is a few MB, and the list of them was
 * slow on a phone's line; a PDF's first page (2026-12-05, pdfThumb.ts). Null when it cannot be made (a picture the
 * browser cannot read, a PDF that cannot be drawn): the list then shows a photo itself, or the PDF mark.
 */
async function thumbnailOf(file: File): Promise<Blob | null> {
  if (file.type === 'application/pdf') return pdfThumbnail(await file.arrayBuffer());
  if (!file.type.startsWith('image/') || typeof createImageBitmap !== 'function') return null;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, FILEBOX_LIMITS.thumbPx / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const g = canvas.getContext('2d');
    if (!g) return null;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.8));
    return blob && blob.size <= FILEBOX_LIMITS.thumbBytes ? blob : null;
  } catch {
    return null;
  }
}

function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(String(reader.result));
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** The PDFs tried on this screen (drawn or not): one try each, so a PDF that cannot be drawn is not fetched again. */
const thumbTried = new Set<string>();

/**
 * The first pages of the listed PDFs that have no small picture yet (put in before the screens drew them, or by the
 * import API), drawn here one at a time and filled in on the server, for those who may (canFillThumb). Shown at once
 * from this screen; leaving the list stops it (the rest are drawn the next time).
 */
function useDrawnThumbs(items: FileboxItemView[] | undefined): Record<string, string> {
  const [drawn, setDrawn] = useState<Record<string, string>>({});
  useEffect(() => {
    const todo = (items ?? []).filter((i) => i.canFillThumb && !i.thumbUrl && isPdf(i) && !thumbTried.has(i.id));
    if (todo.length === 0) return;
    const abort = new AbortController();
    void (async () => {
      for (const item of todo) {
        if (abort.signal.aborted) return;
        if (thumbTried.has(item.id)) continue;
        try {
          const res = await fetch(fileUrl(item), { credentials: 'same-origin', signal: abort.signal });
          const blob = res.ok ? await pdfThumbnail(await res.arrayBuffer()) : null;
          if (abort.signal.aborted) return;
          thumbTried.add(item.id);
          if (!blob) continue;
          const form = new FormData();
          form.append('thumb', blob, 'thumb.jpg');
          // Kept for the next time and for everyone; when that fails, it is still shown here.
          await apiForm(`/api/books/filebox/${encodeURIComponent(item.id)}/thumb`, form, 'PUT').catch(() => undefined);
          // Shown from a data: address (about 30 KB): the app's CSP allows images from data: and this origin, not blob:.
          const url = await dataUrlOf(blob);
          if (abort.signal.aborted) return;
          setDrawn((d) => ({ ...d, [item.id]: url }));
        } catch {
          if (abort.signal.aborted) return;
          thumbTried.add(item.id);
        }
      }
    })();
    return () => abort.abort();
  }, [items]);
  return drawn;
}

/** Puts the chosen or dropped files in, one request each, and says how it went per file. */
function useUpload(onDone: (first: FileboxItemView | null) => void) {
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ added: number; failed: { name: string; message: string }[] } | null>(null);
  const send = async (files: File[]) => {
    if (files.length === 0 || busy) return;
    const failed: { name: string; message: string }[] = [];
    let added = 0;
    let first: FileboxItemView | null = null;
    setResult(null);
    for (let i = 0; i < files.length; i += 1) {
      setBusy({ done: i, total: files.length });
      const f = files[i]!;
      if (!ACCEPT.split(',').includes(f.type)) {
        failed.push({ name: f.name, message: '写真（JPEG・PNG・WebP）か PDF ではありません。' });
        continue;
      }
      if (f.size > BOOKS_LIMITS.receiptBytes) {
        failed.push({ name: f.name, message: `大きすぎます（${BOOKS_LIMITS.receiptBytes / 1024 / 1024} MB まで）。` });
        continue;
      }
      try {
        const form = new FormData();
        form.append('file', f, f.name);
        const thumb = await thumbnailOf(f);
        if (thumb) form.append('thumb', thumb, 'thumb.jpg');
        const res = await apiForm<{ item: FileboxItemView }>('/api/books/filebox', form);
        first ??= res.item;
        added += 1;
      } catch (err) {
        failed.push({ name: f.name, message: failureOf(err).message });
      }
    }
    setBusy(null);
    setResult({ added, failed });
    onDone(first);
  };
  return { busy, result, send, clear: () => setResult(null) };
}

export function FileboxSection({ me, onChanged }: { me: BooksMe; onChanged: () => void }) {
  const [filter, setFilter] = useState<FileboxFilter>('open');
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const reload = useCallback(() => {
    setRefresh((n) => n + 1);
    onChanged();
  }, [onChanged]);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<FileboxList>('GET', `/api/books/filebox?state=${filter}&page=${page}`, undefined, signal);
    },
    [filter, page, refresh],
  );
  const list = useLoader(load);
  // Paused while a file is open (the list is left), and goes on when it is back.
  const drawn = useDrawnThumbs(openId ? undefined : list.data?.items);
  const upload = useUpload(() => {
    // A new file is 未処理: show that list from its first page, where it is.
    setFilter('open');
    setPage(1);
    reload();
  });

  const choose = (f: FileboxFilter) => {
    setFilter(f);
    setPage(1);
    setNotice(null);
  };
  const canUpload = me.canFilebox === true;
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (canUpload) void upload.send([...e.dataTransfer.files]);
  };

  if (openId) {
    return (
      <FileboxDetail
        key={openId}
        id={openId}
        filter={filter}
        me={me}
        notice={notice}
        onOpen={(next, message) => {
          setOpenId(next);
          setNotice(message ?? null);
        }}
        onClose={(message) => {
          setOpenId(null);
          setNotice(message ?? null);
          reload();
        }}
        onChanged={reload}
      />
    );
  }

  const data = list.data;
  const uploadButton = (
    <label className={`button filebox-upload-button ${upload.busy ? 'disabled' : ''}`}>
      {upload.busy ? `入れています…（${upload.busy.done + 1}/${upload.busy.total}）` : '写真・PDF を入れる'}
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        multiple
        disabled={upload.busy !== null}
        className="sr-only"
        data-testid="filebox-input"
        onChange={(e) => {
          void upload.send([...(e.target.files ?? [])]);
          if (input.current) input.current.value = '';
        }}
      />
    </label>
  );

  return (
    <section
      className={`filebox ${dragging ? 'dragging' : ''}`}
      aria-labelledby="filebox-title"
      data-testid="filebox"
      onDragOver={(e) => {
        if (!canUpload) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={drop}
    >
      <div className="filebox-head">
        <div>
          <h2 id="filebox-title">証憑</h2>
          <p className="hint">領収書・請求書の写真や PDF を先に入れておき、あとで帳簿に添付します。スマホならその場で撮って入れられます。</p>
          {data?.onlyOwn && <p className="hint">ご自身が入れた証憑だけが出ます。</p>}
        </div>
        {canUpload ? (
          <div className="filebox-head-actions">
            {uploadButton}
            <span className="hint filebox-drop-hint">ここにドロップしても入れられます</span>
          </div>
        ) : (
          <p className="hint filebox-no-upload">証憑を入れるには「証憑を入れる」の権限が要ります（権限管理者に依頼してください）。</p>
        )}
      </div>
      {upload.result && (
        <div className={`status ${upload.result.failed.length > 0 ? 'warning' : 'ok'}`} role="status">
          {upload.result.added > 0 && <p>{upload.result.added} 件を入れました。</p>}
          {upload.result.failed.length > 0 && (
            <>
              <p>入れられなかったファイル：</p>
              <ul>
                {upload.result.failed.map((f, i) => (
                  <li key={`${f.name}:${i}`}>
                    {f.name}：{f.message}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {notice && (
        <p className="status ok" role="status">
          {notice}
        </p>
      )}
      <nav className="filebox-tabs" aria-label="証憑の状態">
        {FILTERS.map((f) => (
          <button key={f} type="button" aria-pressed={filter === f} onClick={() => choose(f)} data-testid={`filebox-filter-${f}`}>
            {FILTER_LABELS[f]}
            <span className="filebox-tab-count">（{data?.counts[f] ?? '…'}）</span>
          </button>
        ))}
      </nav>
      {!data ? (
        <LoadStatus loader={list} what="証憑" />
      ) : data.items.length === 0 ? (
        <div className="filebox-empty">
          {data.counts.all === 0 ? (
            <>
              <p>まだ証憑がありません。</p>
              <p className="hint">{canUpload ? '受け取った領収書・請求書を「写真・PDF を入れる」から入れてください。日付や金額はあとから書けます。' : '「証憑を入れる」の権限がある人が入れると、ここに並びます。'}</p>
            </>
          ) : (
            <>
              <p>{FILTER_LABELS[filter]}の証憑はありません。</p>
              {filter !== 'all' && (
                <button type="button" className="secondary" onClick={() => choose('all')}>
                  すべてを見る
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          <ul className="filebox-grid" data-testid="filebox-grid">
            {data.items.map((item) => {
              const shown = shownOf(item);
              return (
                <li key={item.id}>
                  <button type="button" className="filebox-card" onClick={() => setOpenId(item.id)} data-testid="filebox-card" aria-label={`No.${item.no} ${FILEBOX_STATE_LABELS[item.state]} ${summaryOf(item)}${shown.memo ? ` ${shown.memo}` : ''}を開く`}>
                    <span className="filebox-card-top">
                      <span className="filebox-no">No.{item.no}</span>
                      <StateBadge item={item} />
                    </span>
                    <span className="filebox-thumb">
                      <Thumb item={item} drawn={drawn[item.id]} />
                    </span>
                    {/* The amount first and large, then who it is from and the memo (up to two lines each), so a card is
                        told apart without opening it (2026-12-05). */}
                    <span className="filebox-card-meta">
                      <span className="filebox-card-figure">
                        {shown.amountYen !== null ? (
                          <span className="filebox-card-amount">{yen(shown.amountYen)}</span>
                        ) : (
                          <span className="hint">{shown.date ? '金額は未入力' : '日付・金額は未入力'}</span>
                        )}
                        {shown.date && <span className="filebox-card-date">{shown.date}</span>}
                      </span>
                      {shown.partner && (
                        <span className="filebox-card-partner" title={shown.partner}>
                          {shown.partner}
                        </span>
                      )}
                      {shown.memo && (
                        <span className="filebox-card-memo" title={shown.memo}>
                          {shown.memo}
                        </span>
                      )}
                      {item.attached && <span className="hint">{item.attached.number} に添付</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {data.total > data.pageSize && (
            <div className="filebox-pager">
              <button type="button" className="secondary" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>
                前の {data.pageSize} 件
              </button>
              <span>
                {(data.page - 1) * data.pageSize + 1}〜{Math.min(data.total, data.page * data.pageSize)} 件目 / {data.total} 件
              </span>
              <button type="button" className="secondary" disabled={data.page * data.pageSize >= data.total} onClick={() => setPage(data.page + 1)}>
                次の {data.pageSize} 件
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

interface Detail {
  item: FileboxItemView;
  previous: string | null;
  next: string | null;
  history: BooksHistoryView[];
}

function FileboxDetail({
  id,
  filter,
  me,
  notice: arrived,
  onOpen,
  onClose,
  onChanged,
}: {
  id: string;
  filter: FileboxFilter;
  me: BooksMe;
  /** What was done to the file before this one (添付しました), shown when the next one opens. */
  notice: string | null;
  onOpen: (id: string, message?: string) => void;
  onClose: (message?: string) => void;
  onChanged: () => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<Detail>('GET', `/api/books/filebox/${encodeURIComponent(id)}?state=${filter}`, undefined, signal);
    },
    [id, filter, refresh],
  );
  const detail = useLoader(load);
  const [pane, setPane] = useState<'attach' | 'fields'>('attach');
  const [error, setError] = useState<string | null>(null);
  // What was just done, kept here: the panel below is drawn afresh with the saved version.
  const [notice, setNotice] = useState<string | null>(arrived);
  const [busy, setBusy] = useState(false);
  const d = detail.data;

  const run = async (fn: () => Promise<{ item: FileboxItemView }>, after?: (item: FileboxItemView) => void) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fn();
      onChanged();
      if (after) after(res.item);
      else setRefresh((n) => n + 1);
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  /** After a file leaves 未処理: the next one in the list, or back to the list when it was the last. */
  const moveOn = (message: string) => {
    if (!d) return;
    const next = d.next ?? d.previous;
    if (filter === 'open' && next) {
      onOpen(next, message);
      return;
    }
    if (filter === 'open') onClose(message);
    else setRefresh((n) => n + 1);
  };

  const attach = (target: FileboxTarget, number: string) =>
    run(
      () => api('POST', `/api/books/filebox/${encodeURIComponent(id)}/attach`, { expectedVersion: d!.item.version, target }),
      () => moveOn(`No.${d!.item.no} を ${number} に添付しました。`),
    );

  if (!d) {
    return (
      <section className="filebox-detail" aria-label="証憑">
        <button type="button" className="secondary" onClick={() => onClose()}>
          ← 一覧
        </button>
        <LoadStatus loader={detail} what="証憑" />
      </section>
    );
  }
  const item = d.item;
  // Only 会計の確定 attaches; anyone else sees what the file is.
  const shown = item.canAttach ? pane : 'fields';

  return (
    <section className="filebox-detail" aria-labelledby="filebox-detail-title" data-testid="filebox-detail">
      <div className="filebox-detail-bar">
        <button type="button" className="secondary" onClick={() => onClose()} data-testid="filebox-back">
          ← 一覧
        </button>
        <h2 id="filebox-detail-title">
          No.{item.no} <StateBadge item={item} />
        </h2>
        <span className="filebox-detail-nav">
          <button type="button" className="secondary" disabled={!d.previous} onClick={() => d.previous && onOpen(d.previous)} aria-label="前の証憑">
            ‹ 前
          </button>
          <button type="button" className="secondary" disabled={!d.next} onClick={() => d.next && onOpen(d.next)} aria-label="次の証憑" data-testid="filebox-next">
            次 ›
          </button>
        </span>
      </div>
      <div className="filebox-detail-body">
        <div className="filebox-preview">
          {!item.canOpenFile ? (
            <>
              {item.thumbUrl && <img src={item.thumbUrl} alt={`${item.file.name}（${isPdf(item) ? '証憑の PDF の 1 ページ目' : '証憑の写真'}の縮小）`} />}
              <p className="hint">帳簿に添付したファイルは「会計を見る」の権限がある人が開けます。</p>
            </>
          ) : isPdf(item) ? (
            canShowPdfInPage() ? (
              <PdfPreview key={item.file.id} src={fileUrl(item)} name={item.file.name} fallback={(reason) => <PdfMark item={item} reason={reason} />} />
            ) : (
              <PdfMark item={item} reason="この端末ではここに PDF を表示できません。下のリンクから開いてください。" />
            )
          ) : (
            <img src={fileUrl(item)} alt={`${item.file.name}（証憑の写真）`} />
          )}
          {item.canOpenFile && (
            <a href={fileUrl(item)} target="_blank" rel="noopener noreferrer" className="filebox-open">
              {item.file.name} を新しいタブで開く
            </a>
          )}
          <p className="hint">
            {item.uploadedByName}さんが {item.uploadedAt.slice(0, 16).replace('T', ' ')} に入れました
          </p>
        </div>
        <div className="filebox-panel">
          {notice && (
            <p className="status ok" role="status">
              {notice}
            </p>
          )}
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          {item.state === 'attached' && item.attached && (
            <div className="filebox-attached" data-testid="filebox-attached">
              <p>
                <strong>{item.attached.number}</strong> に添付しています
              </p>
              <p className="hint">
                {item.attached.date}・{yen(item.attached.amountYen)}
                {item.attached.counterparty ? `・${item.attached.counterparty}` : ''}
                {item.attached.memo ? `・${item.attached.memo}` : ''}
              </p>
              {me.canEdit && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => api('POST', `/api/books/filebox/${encodeURIComponent(id)}/detach`, { expectedVersion: item.version }))}>
                  添付を外して未処理に戻す
                </button>
              )}
            </div>
          )}
          {item.state === 'ignored' && (
            <div className="filebox-attached">
              <p>{item.removedFromBooks ? '帳簿の画面で外されたため、対象外になっています。' : `${item.ignoredByName ?? ''}さんが対象外にしました。`}</p>
              {item.canIgnore && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => api('POST', `/api/books/filebox/${encodeURIComponent(id)}/restore`, { expectedVersion: item.version }))} data-testid="filebox-restore">
                  未処理に戻す
                </button>
              )}
            </div>
          )}
          {item.canAttach && (
            <div className="filebox-panel-tabs" role="group" aria-label="この証憑でする操作">
              <button type="button" aria-pressed={shown === 'attach'} onClick={() => setPane('attach')} data-testid="filebox-pane-attach">
                帳簿に付ける
              </button>
              <button type="button" aria-pressed={shown === 'fields'} onClick={() => setPane('fields')} data-testid="filebox-pane-fields">
                内容
              </button>
            </div>
          )}
          {shown === 'attach' ? (
            <AttachPane item={item} busy={busy} onAttach={attach} ledger={me.bookMode === 'ledger'} />
          ) : (
            <FieldsForm
              key={item.version}
              item={item}
              onSaved={() => {
                setNotice('保存しました。');
                setRefresh((n) => n + 1);
              }}
              onChanged={onChanged}
            />
          )}
          {item.state === 'open' && item.canIgnore && (
            <div className="filebox-aside">
              <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => api('POST', `/api/books/filebox/${encodeURIComponent(id)}/ignore`, { expectedVersion: item.version }), () => moveOn(`No.${item.no} を対象外にしました。`))} data-testid="filebox-ignore">
                対象外にする
              </button>
              <span className="hint">帳簿に付けない書類（重複・控えなど）。消えずに「対象外」に残ります。</span>
            </div>
          )}
          {d.history.length > 0 && (
            <details className="books-more">
              <summary>記録</summary>
              <History items={d.history} />
            </details>
          )}
        </div>
      </div>
    </section>
  );
}

/** 記帳して添付 or 既存の仕訳（取引）に添付. The single-entry book (版 '2') has no entry form here yet: attach only. */
function AttachPane({ item, busy, onAttach, ledger }: { item: FileboxItemView; busy: boolean; onAttach: (target: FileboxTarget, number: string) => void; ledger: boolean }) {
  const [how, setHow] = useState<'new' | 'existing'>(ledger ? 'existing' : 'new');
  const thing = ledger ? '取引' : '仕訳';
  return (
    <div className="filebox-attach" data-testid="filebox-attach">
      <div className="filebox-segment" role="group" aria-label="付け方">
        {!ledger && (
          <button type="button" aria-pressed={how === 'new'} onClick={() => setHow('new')} data-testid="filebox-how-new">
            記帳して添付
          </button>
        )}
        <button type="button" aria-pressed={how === 'existing'} onClick={() => setHow('existing')} data-testid="filebox-how-existing">
          既存の{thing}に添付
        </button>
      </div>
      {ledger && <p className="hint">単式の帳簿の「取引を登録」の画面は準備中です。いまは登録済みの取引に添付できます。</p>}
      {how === 'new' && !ledger ? <NewEntry item={item} busy={busy} onAttach={onAttach} /> : <Candidates item={item} busy={busy} onAttach={onAttach} thing={thing} />}
    </div>
  );
}

function NewEntry({ item, busy, onAttach }: { item: FileboxItemView; busy: boolean; onAttach: (target: FileboxTarget, number: string) => void }) {
  const loadSettings = useCallback((signal: AbortSignal) => api<{ settings: BooksSettings; accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal), []);
  const settings = useLoader(loadSettings);
  // A journal saved but not attached (the attach failed): attaching again is offered instead of a second entry.
  const [saved, setSaved] = useState<JournalView | null>(null);
  if (!settings.data) return <LoadStatus loader={settings} what="科目" />;
  if (saved) {
    return (
      <div className="filebox-attached">
        <p>{saved.number} を記帳しました。添付がまだです。</p>
        <button type="button" disabled={busy} onClick={() => onAttach({ kind: 'journal', id: saved.id }, saved.number)}>
          {saved.number} に添付する
        </button>
      </div>
    );
  }
  const memo = item.memo || (item.kind ? FILEBOX_KIND_LABELS[item.kind] : '');
  return (
    <EntryForm
      accounts={settings.data.accounts}
      editing={null}
      initial={{ form: 'expense', ...(item.docDate ? { date: item.docDate } : {}), ...(item.amountYen !== null ? { amountYen: item.amountYen } : {}), counterparty: item.partner, memo }}
      heading="記帳して、この証憑を添付する"
      submitLabel="記帳して添付"
      onSaved={(journal) => {
        setSaved(journal);
        onAttach({ kind: 'journal', id: journal.id }, journal.number);
      }}
    />
  );
}

function Candidates({ item, busy, onAttach, thing }: { item: FileboxItemView; busy: boolean; onAttach: (target: FileboxTarget, number: string) => void; thing: string }) {
  const [query, setQuery] = useState('');
  const [sent, setSent] = useState('');
  const load = useCallback((signal: AbortSignal) => api<FileboxCandidates>('GET', `/api/books/filebox/${encodeURIComponent(item.id)}/candidates${sent ? `?q=${encodeURIComponent(sent)}` : ''}`, undefined, signal), [item.id, sent]);
  const found = useLoader(load);
  const basis = found.data?.basis;
  return (
    <div className="filebox-candidates">
      <form
        className="filebox-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setSent(query.trim());
        }}
      >
        <label>
          {thing}を探す
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="" data-testid="filebox-candidate-query" />
        </label>
        <button type="submit" className="secondary">
          探す
        </button>
      </form>
      <p className="hint">{basis === 'amount' ? `同じ金額（${yen(item.amountYen ?? 0)}）の${thing}を、日付の近い順に出しています。` : basis === 'query' ? `「${sent}」を含む${thing}です。番号・取引先・摘要・科目・金額で探します。` : `この証憑の日付に近い${thing}です。番号・取引先・摘要・金額で探せます。`}</p>
      {!found.data ? (
        <LoadStatus loader={found} what={thing} />
      ) : found.data.candidates.length === 0 ? (
        <p className="hint">見つかりませんでした。</p>
      ) : (
        <ul className="filebox-candidate-list" data-testid="filebox-candidates">
          {found.data.candidates.map((c) => (
            <li key={c.id}>
              <span className="filebox-candidate-text">
                <strong>{c.number}</strong> {c.date}
                <span className="num">{yen(c.amountYen)}</span>
                <span className="hint">{[c.accountTitle, c.counterparty, c.memo].filter(Boolean).join('・')}</span>
              </span>
              <button type="button" className="secondary" disabled={busy || c.full} onClick={() => onAttach({ kind: c.kind, id: c.id }, c.number)} aria-label={`${c.number} に添付`}>
                {c.full ? `${BOOKS_LIMITS.receipts} 枚付いています` : '添付'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FieldsForm({ item, onSaved, onChanged }: { item: FileboxItemView; onSaved: () => void; onChanged: () => void }) {
  const [kind, setKind] = useState(item.kind ?? '');
  const [docDate, setDocDate] = useState(item.docDate ?? '');
  const [amount, setAmount] = useState(item.amountYen !== null ? String(item.amountYen) : '');
  const [partner, setPartner] = useState(item.partner);
  const [memo, setMemo] = useState(item.memo);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const [busy, setBusy] = useState(false);

  if (!item.canEdit) {
    return (
      <dl className="pay-facts filebox-facts">
        <dt>種類</dt>
        <dd>{item.kind ? FILEBOX_KIND_LABELS[item.kind] : '—'}</dd>
        <dt>日付</dt>
        <dd>{item.docDate ?? '—'}</dd>
        <dt>金額</dt>
        <dd>{item.amountYen !== null ? yen(item.amountYen) : '—'}</dd>
        <dt>取引先</dt>
        <dd>{item.partner || '—'}</dd>
        <dt>メモ</dt>
        <dd>{item.memo || '—'}</dd>
      </dl>
    );
  }

  const save = async () => {
    const amountYen = amount.trim() === '' ? null : parseYen(amount);
    if (amount.trim() !== '' && amountYen === null) {
      setError({ message: '金額を数字で入れてください（例: 3300）。', field: 'amountYen' });
      return;
    }
    const fields: FileboxFields = { kind: (kind || null) as FileboxFields['kind'], docDate: docDate || null, amountYen, partner, memo };
    setBusy(true);
    setError(null);
    try {
      await api('PUT', `/api/books/filebox/${encodeURIComponent(item.id)}`, { expectedVersion: item.version, fields });
      onChanged();
      onSaved();
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（入力した内容は残っています）` : f.message, field: f.field });
    } finally {
      setBusy(false);
    }
  };
  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;

  return (
    <form
      className="pay-form filebox-fields"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="filebox-fields"
    >
      <p className="hint">わかる範囲で書いてください。記帳するときに、日付・金額・取引先・メモがそのまま入ります。</p>
      <div className="filebox-field-row">
        <label>
          種類
          <select value={kind} onChange={(e) => setKind(e.target.value)} aria-invalid={error?.field === 'kind'}>
            <option value="">選んでください</option>
            {FILEBOX_KINDS.map((k) => (
              <option key={k} value={k}>
                {FILEBOX_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          日付
          <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} aria-invalid={error?.field === 'docDate'} />
        </label>
        <label>
          金額（円）
          <input type="text" inputMode="numeric" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={error?.field === 'amountYen'} data-testid="filebox-amount" />
        </label>
      </div>
      {fieldError('kind')}
      {fieldError('docDate')}
      {fieldError('amountYen')}
      <label>
        取引先
        <input type="text" value={partner} maxLength={60} onChange={(e) => setPartner(e.target.value)} aria-invalid={error?.field === 'partner'} />
      </label>
      {fieldError('partner')}
      <label>
        メモ
        <input type="text" value={memo} maxLength={200} onChange={(e) => setMemo(e.target.value)} aria-invalid={error?.field === 'memo'} data-testid="filebox-memo" />
      </label>
      {fieldError('memo')}
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="filebox-save">
          {busy ? '保存しています…' : '保存'}
        </button>
      </div>
    </form>
  );
}
