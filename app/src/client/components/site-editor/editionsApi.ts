import { useCallback, useEffect, useRef } from 'react';
import { SITE_EDITOR_PREFIX } from '../../../shared/site-editor';
import { siteEditionsStateOf, type SiteEditionsState, type SiteManageAnswer, type SiteManageOutcome } from '../../../shared/site-editions-manage';

// The editor's server's ways of managing the editions, through the app (docs/site-editor.md §2.1): sent as the editor
// sends its changes (the server refuses a change without X-WGE-Request), and read as its answers are.

export interface Sent {
  status: number;
  /** The answer's body, when it was JSON. */
  answer: SiteManageAnswer | null;
  /**
   * No answer came from the editor's server (the connection was lost, the app stopped waiting, the server sent nothing
   * readable): a change may still have been done, since the server runs its writes on to the end (v1 §3.7).
   */
  lost: boolean;
}

export async function sendToEditor(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Sent> {
  let res: Response;
  try {
    res = await fetch(
      `${SITE_EDITOR_PREFIX}${path}`,
      method === 'POST'
        ? { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-WGE-Request': '1' }, body: JSON.stringify(body ?? {}) }
        : { credentials: 'same-origin', cache: 'no-store' },
    );
  } catch {
    return { status: 0, answer: null, lost: true };
  }
  const json: unknown = await res.json().catch(() => null);
  const answer = json && typeof json === 'object' && !Array.isArray(json) ? (json as SiteManageAnswer) : null;
  // The app's 502 is its own "the editor's server did not answer" (it waits 300 s for these writes).
  return { status: res.status, answer, lost: answer === null || res.status === 502 || res.status === 504 };
}

/** The list of editions read again, or null when it could not be read. */
export async function readEditionsState(): Promise<SiteEditionsState | null> {
  const r = await sendToEditor('GET', '/api/editions');
  return r.status === 200 && r.answer ? siteEditionsStateOf(r.answer) : null;
}

const WAIT_MS = 3000;
const TRIES = 100;

/**
 * Asks $check until it can tell what happened to a change whose answer did not come: 'running' (the server holds its
 * lock) is asked again a little later, for about five minutes; null (it could not be read) likewise. 'unknown' when it
 * still could not tell, or $alive says the screen is gone.
 */
export async function settle(check: () => Promise<SiteManageOutcome | null>, alive: () => boolean, onRunning?: () => void): Promise<SiteManageOutcome | 'unknown'> {
  for (let i = 0; i < TRIES; i += 1) {
    if (!alive()) return 'unknown';
    const outcome = await check().catch(() => null);
    if (!alive()) return 'unknown';
    if (outcome === 'done' || outcome === 'not-done') return outcome;
    if (outcome === 'running') onRunning?.();
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
  }
  return 'unknown';
}

/** How many published pages were written again, as the answer says it (a number or a list), or null. */
export function rewroteOf(answer: SiteManageAnswer | null): number | null {
  const r = answer?.rewrote;
  if (typeof r === 'number' && Number.isFinite(r)) return r;
  if (Array.isArray(r)) return r.length;
  return null;
}

export const dayOf = (ms: number | null) => (ms === null ? null : new Date(ms).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }));
export const timeOf = (ms: number) => new Date(ms).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Whether the screen that asked is still there (a check that waits stops when it is gone). */
export function useAlive(): () => boolean {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return useCallback(() => alive.current, []);
}

/** A line under the heading of 年のサイトの管理 after a change: what happened, and what to do next. */
export interface Notice {
  text: string;
  tone: 'ok' | 'error' | 'warning';
  /** The edition just made, to work on it at once. */
  pick?: string;
  details?: string[];
}

/**
 * A change saved whose edition cannot be opened now (WebGenEngine's `unserved`: another of its files is wrong): said as
 * a warning, with why.
 */
export function unservedNotice(answer: SiteManageAnswer | null, label: string): Notice | null {
  return typeof answer?.unserved === 'string'
    ? { text: `「${label}」に保存しましたが、このサイトのほかのファイルに誤りがあり、今は開けません（${answer.unserved}）。システム課に知らせてください。`, tone: 'warning' }
    : null;
}
