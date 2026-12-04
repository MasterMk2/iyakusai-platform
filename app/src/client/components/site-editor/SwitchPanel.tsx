import { useRef, useState } from 'react';
import {
  siteArchivePathProblem,
  siteManageRefusal,
  siteRootPathOf,
  siteSwitchBody,
  siteSwitchFileRows,
  siteSwitchOutcome,
  siteSwitchPostsToChoose,
  siteSwitchPreviewOf,
  siteSwitchProblemWords,
  type SiteEditionRow,
  type SiteLastSwitch,
  type SiteSwitchChoice,
  type SiteSwitchFileRow,
  type SiteSwitchPending,
  type SiteSwitchPreview,
} from '../../../shared/site-editions-manage';
import { readEditionsState, sendToEditor, settle, useAlive, type Notice } from './editionsApi';

// 入れ替える (v1 §4.2, WebGenEngine's editions.md §9 and v1 §3.6): the edition being prepared becomes the live site; the
// live one is kept in a folder of the site. First the look (it changes nothing), then the choices it asks for (the
// files outside the editor's that the live pages point to, the posts of the prepared one), the look again with them,
// and the switch only when the last look was made with these very choices, said ready, and the new site's name tag is
// typed. The switch is sent the same body as that look.

type FileChoice = 'none' | 'copy' | 'retire';

const pendingWords = (p: SiteSwitchPending | null) =>
  p ? [p.schedules > 0 && `予約 ${p.schedules} 件`, p.requests > 0 && `開いている公開の依頼 ${p.requests} 件`, p.unpublished > 0 && `公開したことのないページ ${p.unpublished} 件`, p.changed > 0 && `公開のあと書き換えた下書き ${p.changed} 件`].filter(Boolean).join('・') : '';

