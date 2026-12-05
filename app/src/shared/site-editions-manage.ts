import { siteEditionsOf, type SiteEditorEdition } from './site-editor.js';

// Managing the site's editions from the Webサイト tab (2026-12-05, 来年のWebサイト「システム内で完結」v1 §3, §4): the
// access administrators make next year's site, change its settings, theme and data types, switch it in and take a
// switch back. The editor's server (WebGenEngine) does each; this file reads its answers, says its refusals in the
// tab's words, tells what happened when no answer came (the list's `switching` and `lastSwitch`), and keeps the theme
// and the data types whole while a form changes a part of them. Nothing here talks to a server.

/** One edition as the managing list shows it (GET /api/editions, v1 §3.1). Times are milliseconds. */
export interface SiteEditionRow extends SiteEditorEdition {
  createdAt: number | null;
  /** When it was last switched in or out (made live, made past, or back by an undo). */
  switchedAt: number | null;
  /** Its folder of the site, for a past one. */
  archivePath: string | null;
}

/** The newest switch (v1 §3.1): what was switched, where the past one went, and whether it was taken back. */
export interface SiteLastSwitch {
  n: number;
  from: string;
  to: string;
  archivePath: string;
  at: number;
  undone: boolean;
  undoneAt: number | null;
}

export interface SiteEditionsState {
  /** The live one first, then those being prepared, then the past ones (siteEditionsOf); none without one live. */
  editions: SiteEditionRow[];
  /**
   * The editor's server has the ways of managing editions (v1 §3, WebGenEngine #67): its list says `switching`. One
   * before them (8043c0d) can make, switch and take a switch back, but knows no settings, theme, types, taking off,
   * retire or the pages that send on; the tab offers nothing there (it would switch without what was chosen).
   */
  manageable: boolean;
  /** A switch (or another write that holds the server's lock) is running now. */
  switching: boolean;
  lastSwitch: SiteLastSwitch | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The list as the managing part reads it; an edition the tab cannot name is left out, as on the tab. */
export function siteEditionsStateOf(answer: unknown): SiteEditionsState {
  const o = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {};
  const raw = Array.isArray(o.editions) ? (o.editions as unknown[]) : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const e of raw) if (e && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string' && !byId.has((e as { id: string }).id)) byId.set((e as { id: string }).id, e as Record<string, unknown>);
  const editions = siteEditionsOf(answer).map((e): SiteEditionRow => {
    const r = byId.get(e.id) ?? {};
    return { ...e, createdAt: num(r.createdAt), switchedAt: num(r.switchedAt), archivePath: e.state === 'past' ? str(r.archivePath) : null };
  });
  const l = o.lastSwitch && typeof o.lastSwitch === 'object' ? (o.lastSwitch as Record<string, unknown>) : null;
  const n = num(l?.n);
  const lastSwitch: SiteLastSwitch | null =
    l && n !== null && str(l.from) && str(l.to)
      ? { n, from: l.from as string, to: l.to as string, archivePath: str(l.archivePath) ?? '', at: num(l.at) ?? 0, undone: l.undone === true, undoneAt: num(l.undoneAt) }
      : null;
  return { editions, manageable: typeof o.switching === 'boolean', switching: o.switching === true, lastSwitch };
}

// ---------------------------------------------------------------- what may be typed

/** A new edition's id (WebGenEngine's Editions::ID): 32 characters at most there. */
export const SITE_NEW_EDITION_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SITE_EDITION_LABEL_MAX = 60;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function siteEditionIdProblem(id: string, taken: string[]): string | null {
  if (id === '') return 'id を入れてください（例：2027）。';
  if (!SITE_NEW_EDITION_ID.test(id)) return 'id は英小文字か数字で始め、英小文字・数字・ハイフンで 32 文字までにしてください（例：2027）。';
  if (taken.includes(id)) return 'その id の年のサイトはもうあります。別の id にしてください。';
  return null;
}

export function siteEditionLabelProblem(label: string): string | null {
  const t = label.trim();
  if (t === '') return '名札を入れてください（例：2027 年のサイト）。';
  if ([...t].length > SITE_EDITION_LABEL_MAX || CONTROL.test(t)) return `名札は 1 行で、${SITE_EDITION_LABEL_MAX} 文字までにしてください。`;
  return null;
}

/** The folder the live site is kept in at a switch (WebGenEngine's Editions::validArchivePath). */
export function siteArchivePathProblem(path: string): string | null {
  if (path === '') return '過去のフォルダの名前を入れてください（例：2026）。';
  if (!/^[a-z0-9][a-z0-9-]{0,63}(?:\/[a-z0-9][a-z0-9-]{0,63})?$/.test(path) || ['media', 'blog', '_wge'].includes(path.split('/')[0]!)) {
    return '過去のフォルダの名前は、英小文字・数字・ハイフンの名前 1 つか 2 つ（「2026」や「archive/2026」）にしてください。media・blog・_wge では始められません。';
  }
  return null;
}

/** A path from the site's root, typed by hand for the files outside the editor's to copy or take off at a switch. */
export function siteRootPathOf(typed: string): string | null {
  const p = typed.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (p === '' || p.length > 300 || CONTROL.test(p) || p.split('/').some((s) => s === '' || s === '.' || s === '..') || /[\s"'<>\\?#%]/.test(p)) return null;
  return p;
}

// ---------------------------------------------------------------- the editor's server's words

/** What the editor's server says to a change (its answer's `reason` and `message`), and what came with it. */
export interface SiteManageAnswer {
  ok?: boolean;
  reason?: string;
  message?: string;
  key?: string;
  [k: string]: unknown;
}

const REASONS: Record<string, string> = {
  'bad-request': '送った内容の形が正しくありません。画面を読み込み直して、もう一度試してください。',
  busy: 'ほかの入れ替えか保存かバックアップが動いています。少し待ってから、もう一度試してください。',
  'edition-switching': 'サイトの入れ替えの最中です。終わってから、もう一度試してください。',
  'edition-exists': 'その id の年のサイトはもうあります。別の id にしてください。',
  'edition-folder': 'その id の前のフォルダがサーバーに残っています。システム課に片付けを頼んでから作ってください。',
  'edition-id': 'id は英小文字か数字で始め、英小文字・数字・ハイフンで 32 文字までにしてください（例：2027）。',
  'edition-label': `名札は 1 行で、${SITE_EDITION_LABEL_MAX} 文字までにしてください。`,
  'first-needed': '今のサイトにも id と名札を付けてください。',
  'site-settings': 'サイトの設定に使えない値があります。',
  'edition-unknown': 'その年のサイトが見つかりません。一覧を読み込み直してください。',
  'edition-first-settings': '最初の年のサイトの設定は、サーバーの設定で決まっています。画面からは変えられません。',
  'edition-past': '過去のサイトは直せません。',
  'edition-not-preparing': '外せるのは、準備中の年のサイトだけです。',
  'edition-first': '最初の年のサイトは外せません。',
  'confirm-needed': '確かめのために打った id が違います。外す年のサイトの id をそのまま打ってください。',
  'theme-invalid': 'テーマに使えない値があります。',
  'theme-stylesheet': '書体の読み込み先は、この画面では変えられません。書体は「書体」の画面で選んでください。',
  'theme-changed': 'ほかの人が先にテーマを変えました。「読み込み直す」を押してから、もう一度直してください。',
  'types-invalid': 'データの型に使えない書き方があります。',
  'types-changed': 'ほかの人が先にデータの型を変えました。「読み込み直す」を押してから、もう一度直してください。',
  'not-a-site': 'ページのサイト（サイトの名前があるもの）ではないため、この操作は使えません。設定で「サイトの名前」を入れてください。',
  'not-ready': '入れ替えの準備が整っていません。下見をやり直して、問題を直してください。',
  'nothing-to-undo': '取り消せる入れ替えがありません。',
  'switch-changed': '入れ替えのあとに年のサイトの状態が変わったため、取り消せません。システム課に知らせてください。',
  'edition-unserved': 'サーバーの設定に誤りがあり、年のサイトを開けません。システム課に知らせてください。',
  'backup-failed': '入れ替えの前のバックアップを取れませんでした。何も変えていません。システム課に知らせてください。',
  storage: 'サーバーに保存できませんでした。システム課に知らせてください。',
  'not-found': '編集サーバーの版が古く、この操作はまだ使えません。システム課に知らせてください。',
  method: '編集サーバーの版が古く、この操作はまだ使えません。システム課に知らせてください。',
  unavailable: 'Webサイトの編集サーバーにつながりません。しばらくしてからもう一度試してください。続くときはシステム課に知らせてください。',
};

/**
 * A refusal in the tab's words. The app's own refusals (forbidden, unauthenticated) are said by the app already; for a
 * reason the tab has no words of its own, the server's message, else a general line.
 */
export function siteManageRefusal(answer: SiteManageAnswer | null | undefined, fallback = 'うまくいきませんでした。もう一度試してください。'): string {
  const reason = answer?.reason;
  const message = typeof answer?.message === 'string' && answer.message !== '' ? answer.message : null;
  if (reason === 'forbidden' || reason === 'unauthenticated') return message ?? fallback;
  // A path that cannot be taken off the root is refused before the look (422 retire-path, WebGenEngine #67), with it.
  if (reason === 'retire-path') return siteSwitchProblemWords({ reason, ...(message ? { message } : {}), ...(typeof answer?.path === 'string' ? { path: answer.path } : {}) });
  const words = reason ? REASONS[reason] : undefined;
  if (!words) return message ?? fallback;
  // The server's detail where the words say only what kind of problem it is.
  if ((reason === 'site-settings' || reason === 'theme-invalid' || reason === 'types-invalid' || reason === 'storage') && message) return `${words}（${answer?.key ? `${answer.key}：` : ''}${message}）`;
  return words;
}

/** A problem of the look before a switch (or before taking it back), with what it is about. */
export interface SiteSwitchProblem {
  reason: string;
  message?: string;
  path?: string;
  id?: string;
  ids?: string[];
}

/** A problem of the look before a switch, in the tab's words. */
export function siteSwitchProblemWords(p: SiteSwitchProblem): string {
  const path = p.path ? `「${p.path}」` : '';
  const id = p.id ? `「${p.id}」` : '';
  switch (p.reason) {
    case 'not-preparing':
      return '入れ替えられるのは、準備中の年のサイトだけです。';
    case 'archive-path':
      return '過去のフォルダの名前は、英小文字・数字・ハイフンの名前 1 つか 2 つにしてください（例：2026）。media・blog・_wge では始められません。';
    case 'archive-taken':
      return `過去のフォルダの名前がもう使われています。別の名前にしてください。${p.message ? `（${p.message}）` : ''}`;
    case 'path-reserved':
      return `新しく公開するページ${path}の場所が、過去のフォルダと重なります。そのページの書き出し先を変えるか、過去のフォルダの名前を変えてください。`;
    case 'path-occupied':
      return `サイトの根に、編集サーバーが書いていないファイル${path}があり、新しく公開するページとぶつかります。システム課に知らせてください。`;
    case 'copy-path':
      return `${path}は過去のフォルダへ写せません。${p.message ?? ''}`;
    case 'retire-path':
      return `${path}は根から外せません。${p.message ?? ''}`;
    case 'blog-needed':
      return '今のサイトのブログの記事を移す先にブログがありません。新しいサイトの「設定」で「ブログの名前」を入れてください。';
    case 'post-unknown':
      return `準備中のサイトに記事${id}がありません。下見をやり直してください。`;
    case 'post-decision':
      return p.id ? `記事${id}が「残す」と「消す」の両方になっています。` : '準備中のサイトの記事を、1 件ずつ「残す」か「消す」か選んでください。';
    case 'post-conflict':
      return `記事${id}と同じ id のページが、もう一方のサイトにあります。システム課に知らせてください。`;
    case 'retired-missing':
      return `入れ替えで根から外したファイル${path}の控えがサーバーに無いため、根に戻せません。システム課に知らせてください。`;
    case 'edition-unserved':
      return 'サーバーの設定に誤りがあり、年のサイトを開けません。システム課に知らせてください。';
    case 'not-a-site':
      return '入れ替えられるのは、ページのサイト（サイトの名前があるもの）どうしだけです。';
    default:
      return p.message ?? `問題があります（${p.reason}）。`;
  }
}

export function siteSwitchProblemsOf(value: unknown): SiteSwitchProblem[] {
  if (!Array.isArray(value)) return [];
  const out: SiteSwitchProblem[] = [];
  for (const v of value) {
    if (!v || typeof v !== 'object' || typeof (v as { reason?: unknown }).reason !== 'string') continue;
    const p = v as Record<string, unknown>;
    out.push({
      reason: p.reason as string,
      ...(typeof p.message === 'string' ? { message: p.message } : {}),
      ...(typeof p.path === 'string' ? { path: p.path } : {}),
      ...(typeof p.id === 'string' ? { id: p.id } : {}),
      ...(Array.isArray(p.ids) ? { ids: p.ids.filter((x): x is string => typeof x === 'string') } : {}),
    });
  }
  return out;
}

// ---------------------------------------------------------------- the look before a switch

export interface SiteSwitchPost {
  id: string;
  title: string;
  published: boolean;
  deleted: boolean;
  decision?: 'keep' | 'drop' | 'undecided';
}

export interface SiteSwitchPending {
  schedules: number;
  requests: number;
  unpublished: number;
  changed: number;
}

/** The look before a switch (POST …/switch/preview, WebGenEngine's editions.md §9 and v1 §3.6), as far as it came. */
export interface SiteSwitchPreview {
  ready: boolean;
  /** The reason of a look that could not be made at all (400, 404). */
  reason: string | null;
  message: string | null;
  from: { id: string; label: string } | null;
  to: { id: string; label: string } | null;
  archive: { path: string; url: string | null } | null;
  problems: SiteSwitchProblem[];
  outside: { path: string; exists: boolean; pages: string[] }[];
  /**
   * What of the root may be copied or taken off (WebGenEngine #67 `rootOther`): files and folders not the editor's,
   * each saying whether a live page points to it; at most 200, in the order of their paths. Null from an editor's
   * server without it.
   */
  rootOther: { path: string; kind: 'file' | 'dir'; referenced: boolean }[] | null;
  /** There were more than rootOther lists: the rest are named by typing their paths. */
  rootOtherTruncated: boolean;
  copy: string[];
  retire: string[];
  move: SiteSwitchPost[];
  prepared: SiteSwitchPost[];
  pending: { from: SiteSwitchPending | null; to: SiteSwitchPending | null };
  stubs: { count: number; sample: string[] } | null;
}

const said = (v: unknown): { id: string; label: string } | null => {
  if (typeof v === 'string' && v !== '') return { id: v, label: v };
  if (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') {
    const o = v as { id: string; label?: unknown };
    return { id: o.id, label: typeof o.label === 'string' && o.label.trim() ? o.label.trim() : o.id };
  }
  return null;
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const pendingOf = (v: unknown): SiteSwitchPending | null => {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return { schedules: num(o.schedules) ?? 0, requests: num(o.requests) ?? 0, unpublished: num(o.unpublished) ?? 0, changed: num(o.changed) ?? 0 };
};
const postsOf = (v: unknown): SiteSwitchPost[] =>
  Array.isArray(v)
    ? v.flatMap((p) => {
        if (!p || typeof p !== 'object' || typeof (p as { id?: unknown }).id !== 'string') return [];
        const o = p as Record<string, unknown>;
        const decision = o.decision === 'keep' || o.decision === 'drop' || o.decision === 'undecided' ? o.decision : undefined;
        return [{ id: o.id as string, title: typeof o.title === 'string' && o.title.trim() ? o.title.trim() : (o.id as string), published: o.published === true, deleted: o.deleted === true, ...(decision ? { decision } : {}) }];
      })
    : [];

/**
 * The look as the tab reads it. A look that could not be made (400, 404) has only a reason; one whose editions could
 * not be opened has their ids as strings and no lists; the retire list and the stubs come only from an editor's server
 * that has them (v1 §3.6).
 */
export function siteSwitchPreviewOf(answer: unknown): SiteSwitchPreview {
  const o = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {};
  const posts = o.posts && typeof o.posts === 'object' ? (o.posts as Record<string, unknown>) : {};
  const pending = o.pending && typeof o.pending === 'object' ? (o.pending as Record<string, unknown>) : {};
  const archive = o.archive && typeof o.archive === 'object' && typeof (o.archive as { path?: unknown }).path === 'string' ? (o.archive as { path: string; url?: unknown }) : null;
  const stubs = o.stubs && typeof o.stubs === 'object' ? (o.stubs as Record<string, unknown>) : null;
  const outside = Array.isArray(o.outside)
    ? o.outside.flatMap((x) => (x && typeof x === 'object' && typeof (x as { path?: unknown }).path === 'string' ? [{ path: (x as { path: string }).path, exists: (x as { exists?: unknown }).exists !== false, pages: strings((x as { pages?: unknown }).pages) }] : []))
    : [];
  const rootOther = Array.isArray(o.rootOther)
    ? o.rootOther.flatMap((x) => {
        if (!x || typeof x !== 'object' || typeof (x as { path?: unknown }).path !== 'string') return [];
        const r = x as { path: string; kind?: unknown; referenced?: unknown };
        return [{ path: r.path, kind: r.kind === 'dir' ? ('dir' as const) : ('file' as const), referenced: r.referenced === true }];
      })
    : null;
  // The retire list as accepted: a list of paths, or {paths} (the form is not fixed by v1 §3.6).
  const retire = Array.isArray(o.retire) ? strings(o.retire) : o.retire && typeof o.retire === 'object' ? strings((o.retire as { paths?: unknown }).paths) : [];
  return {
    ready: o.ready === true,
    reason: o.ok === false && typeof o.reason === 'string' ? o.reason : null,
    message: typeof o.message === 'string' ? o.message : null,
    from: said(o.from),
    to: said(o.to),
    archive: archive ? { path: archive.path, url: typeof archive.url === 'string' && /^https?:\/\//.test(archive.url) ? archive.url : null } : null,
    problems: siteSwitchProblemsOf(o.problems),
    outside,
    rootOther,
    rootOtherTruncated: o.rootOtherTruncated === true,
    copy: strings(o.copy),
    retire,
    move: postsOf(posts.move),
    prepared: postsOf(posts.prepared),
    pending: { from: pendingOf(pending.from), to: pendingOf(pending.to) },
    stubs: stubs ? { count: num(stubs.count) ?? 0, sample: strings(stubs.sample).slice(0, 20) } : null,
  };
}

/** One row of the files outside the editor's on the look of a switch: a thing of the root, or a path a page points to. */
export interface SiteSwitchFileRow {
  path: string;
  /** A file or a folder of the root (rootOther); null for a path only a page names (outside). */
  kind: 'file' | 'dir' | null;
  /** It is at the root (a path a page names may not be). Only these can be copied or taken off. */
  exists: boolean;
  /** A live page points to it (or into it); null when the editor's server did not say. */
  referenced: boolean | null;
  /** The pages that point to it. */
  pages: string[];
  /** For a folder: the paths in it the pages point to, and from which pages. */
  inside: { path: string; pages: string[] }[];
}

/**
 * The rows the look lists to choose for (WebGenEngine #67): every thing of the root (rootOther) and every path the live
 * pages point to (outside), one row for one path; a path in a folder listed is said under the folder's row (copying or
 * taking off the folder takes it too). In the order of their paths. From an editor's server without rootOther, the
 * paths pointed to only.
 */
export function siteSwitchFileRows(preview: SiteSwitchPreview): SiteSwitchFileRow[] {
  const rows = new Map<string, SiteSwitchFileRow>();
  for (const r of preview.rootOther ?? []) rows.set(r.path, { path: r.path, kind: r.kind, exists: true, referenced: r.referenced, pages: [], inside: [] });
  const dirs = [...rows.values()].filter((r) => r.kind === 'dir');
  for (const o of preview.outside) {
    const same = rows.get(o.path);
    if (same) {
      same.pages = o.pages;
      continue;
    }
    const dir = dirs.find((d) => o.path.startsWith(`${d.path}/`));
    if (dir) {
      dir.inside.push({ path: o.path, pages: o.pages });
      continue;
    }
    rows.set(o.path, { path: o.path, kind: null, exists: o.exists, referenced: preview.rootOther === null ? null : true, pages: o.pages, inside: [] });
  }
  return [...rows.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The prepared posts that need a choice: those not deleted there (a deleted one goes as dropped, never asked). */
export function siteSwitchPostsToChoose(preview: SiteSwitchPreview): SiteSwitchPost[] {
  return preview.prepared.filter((p) => !p.deleted);
}

/** What one asks a switch to do (its look and itself are sent the same body). */
export interface SiteSwitchChoice {
  archivePath: string;
  /** Per path from the root outside the editor's ledger: copy it to the past folder, or take it off the root too. */
  files: Record<string, 'copy' | 'retire'>;
  /** Per prepared post: keep it (it goes live) or drop it (marked deleted). */
  posts: Record<string, 'keep' | 'drop'>;
}

export function siteSwitchBody(choice: SiteSwitchChoice): { archivePath: string; copy: string[]; retire: string[]; keepPosts: string[]; dropPosts: string[] } {
  const files = Object.entries(choice.files).sort(([a], [b]) => a.localeCompare(b));
  const posts = Object.entries(choice.posts).sort(([a], [b]) => a.localeCompare(b));
  return {
    archivePath: choice.archivePath.trim(),
    copy: files.filter(([, v]) => v === 'copy').map(([p]) => p),
    retire: files.filter(([, v]) => v === 'retire').map(([p]) => p),
    keepPosts: posts.filter(([, v]) => v === 'keep').map(([p]) => p),
    dropPosts: posts.filter(([, v]) => v === 'drop').map(([p]) => p),
  };
}

// ---------------------------------------------------------------- when no answer came

/**
 * What the list says of a change whose answer did not come (a lost connection, the app's wait over): the editor's
 * server runs its writes on to the end (v1 §3.7), so the list read again tells.
 */
export type SiteManageOutcome = 'done' | 'running' | 'not-done';

/** A switch to $to: done when a newer switch to it is recorded than the one before it was asked. */
export function siteSwitchOutcome(before: SiteLastSwitch | null, after: SiteEditionsState, to: string): SiteManageOutcome {
  const last = after.lastSwitch;
  if (last && (before === null || last.n > before.n) && last.to === to && !last.undone) return 'done';
  return after.switching ? 'running' : 'not-done';
}

/** Taking switch $before back: done when that switch is marked as taken back. */
export function siteUndoOutcome(before: SiteLastSwitch, after: SiteEditionsState): SiteManageOutcome {
  const last = after.lastSwitch;
  if (last && last.n === before.n && last.undone) return 'done';
  return after.switching ? 'running' : 'not-done';
}

/** Making an edition: done when it is listed. */
export function siteCreateOutcome(after: SiteEditionsState, id: string): SiteManageOutcome {
  if (after.editions.some((e) => e.id === id)) return 'done';
  return after.switching ? 'running' : 'not-done';
}

/** Taking an edition off: done when it is no longer listed. */
export function siteRemoveOutcome(after: SiteEditionsState, id: string): SiteManageOutcome {
  if (after.editions.length > 0 && !after.editions.some((e) => e.id === id)) return 'done';
  return after.switching ? 'running' : 'not-done';
}

/** The same JSON value, whatever the order of an object's keys. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

// ---------------------------------------------------------------- the site's settings (v1 §3.2)

export const SITE_SETTING_KEYS = ['name', 'nameEn', 'nameJa', 'langs', 'icon', 'image', 'pageType', 'blogTitle'] as const;
export type SiteSettingKey = (typeof SITE_SETTING_KEYS)[number];
export type SiteSettings = Record<SiteSettingKey, string>;

/** The settings as read (every key a string, "" for none). */
export function siteSettingsOf(value: unknown): SiteSettings {
  const o = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return Object.fromEntries(SITE_SETTING_KEYS.map((k) => [k, typeof o[k] === 'string' ? (o[k] as string).trim() : ''])) as SiteSettings;
}

const SHARED = /^(?:\/[^\s"<>]*|https?:\/\/[^\s"<>]+)$/;

/**
 * The problems of the settings, by the rules WebGenEngine reads them with (Editions::checkSettings), or none. Against the
 * settings as read ($before), also what WebGenEngine refuses because the kind of site would change (#67): a name given
 * or taken away, a blog's name taken away. A blog's name given to a site is let through (the editor's server allows it
 * only while no page would become a post, which it alone can tell).
 */
export function siteSettingsProblems(s: SiteSettings, before?: SiteSettings): Partial<Record<SiteSettingKey, string>> {
  const out: Partial<Record<SiteSettingKey, string>> = {};
  const oneLine = (v: string, max: number) => [...v].length <= max && !CONTROL.test(v);
  if (before && before.name === '') {
    // A blog alone (no name) stays one.
    if (s.name !== '') out.name = 'このサイトはブログだけの形なので、サイトの名前は付けられません（サイトの種類が変わるため）。';
  } else if (s.name === '') out.name = before ? 'サイトの名前は空にできません（サイトの種類が変わるため）。' : 'サイトの名前を入れてください。';
  else if (!oneLine(s.name, 120)) out.name = '1 行で 120 文字までにしてください。';
  if (before && before.blogTitle !== '' && s.blogTitle === '') out.blogTitle = 'ブログの名前は空にできません（サイトの種類が変わるため）。';
  else if (s.blogTitle !== '' && !oneLine(s.blogTitle, 120)) out.blogTitle = '1 行で 120 文字までにしてください。';
  if (s.langs !== '' && s.langs !== 'ja,en' && s.langs !== 'en,ja') out.langs = '言語は「日本語だけ」「日本語と英語」「英語と日本語」から選んでください。';
  if (s.nameEn !== '' && !oneLine(s.nameEn, 120)) out.nameEn = '1 行で 120 文字までにしてください。';
  if (s.nameJa !== '' && !oneLine(s.nameJa, 120)) out.nameJa = '1 行で 120 文字までにしてください。';
  for (const k of ['icon', 'image'] as const) {
    if (s[k] !== '' && (s[k].length > 2000 || !SHARED.test(s[k]))) out[k] = 'サイトの根からの道（/img/icon.png の形）か、http:// か https:// で始まるアドレスにしてください。';
  }
  if (s.pageType !== '' && s.pageType !== 'website' && s.pageType !== 'article') out.pageType = '「website」か「article」にしてください。';
  return out;
}

// ---------------------------------------------------------------- the theme (v1 §3.4, WebGenEngine's rendering.md §4)

export type SiteTheme = Record<string, unknown>;

/** A form's field of the theme: where it is (group.key, or a key of its own), what it is called, and what it takes. */
export interface SiteThemeField {
  path: [string] | [string, string];
  label: string;
  kind: 'color' | 'length' | 'breakpoint' | 'size' | 'lineHeight' | 'weight' | 'choice';
  optional?: boolean;
  /** For a choice: its values and their words. */
  choices?: [string, string][];
}

export const SITE_THEME_GROUPS: { title: string; hint?: string; fields: SiteThemeField[] }[] = [
  {
    title: '色',
    fields: [
      { path: ['color', 'text'], label: '文字', kind: 'color' },
      { path: ['color', 'background'], label: 'ページの地', kind: 'color' },
      { path: ['color', 'subtle'], label: '薄い地（区画・表）', kind: 'color' },
      { path: ['color', 'primary'], label: '主な色（ボタン・リンク）', kind: 'color' },
      { path: ['color', 'on-primary'], label: '主な色の上の文字', kind: 'color' },
      { path: ['color', 'inverse'], label: '濃い地（ヘッダー・フッターなど）', kind: 'color' },
      { path: ['color', 'on-inverse'], label: '濃い地の上の文字', kind: 'color' },
      { path: ['color', 'border'], label: '線', kind: 'color', optional: true },
      { path: ['color', 'muted'], label: '控えめな文字', kind: 'color', optional: true },
      { path: ['color', 'notice'], label: 'お知らせ枠の地', kind: 'color', optional: true },
      { path: ['color', 'notice-border'], label: 'お知らせ枠の線', kind: 'color', optional: true },
      { path: ['color', 'alert'], label: '注意の文字', kind: 'color', optional: true },
      { path: ['color', 'marker'], label: 'マーカー', kind: 'color', optional: true },
    ],
  },
  {
    title: '文字の大きさと行間',
    fields: [
      { path: ['fontSize', 'sm'], label: '小さい文字', kind: 'length' },
      { path: ['fontSize', 'md'], label: '本文の文字', kind: 'length' },
      { path: ['fontSize', 'lg'], label: '大きい文字', kind: 'length' },
      { path: ['font', 'lineHeight'], label: '本文の行間（1〜3.99）', kind: 'lineHeight', optional: true },
      { path: ['font', 'buttonWeight'], label: 'ボタンの文字の太さ', kind: 'weight', optional: true },
    ],
  },
  {
    title: '余白',
    fields: [
      { path: ['space', 'none'], label: 'なし', kind: 'length' },
      { path: ['space', 'xs'], label: 'ごく小', kind: 'length' },
      { path: ['space', 'sm'], label: '小', kind: 'length' },
      { path: ['space', 'md'], label: '中', kind: 'length' },
      { path: ['space', 'lg'], label: '大', kind: 'length' },
      { path: ['space', 'xl'], label: '特大', kind: 'length' },
      { path: ['space', '2xl'], label: '最大', kind: 'length' },
    ],
  },
  {
    title: '幅と角',
    fields: [
      { path: ['width', 'narrow'], label: '狭い本文の幅', kind: 'length' },
      { path: ['width', 'normal'], label: '本文の幅', kind: 'length' },
      { path: ['width', 'wide'], label: '広い本文の幅', kind: 'length' },
      { path: ['breakpoint'], label: 'スマホの形に変える幅', kind: 'breakpoint' },
      { path: ['radius'], label: '角の丸み', kind: 'length' },
    ],
  },
  {
    title: '飾り',
    fields: [
      { path: ['decor', 'heading2'], label: '見出し 2', kind: 'choice', optional: true, choices: [['plain', '飾りなし'], ['rule', '主な色の文字と下の線']] },
      { path: ['decor', 'shadow'], label: 'カードの影', kind: 'choice', optional: true, choices: [['soft', '影あり'], ['none', '影なし']] },
      { path: ['decor', 'header'], label: 'ヘッダー', kind: 'choice', optional: true, choices: [['static', 'ページと一緒に流れる'], ['sticky', '画面の上に留める']] },
    ],
  },
  {
    title: 'ロゴの大きさ（正方形の枠の 1 辺）',
    fields: [
      { path: ['logo', 'lg'], label: '大', kind: 'size', optional: true },
      { path: ['logo', 'md'], label: '中', kind: 'size', optional: true },
      { path: ['logo', 'sm'], label: '小', kind: 'size', optional: true },
    ],
  },
];

const THEME_RULES: Record<SiteThemeField['kind'], { re: RegExp; words: string }> = {
  color: { re: /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/, words: '#rrggbb の形（#rgb・#rrggbbaa も可）にしてください。' },
  length: { re: /^(?:0|[0-9]+(?:\.[0-9]+)?(?:rem|em|px|%))$/, words: '0 か、数と単位（rem・em・px・%）にしてください（例：1rem）。' },
  breakpoint: { re: /^[0-9]+(?:\.[0-9]+)?(?:rem|em|px)$/, words: '数と単位（rem・em・px）にしてください（例：40rem）。' },
  size: { re: /^[0-9]+(?:\.[0-9]+)?(?:rem|em|px)$/, words: '数と単位（rem・em・px）にしてください（例：6.5rem）。' },
  lineHeight: { re: /^[1-3](?:\.[0-9]{1,2})?$/, words: '1〜3.99 の数（小数は 2 桁まで）にしてください（例：1.7）。' },
  weight: { re: /^[1-9]00$/, words: '100〜900 の 100 刻みにしてください。' },
  choice: { re: /^.+$/, words: '選んでください。' },
};

/** The field's value in a theme ("" when it has none). */
export function siteThemeValue(theme: SiteTheme, path: SiteThemeField['path']): string {
  const v = path.length === 1 ? theme[path[0]] : (theme[path[0]] as Record<string, unknown> | undefined)?.[path[1]];
  return typeof v === 'string' ? v : '';
}

/**
 * The theme with one field set. Everything else stays as it was read (the fonts, their stylesheet, a key this form
 * does not know): the editor's server replaces the whole file. An optional field left empty is taken out, and a group
 * of optional fields left empty with it.
 */
export function withSiteThemeValue(theme: SiteTheme, field: SiteThemeField, value: string): SiteTheme {
  const next = structuredClone(theme);
  if (field.path.length === 1) {
    next[field.path[0]] = value;
    return next;
  }
  const [group, key] = field.path;
  const values = { ...((next[group] as Record<string, unknown> | undefined) ?? {}) };
  if (value === '' && field.optional) delete values[key];
  else values[key] = value;
  if (Object.keys(values).length === 0 && (group === 'decor' || group === 'logo')) delete next[group];
  else next[group] = values;
  return next;
}

/** The fields whose value the editor's server would refuse (rendering.md §4), by "group.key". */
export function siteThemeProblems(theme: SiteTheme): Record<string, string> {
  const out: Record<string, string> = {};
  for (const g of SITE_THEME_GROUPS) {
    for (const f of g.fields) {
      const v = siteThemeValue(theme, f.path);
      if (v === '' && f.optional) continue;
      if (f.kind === 'choice' ? !(f.choices ?? []).some(([c]) => c === v) : !THEME_RULES[f.kind].re.test(v)) out[f.path.join('.')] = v === '' ? '値を入れてください。' : THEME_RULES[f.kind].words;
    }
  }
  return out;
}

/** A colour the colour picker can show (#rrggbb), or null (#rrggbbaa keeps its text, the picker shows its colour). */
export function siteColorForPicker(value: string): string | null {
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(value);
  if (!m) return null;
  const h = m[1]!;
  if (h.length === 3) return `#${[...h].map((c) => c + c).join('')}`.toLowerCase();
  return `#${h.slice(0, 6)}`.toLowerCase();
}

/** A colour chosen in the picker, written over $previous: the alpha of a #rrggbbaa stays. */
export function siteColorFromPicker(picked: string, previous: string): string {
  const alpha = /^#[0-9a-fA-F]{8}$/.test(previous) ? previous.slice(7) : '';
  return `${picked.toLowerCase()}${alpha}`;
}

// ---------------------------------------------------------------- the data types (v1 §3.5, WebGenEngine's data.md §2)

export interface SiteTypeField {
  name: string;
  label: string;
  type: string;
  required?: boolean;
  max?: number;
  values?: string[];
  to?: string;
  [k: string]: unknown;
}

export interface SiteType {
  id: string;
  label: string;
  title?: string;
  fields: SiteTypeField[];
  sort?: string[];
  card?: Record<string, string | string[]>;
  [k: string]: unknown;
}

export interface SiteTypes {
  version: 1;
  types: SiteType[];
  [k: string]: unknown;
}

export const SITE_FIELD_KINDS: [string, string][] = [
  ['text', '1 行の文字'],
  ['longtext', '長い文'],
  ['choice', '選択肢'],
  ['image', '画像'],
  ['url', 'リンク（URL）'],
  ['int', '整数'],
  ['ref', 'ほかの型の件'],
];

/** Where on a card a field may go, with the kinds it takes (Data::CARD). */
export const SITE_CARD_PLACES: { place: string; label: string; kinds: string[]; many?: true }[] = [
  { place: 'image', label: '写真', kinds: ['image'] },
  { place: 'badge', label: '題名の上の札', kinds: ['choice', 'text'] },
  { place: 'sub', label: '題名の下の 1 行', kinds: ['text', 'choice'] },
  { place: 'meta', label: '見出しと値の組', kinds: ['text', 'longtext', 'choice', 'int', 'url', 'ref'], many: true },
  { place: 'text', label: '本文', kinds: ['longtext', 'text'] },
  { place: 'button', label: '下のボタン', kinds: ['url'] },
];
const SORTED = ['choice', 'int', 'text'];
const TABLE = ['text', 'longtext', 'choice', 'int', 'url', 'ref'];
const LINKED = ['text', 'choice'];
export const SITE_TYPE_ID = /^[a-z][a-z0-9]{0,15}$/;
export const SITE_FIELD_NAME = /^[a-z][a-z0-9_]{0,31}$/;

/** The declaration to edit: as read, or an empty one when there is none. */
export function siteTypesDraftOf(types: unknown): SiteTypes {
  if (types && typeof types === 'object' && Array.isArray((types as { types?: unknown }).types)) return structuredClone(types) as SiteTypes;
  return { version: 1, types: [] };
}

/**
 * What is sent: the draft without the form's own marks (`_new` on a type or a field made in the form); null takes the
 * declaration away (it must have 1〜20 types, WebGenEngine's data.md §2).
 */
export function siteTypesToSend(draft: SiteTypes): SiteTypes | null {
  if (draft.types.length === 0) return null;
  const strip = <T extends Record<string, unknown>>(o: T): T => {
    const rest: Record<string, unknown> = { ...o };
    delete rest._new;
    return rest as T;
  };
  return { ...draft, types: draft.types.map((t) => ({ ...strip(t), fields: t.fields.map((f) => strip(f)) })) };
}

/** A type or a field made in this form (its id may still be chosen); one read from the server keeps its id. */
export const isNewInForm = (o: Record<string, unknown>) => o._new === true;

const typeOfField = (t: SiteType, name: string) => t.fields.find((f) => f.name === name)?.type;

/**
 * The type with what points to its fields mended: a field gone, or of a kind that no longer fits a place, is taken out
 * of that place (the title, the order, the card, and the parts this form does not show: the table, the links, the logo
 * and the translations), so the form never sends a declaration that names what is not there.
 */
export function mendSiteType(t: SiteType): SiteType {
  const next = structuredClone(t);
  const fits = (name: unknown, kinds: string[]) => typeof name === 'string' && kinds.includes(typeOfField(next, name) ?? '');
  if (next.title !== undefined && !fits(next.title, ['text'])) delete next.title;
  if (Array.isArray(next.sort)) {
    next.sort = next.sort.filter((n) => fits(n, SORTED));
    if (next.sort.length === 0) delete next.sort;
  }
  if (next.card && typeof next.card === 'object') {
    const card: Record<string, string | string[]> = {};
    for (const p of SITE_CARD_PLACES) {
      const v = next.card[p.place];
      if (p.many) {
        const kept = Array.isArray(v) ? v.filter((n) => fits(n, p.kinds)) : [];
        if (kept.length > 0) card[p.place] = kept;
      } else if (fits(v, p.kinds)) card[p.place] = v as string;
    }
    if (Object.keys(card).length > 0) next.card = card;
    else delete next.card;
  }
  if (Array.isArray(next.table)) {
    const table = (next.table as unknown[]).filter((n) => fits(n, TABLE));
    if (table.length > 0) next.table = table;
    else delete next.table;
  }
  if (next.links && typeof next.links === 'object') {
    const links = Object.fromEntries(Object.entries(next.links as Record<string, unknown>).filter(([shown, via]) => fits(shown, LINKED) && fits(via, ['ref'])));
    if (Object.keys(links).length > 0) next.links = links;
    else delete next.links;
  }
  if (next.logo && typeof next.logo === 'object') {
    const logo = next.logo as Record<string, unknown>;
    if (!fits(logo.image, ['image'])) delete next.logo;
    else if ('url' in logo && !fits(logo.url, ['url'])) delete logo.url;
  }
  if (next.i18n && typeof next.i18n === 'object') {
    for (const words of Object.values(next.i18n as Record<string, unknown>)) {
      const fieldWords = words && typeof words === 'object' ? ((words as { fields?: unknown }).fields as Record<string, Record<string, unknown>> | undefined) : undefined;
      if (!fieldWords || typeof fieldWords !== 'object') continue;
      for (const [name, w] of Object.entries(fieldWords)) {
        const f = next.fields.find((x) => x.name === name);
        if (!f) {
          delete fieldWords[name];
          continue;
        }
        if (!w || typeof w !== 'object') continue;
        for (const k of ['values', 'notes'] as const) {
          if (!(k in w)) continue;
          if (f.type !== 'choice') delete w[k];
          else if (w[k] && typeof w[k] === 'object') for (const v of Object.keys(w[k] as object)) if (!(f.values ?? []).includes(v)) delete (w[k] as Record<string, unknown>)[v];
        }
      }
    }
  }
  for (const f of next.fields) {
    if (f.type === 'choice' && f.notes && typeof f.notes === 'object') for (const v of Object.keys(f.notes as object)) if (!(f.values ?? []).includes(v)) delete (f.notes as Record<string, unknown>)[v];
  }
  return next;
}

/**
 * The field at $index of another kind: what only the old kind takes is taken out (the length, the longest side of a
 * picture, the choices and their notes, what a ref points to, translation), what the new one needs starts empty, and
 * the type is mended (mendSiteType). Fields are found by their place, never by their id: while a new one's id is being
 * typed it may be, for a moment, another's.
 */
export function withSiteFieldKind(t: SiteType, index: number, kind: string, firstOtherType: string | null): SiteType {
  const next = structuredClone(t);
  const f = next.fields[index];
  if (!f || f.type === kind) return next;
  f.type = kind;
  if (kind !== 'text' && kind !== 'longtext') {
    delete f.max;
    delete f.translate;
  } else if (typeof f.max === 'number' && f.max > (kind === 'text' ? 500 : 5000)) delete f.max;
  if (kind !== 'image') delete f.maxSide;
  if (kind === 'choice') f.values = f.values ?? [];
  else {
    delete f.values;
    delete f.notes;
  }
  if (kind === 'ref') f.to = firstOtherType ?? '';
  else delete f.to;
  return mendSiteType(next);
}

/** The type without the field at $index, and what pointed to it (unless another field has the same id). */
export function withoutSiteField(t: SiteType, index: number): SiteType {
  return mendSiteType({ ...structuredClone(t), fields: t.fields.filter((_, i) => i !== index).map((f) => structuredClone(f)) });
}

/** The field at $index with $patch over it; a value left undefined takes its key out. The type is mended. */
export function withSiteFieldPatch(t: SiteType, index: number, patch: Partial<SiteTypeField>): SiteType {
  const next = structuredClone(t);
  const f = next.fields[index];
  if (!f) return next;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete f[k];
    else f[k] = v;
  }
  return mendSiteType(next);
}

/** A problem of the declaration, where it is and what to do: the editor's server would refuse it (Data::fromDeclaration). */
export interface SiteTypesProblem {
  type: number;
  field?: number;
  words: string;
}

export function siteTypesProblems(draft: SiteTypes, pluginTypes: { id: string }[]): SiteTypesProblem[] {
  const out: SiteTypesProblem[] = [];
  const ids = draft.types.map((t) => t.id);
  const label = (v: unknown, max: number) => typeof v === 'string' && v.trim() !== '' && [...v].length <= max && !CONTROL.test(v);
  if (draft.types.length > 20) out.push({ type: 20, words: '型は 20 個までです。' });
  draft.types.forEach((t, i) => {
    if (!SITE_TYPE_ID.test(t.id)) out.push({ type: i, words: '型の id は英小文字で始め、英小文字・数字で 16 文字までにしてください。' });
    else if (ids.indexOf(t.id) !== i) out.push({ type: i, words: `型の id「${t.id}」が 2 つあります。` });
    else if (pluginTypes.some((p) => p.id === t.id)) out.push({ type: i, words: `型の id「${t.id}」はプラグインの型が使っています。別の id にしてください。` });
    if (!label(t.label, 40)) out.push({ type: i, words: '型の名前を 1 行で 40 文字までで入れてください。' });
    if (t.fields.length === 0 || t.fields.length > 30) out.push({ type: i, words: '項目は 1〜30 個にしてください。' });
    const names = t.fields.map((f) => f.name);
    t.fields.forEach((f, j) => {
      if (!SITE_FIELD_NAME.test(f.name)) out.push({ type: i, field: j, words: '項目の id は英小文字で始め、英小文字・数字・_ で 32 文字までにしてください。' });
      else if (names.indexOf(f.name) !== j) out.push({ type: i, field: j, words: `項目の id「${f.name}」が 2 つあります。` });
      if (!label(f.label, 40)) out.push({ type: i, field: j, words: '項目の名前を 1 行で 40 文字までで入れてください。' });
      if (f.type === 'choice') {
        const values = f.values ?? [];
        if (values.length === 0 || values.length > 50) out.push({ type: i, field: j, words: '選択肢を 1〜50 個入れてください（1 行に 1 つ）。' });
        else if (values.some((v) => !label(v, 40))) out.push({ type: i, field: j, words: '選択肢はどれも 1 行で 40 文字までにしてください。' });
        else if (new Set(values).size !== values.length) out.push({ type: i, field: j, words: '同じ選択肢が 2 つあります。' });
      }
      if ((f.type === 'text' || f.type === 'longtext') && f.max !== undefined) {
        const limit = f.type === 'text' ? 500 : 5000;
        if (!Number.isInteger(f.max) || f.max < 1 || f.max > limit) out.push({ type: i, field: j, words: `長さの上限は 1〜${limit} の整数にしてください。` });
      }
      if (f.type === 'ref' && (!f.to || f.to === t.id || !ids.includes(f.to))) out.push({ type: i, field: j, words: '指す先の型を、この宣言のほかの型から選んでください。' });
      if (!SITE_FIELD_KINDS.some(([k]) => k === f.type)) out.push({ type: i, field: j, words: `知らない種類「${f.type}」です。` });
    });
    if (t.title === undefined || typeOfField(t, t.title) !== 'text') out.push({ type: i, words: '一覧の題名にする項目（1 行の文字の項目）を選んでください。' });
    if ((t.sort ?? []).length > 5) out.push({ type: i, words: '並べる項目は 5 つまでです。' });
    if (Array.isArray(t.card?.meta) && t.card.meta.length > 10) out.push({ type: i, words: '見出しと値の組は 10 個までです。' });
  });
  return out;
}

/** What saving would take off the site (POST …/types with dryRun, v1 §3.5). */
export interface SiteTypesAffected {
  type: string;
  label: string;
  reason: 'removed' | 'invalid';
  items: number;
  ids: string[];
}

export function siteTypesAffectedOf(value: unknown): SiteTypesAffected[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((a) => {
    if (!a || typeof a !== 'object' || typeof (a as { type?: unknown }).type !== 'string') return [];
    const o = a as Record<string, unknown>;
    const items = num(o.items) ?? 0;
    if (items <= 0) return [];
    return [{ type: o.type as string, label: typeof o.label === 'string' && o.label ? o.label : (o.type as string), reason: o.reason === 'removed' ? 'removed' : 'invalid', items, ids: strings(o.ids) }];
  });
}

/**
 * What saving does to the things (WebGenEngine #67): a type taken away takes its things off every page and the editor's
 * lists (kept, back with the type); a thing that no longer fits stays on the pages as published, but cannot be saved or
 * published again until it is mended.
 */
export function siteTypesAffectedWords(a: SiteTypesAffected): string {
  return a.reason === 'removed'
    ? `「${a.label}」の型を消すので、その ${a.items} 件はページにもエディタの一覧にも出なくなります（件は消えず、型を戻せば戻ります）。`
    : `「${a.label}」の ${a.items} 件が新しい項目に合わなくなります。公開中のものはページに出たままですが、直すまで保存も公開もし直せません。`;
}

/** A line of text the editor's server takes (one line, $max characters at most), or what is wrong with it. */
export function siteOneLineProblem(value: string, max: number): string | null {
  return [...value].length > max || CONTROL.test(value) ? `1 行で ${max} 文字までにしてください。` : null;
}

/**
 * The field at $index (one made in this form) renamed, with the places of the form that name it (its title, order and
 * card) — only when no other field has its old id: while it is typed, it may pass through another's id, whose places
 * stay that other's.
 */
export function renameSiteField(t: SiteType, index: number, to: string): SiteType {
  const next = structuredClone(t);
  const f = next.fields[index];
  if (!f || f.name === to) return next;
  const from = f.name;
  f.name = to;
  if (next.fields.some((x, i) => i !== index && x.name === from)) return next;
  if (next.title === from) next.title = to;
  if (Array.isArray(next.sort)) next.sort = next.sort.map((n) => (n === from ? to : n));
  if (next.card) for (const [k, v] of Object.entries(next.card)) next.card[k] = Array.isArray(v) ? v.map((n) => (n === from ? to : n)) : v === from ? to : v;
  return next;
}

/** A new type to start from: a name of its own, one field (its title). */
export function newSiteType(taken: string[]): SiteType {
  let n = 1;
  while (taken.includes(`type${n}`)) n += 1;
  return { id: `type${n}`, label: '', title: 'name', fields: [{ name: 'name', label: '名前', type: 'text', required: true }], _new: true };
}

/** A new field's own name, not used in the type yet. */
export function newSiteFieldName(t: SiteType): string {
  let n = t.fields.length + 1;
  while (t.fields.some((f) => f.name === `field${n}`)) n += 1;
  return `field${n}`;
}