export function SwitchPanel({ edition, live, lastSwitch, onDone, onCancel }: { edition: SiteEditionRow; live: SiteEditionRow; lastSwitch: SiteLastSwitch | null; onDone: (n: Notice | null, changed: boolean) => void; onCancel: () => void }) {
  const [archivePath, setArchivePath] = useState(live.id);
  const [files, setFiles] = useState<Record<string, FileChoice>>({});
  // Paths typed by hand (a file the live pages do not point to, such as a page of its own at the root).
  const [extra, setExtra] = useState<string[]>([]);
  const [typedPath, setTypedPath] = useState('');
  const [typedPathError, setTypedPathError] = useState<string | null>(null);
  const [posts, setPosts] = useState<Record<string, 'keep' | 'drop'>>({});
  const [preview, setPreview] = useState<SiteSwitchPreview | null>(null);
  const [previewedWith, setPreviewedWith] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const [lookError, setLookError] = useState<string | null>(null);
  const [typedLabel, setTypedLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const alive = useAlive();
  // The switch recorded before this one was asked: a newer one to this edition, read later, is this one.
  const before = useRef(lastSwitch);

  const choice: SiteSwitchChoice = {
    archivePath,
    files: Object.fromEntries(Object.entries(files).filter(([, v]) => v !== 'none')) as Record<string, 'copy' | 'retire'>,
    posts,
  };
  const body = siteSwitchBody(choice);
  const bodyKey = JSON.stringify(body);
  const archiveProblem = siteArchivePathProblem(archivePath.trim());
  const stale = preview !== null && previewedWith !== bodyKey;
  const toLabel = preview?.to?.label ?? edition.label;
  const canSwitch = !!preview && preview.ready && !stale && typedLabel.trim() === toLabel && !busy;

  async function look() {
    if (archiveProblem) return;
    setLooking(true);
    setLookError(null);
    setError(null);
    const sent = bodyKey;
    const r = await sendToEditor('POST', `/api/editions/${edition.id}/switch/preview`, body);
    setLooking(false);
    if (r.status === 200 && r.answer) {
      setPreview(siteSwitchPreviewOf(r.answer));
      setPreviewedWith(sent);
      return;
    }
    setLookError(r.lost ? siteManageRefusal({ reason: 'unavailable' }) : siteManageRefusal(r.answer, '下見ができませんでした。もう一度試してください。'));
  }

  async function run() {
    if (!canSwitch || !preview) return;
    setBusy(true);
    setError(null);
    const from = preview.from?.label ?? live.label;
    const r = await sendToEditor('POST', `/api/editions/${edition.id}/switch`, body);
    const doneNotice = (archive: { path: string; url: string | null } | null, extra: string[] = []): Notice => ({
      text: `入れ替えました。「${toLabel}」が公開中になり、「${from}」は過去のサイトとして ${archive ? `${archive.path}/` : '過去のフォルダ'}${archive?.url ? `（${archive.url}）` : ''} に残りました。`,
      tone: 'ok',
      details: extra,
    });
    if (r.status === 200 && r.answer?.ok) {
      setBusy(false);
      const a = r.answer;
      const list = (k: string) => (Array.isArray(a[k]) ? (a[k] as unknown[]).filter((x): x is string => typeof x === 'string') : []);
      const archive = siteSwitchPreviewOf({ archive: a.archive }).archive;
      const details = [
        list('moved').length > 0 && `ブログの記事 ${list('moved').length} 件を新しい公開中へ移しました。`,
        list('kept').length > 0 && `準備中の記事 ${list('kept').length} 件を残しました。`,
        list('dropped').length > 0 && `準備中の記事 ${list('dropped').length} 件を消しました（削除した記事の一覧から戻せます）。`,
        list('copied').length > 0 && `過去のフォルダへ ${list('copied').length} 件を写しました。`,
        list('retired').length > 0 && `根から外したファイル：${list('retired').join('、')}（過去のフォルダに写してあります）`,
        a.stubs && typeof a.stubs === 'object' && typeof (a.stubs as { count?: unknown }).count === 'number' && (a.stubs as { count: number }).count > 0 && `無くなったページの場所に、過去のフォルダへ移る案内ページを ${(a.stubs as { count: number }).count} 件置きました。`,
        list('leftInPreview').length > 0 && `試しの場所に残ったファイル：${list('leftInPreview').join('、')}`,
      ].filter((x): x is string => typeof x === 'string');
      onDone(doneNotice(archive, details), true);
      return;
    }
    if (!r.lost) {
      setBusy(false);
      const a = r.answer;
      if (r.status === 409 && a?.reason === 'not-ready') {
        // The answer carries the look as it is now: shown, and asked again before a switch.
        setPreview(siteSwitchPreviewOf({ ...a, ok: true }));
        setPreviewedWith(bodyKey);
        setError('入れ替えの準備が整っていません。下の問題を直してから、もう一度下見してください。');
        return;
      }
      if (r.status === 500 && a?.reason === 'switch-failed') {
        const errors = Array.isArray(a.errors) ? a.errors.filter((x): x is string => typeof x === 'string') : [];
        onDone(
          {
            text:
              a.recovered === true
                ? `入れ替えに失敗しました。途中まで変えたものは元に戻し、公開中は「${from}」のままです。システム課に知らせてください。`
                : '入れ替えに失敗し、元の形に戻しきれていません。すぐにシステム課に知らせてください。',
            tone: 'error',
            details: [...(typeof a.message === 'string' ? [a.message] : []), ...errors],
          },
          true,
        );
        return;
      }
      setError(siteManageRefusal(a, '入れ替えられませんでした。もう一度試してください。'));
      return;
    }
    setWaiting('答えが届きませんでした。入れ替えが終わったかを一覧で確かめています…（数分かかることがあります）');
    const outcome = await settle(
      async () => {
        const s = await readEditionsState();
        return s ? siteSwitchOutcome(before.current, s, edition.id) : null;
      },
      alive,
      () => setWaiting('入れ替えの最中です。終わるまで待っています。この画面を閉じても、サーバーでは最後まで続きます…'),
    );
    setBusy(false);
    setWaiting(null);
    if (outcome === 'done') onDone({ ...doneNotice(preview.archive), text: `${doneNotice(preview.archive).text}（答えは届きませんでしたが、一覧を読み直して確かめました）` }, true);
    else if (outcome === 'not-done') setError('答えが届かず、入れ替えは行われていませんでした。下見をやり直してから、もう一度試してください。');
    else setError('答えが届かず、入れ替えが終わったかを確かめられませんでした。しばらくしてから一覧を読み込み直して確かめてください。');
  }

  function addPath() {
    const p = siteRootPathOf(typedPath);
    if (!p) {
      setTypedPathError('サイトの根からの道を入れてください（例：logo-check.html、img/map.png）。');
      return;
    }
    setTypedPathError(null);
    if (!extra.includes(p) && !fileRows.some((r) => r.path === p)) setExtra([...extra, p]);
    setFiles({ ...files, [p]: files[p] && files[p] !== 'none' ? files[p] : 'copy' });
    setTypedPath('');
  }

  // The things of the root and the paths the live pages point to, one row a path (WebGenEngine #67 rootOther).
  const fileRows = preview ? siteSwitchFileRows(preview) : [];
  // Typing a path is for what the list could not hold (rootOtherTruncated), or an editor's server without the list.
  const typing = !!preview && (preview.rootOther === null || preview.rootOtherTruncated || extra.length > 0);
  const choosePosts = preview ? siteSwitchPostsToChoose(preview) : [];
  const deletedPosts = preview ? preview.prepared.filter((p) => p.deleted) : [];
  const undecided = choosePosts.filter((p) => !posts[p.id]).length;

  const fileRow = (row: SiteSwitchFileRow, typed: boolean) => {
    const { path } = row;
    return (
      <li key={path} className="site-switch-file" data-testid="site-switch-file" data-path={path}>
        <span className="site-switch-path">
          <span>
            {path}
            {row.kind === 'dir' && <span className="site-switch-note">（フォルダ）</span>}
          </span>
          {!row.exists && <span className="site-switch-note">（サイトに無いファイル）</span>}
          {row.referenced === false && <span className="site-switch-note">どのページも指していません</span>}
          {row.pages.length > 0 && <span className="site-switch-note">指しているページ：{row.pages.join('、')}</span>}
          {row.inside.length > 0 && (
            <span className="site-switch-note">
              この中でページが指しているもの：{row.inside.map((x) => `${x.path}${x.pages.length > 0 ? `（${x.pages.join('、')}）` : ''}`).join('、')}
            </span>
          )}
        </span>
        {row.exists ? (
          <span className="site-switch-choices" role="radiogroup" aria-label={`${path} をどうするか`}>
            {(typed ? (['copy', 'retire'] as const) : (['none', 'copy', 'retire'] as const)).map((v) => (
              <label key={v} className="status-option">
                <input type="radio" name={`file-${path}`} checked={(files[path] ?? 'none') === v} onChange={() => setFiles({ ...files, [path]: v })} />
                {v === 'none' ? '写さない' : v === 'copy' ? '過去のフォルダへ写す' : '根から外す（写してから消す）'}
              </label>
            ))}
            {typed && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setExtra(extra.filter((x) => x !== path));
                  const next = { ...files };
                  delete next[path];
                  setFiles(next);
                }}
              >
                一覧から除く
              </button>
            )}
          </span>
        ) : (
          <span className="hint">写せるものはありません。</span>
        )}
      </li>
    );
  };

  return (
    <div className="site-form site-switch">
      <h4>「{edition.label}」を公開中にする（入れ替え）</h4>
      <p>
        今の公開中「{live.label}」は、過去のサイトとしてサイトの中のフォルダに残ります。まず「下見する」で、何が起きるかと、選ぶことを確かめます（下見では何も変わりません）。
      </p>
      <label className="site-field">
        今のサイトを残すフォルダの名前
        <input value={archivePath} onChange={(ev) => setArchivePath(ev.target.value.trim())} autoComplete="off" data-testid="site-switch-archive" />
        {archiveProblem ? (
          <span className="site-field-error">{archiveProblem}</span>
        ) : (
          <span className="hint">{live.url ? `入れ替えたあと、今のサイトは ${live.url.replace(/\/?$/, '/')}${archivePath}/ で読めます。` : `入れ替えたあと、今のサイトはサイトの中の ${archivePath}/ で読めます。`}</span>
        )}
      </label>
      <div className="site-form-actions">
        <button type="button" className={preview && !stale ? 'secondary' : ''} onClick={() => void look()} disabled={looking || busy || !!archiveProblem} data-testid="site-switch-preview">
          {looking ? '下見しています…' : preview ? 'もう一度下見する' : '下見する'}
        </button>
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
          やめる
        </button>
      </div>
      {lookError && (
        <p className="status error" role="alert">
          {lookError}
        </p>
      )}

      {preview && preview.reason && (
        <p className="status error" role="alert" data-testid="site-switch-unlooked">
          {siteManageRefusal({ reason: preview.reason, ...(preview.message ? { message: preview.message } : {}) }, '下見ができませんでした。')}
        </p>
      )}
      {preview && !preview.reason && (
        <div className="site-switch-look" data-testid="site-switch-look">
          <h5>下見の結果</h5>
          <p>
            「{toLabel}」を公開中にし、「{preview.from?.label ?? live.label}」を過去のフォルダ {preview.archive?.path ?? archivePath}/{preview.archive?.url ? `（${preview.archive.url}）` : ''} に残します。
          </p>
          {stale && (
            <p className="status warning" data-testid="site-switch-stale">
              下見のあとで選び直しました。もう一度「下見する」を押してから入れ替えます。
            </p>
          )}
          {preview.problems.length > 0 ? (
            <div className="status error" role="alert" data-testid="site-switch-problems">
              <span>このままでは入れ替えられません。</span>
              <ul className="site-manage-details">
                {preview.problems.map((p, i) => (
                  <li key={i}>{siteSwitchProblemWords(p)}</li>
                ))}
              </ul>
            </div>
          ) : (
            preview.ready && !stale && <p className="status ok">入れ替えられます。</p>
          )}

          <section className="site-switch-part" aria-labelledby="site-switch-files">
            <h5 id="site-switch-files">編集サーバーが書いていないファイルとフォルダ</h5>
            <p className="hint">
              サイトの根にある、エディタで作っていないファイルとフォルダ（運営者が置いた画像・地図・手で置いたページなど）と、今のサイトのページが指しているものです。ページが指しているものは、過去のフォルダへ写さないと、過去のサイトのページからは届かなくなります。「根から外す」は、写したうえでサイトの根から消します（取り消しで戻ります）。
            </p>
            {preview.rootOtherTruncated && (
              <p className="status warning" data-testid="site-switch-truncated">
                根のファイルとフォルダが多いため、最初の {preview.rootOther?.length ?? 0} 件だけを出しています。ほかは下の欄に道を打って足します。
              </p>
            )}
            {fileRows.length === 0 && extra.length === 0 && <p className="empty">ありません。</p>}
            <ul className="site-switch-list">
              {fileRows.map((r) => fileRow(r, false))}
              {extra.map((p) => fileRow({ path: p, kind: null, exists: true, referenced: null, pages: [], inside: [] }, true))}
            </ul>
            {typing && (
              <div className="site-switch-add">
                <label className="site-field">
                  ほかに写す・外すファイル（サイトの根からの道）
                  <input value={typedPath} onChange={(ev) => setTypedPath(ev.target.value)} placeholder="例：logo-check.html" autoComplete="off" data-testid="site-switch-path" />
                  {typedPathError && <span className="site-field-error">{typedPathError}</span>}
                </label>
                <button type="button" className="secondary" onClick={addPath} data-testid="site-switch-path-add">
                  足す
                </button>
              </div>
            )}
          </section>

          <section className="site-switch-part" aria-labelledby="site-switch-posts">
            <h5 id="site-switch-posts">ブログの記事</h5>
            <p className="hint">今のサイトの記事 {preview.move.length} 件は、そのまま新しい公開中へ移ります（記事の URL は変わりません）。</p>
            {choosePosts.length > 0 && (
              <>
                <p>
                  「{toLabel}」で書いた記事です。1 件ずつ、残す（公開中のブログに入る）か消すかを選んでください。{undecided > 0 && <strong>あと {undecided} 件</strong>}
                </p>
                <ul className="site-switch-list">
                  {choosePosts.map((p) => (
                    <li key={p.id} className="site-switch-file" data-testid="site-switch-post" data-post={p.id}>
                      <span className="site-switch-path">
                        {p.title}
                        <span className="site-switch-note">{p.published ? '（試しの場所に公開中）' : '（下書き）'}</span>
                      </span>
                      <span className="site-switch-choices" role="radiogroup" aria-label={`記事「${p.title}」をどうするか`}>
                        {(['keep', 'drop'] as const).map((v) => (
                          <label key={v} className="status-option">
                            <input type="radio" name={`post-${p.id}`} checked={posts[p.id] === v} onChange={() => setPosts({ ...posts, [p.id]: v })} />
                            {v === 'keep' ? '残す' : '消す（削除した記事へ）'}
                          </label>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {deletedPosts.length > 0 && <p className="hint">「{toLabel}」で削除した記事 {deletedPosts.length} 件は、消すものとして扱います。</p>}
          </section>

          {(pendingWords(preview.pending.from) || pendingWords(preview.pending.to)) && (
            <section className="site-switch-part" aria-labelledby="site-switch-pending">
              <h5 id="site-switch-pending">残っているもの（残っていても入れ替えられます）</h5>
              <ul className="site-manage-details">
                {pendingWords(preview.pending.from) && (
                  <li>
                    「{preview.from?.label ?? live.label}」：{pendingWords(preview.pending.from)}
                  </li>
                )}
                {pendingWords(preview.pending.to) && (
                  <li>
                    「{toLabel}」：{pendingWords(preview.pending.to)}
                  </li>
                )}
              </ul>
            </section>
          )}

          {preview.stubs && preview.stubs.count > 0 && (
            <section className="site-switch-part" aria-labelledby="site-switch-stubs" data-testid="site-switch-stubs">
              <h5 id="site-switch-stubs">案内ページ {preview.stubs.count} 件</h5>
              <p className="hint">新しいサイトに無くなるページの場所には、過去のフォルダの同じページへ移る小さな案内ページを置きます。</p>
              {preview.stubs.sample.length > 0 && (
                <details>
                  <summary>例を見る</summary>
                  <ul className="site-manage-details">
                    {preview.stubs.sample.map((s) => (
                      <li key={s}>{s}</li>
                    ))}
                  </ul>
                </details>
              )}
            </section>
          )}

          {preview.ready && !stale && (
            <section className="site-switch-part site-switch-go" aria-labelledby="site-switch-go">
              <h5 id="site-switch-go">入れ替える</h5>
              <p>入れ替えると、公開中のサイトがすぐに「{toLabel}」になります。数分かかることがあります。あとから「この入れ替えを取り消す」で戻せます。</p>
              <label className="site-field">
                確かめのため、公開する年のサイトの名札「{toLabel}」を打ってください
                <input value={typedLabel} onChange={(ev) => setTypedLabel(ev.target.value)} autoComplete="off" data-testid="site-switch-confirm" />
              </label>
              <div className="site-form-actions">
                <button type="button" onClick={() => void run()} disabled={!canSwitch} data-testid="site-switch-submit">
                  {busy ? '入れ替えています…' : '入れ替える'}
                </button>
              </div>
            </section>
          )}
        </div>
      )}
      {waiting && (
        <p className="status loading" data-testid="site-switch-waiting">
          {waiting}
        </p>
      )}
      {error && (
        <p className="status error" role="alert" data-testid="site-switch-error">
          {error}
        </p>
      )}
    </div>
  );
}
