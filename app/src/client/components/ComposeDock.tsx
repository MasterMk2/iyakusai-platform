import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MailApprovalDetail, MailSendOptions, MailSendResponse } from '../../shared/mailbox';
import type { MailDraftContent, MailDraftView } from '../../shared/mailDrafts';
import type { DraftToSend } from '../../shared/mailHandoff';
import { api, ApiFailure, toFailure } from '../api';
import { MailCompose, newDraft, resubmitDraft, sentNoteText, SUBMITTED_NOTE, type ComposeDraft, type ComposeSnapshot } from './MailCompose';
import { MailIcon } from './MailIcons';

// The compose window (2026-12-04, docs/ui-guidelines.md §12): new mail is written in a window at the bottom right, like
// Gmail, so the mail being answered or looked up stays readable beside it; it stays open while the person opens other
// mail or other tabs (it lives above every screen of the app). On a phone it fills the screen and folds into a bar.
// What is written is kept as a draft on the server (shared/mailDrafts.ts) a moment after each change, and when the
// window is closed; files are not kept in a draft (their names are). One window at a time: opening another mail keeps
// the one being written as a draft first. A returned request (差し戻し) opens here too, without a draft (the request
// itself keeps it). A server without drafts: the text stays in memory and closing it asks first.

/** What the screens around the window give it, once they know the person. */
export interface ComposeDockHost {
  /**
   * What this person can send: null on screens that do not read it (the window then keeps the last it was given, so
   * it stays open over every tab) and when they cannot send (no new window opens).
   */
  options: MailSendOptions | null;
  openThread: (threadId: string, note: string) => void;
  openApproval: (id: string) => void;
  /** A mail was sent or an approval asked for: the lists read again. */
  onChanged: () => void;
}

export interface ComposeDockControl {
  openNew: (o?: { mailboxId?: string | null; to?: string; botDraft?: DraftToSend }) => void;
  openResubmit: (detail: MailApprovalDetail) => void;
  openDraft: (id: string) => void;
  /** A draft deleted from the drafts list: the window closes if it holds it. */
  forgetDraft: (id: string) => void;
  setHost: (host: ComposeDockHost | null) => void;
  /** A mail is being written (the window is open or folded). */
  active: boolean;
  /** The draft the window holds, if it was saved. */
  draftId: string | null;
  /** Changes whenever a draft was made, deleted or sent (the drafts list and its count read again). */
  draftsTick: number;
}

const DockContext = createContext<ComposeDockControl | null>(null);

export function useComposeDock(): ComposeDockControl {
  const control = useContext(DockContext);
  if (!control) throw new Error('useComposeDock outside ComposeDockRoot');
  return control;
}

interface Session {
  key: number;
  initial: ComposeDraft;
  token: string;
  botDraft: boolean;
  resubmit: (ReturnType<typeof resubmitDraft> & { id: string }) | null;
  replyDue: string;
  dueSentence: boolean | undefined;
  note: string | undefined;
  /** The files attached when the draft was saved (not kept): said so they can be attached again. */
  savedFiles: { filename: string; size: number }[];
  /** Kept as a draft even before it is changed (元に戻す after 破棄); otherwise an untouched window keeps nothing. */
  keepAsIs?: boolean;
}

type SaveState = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved'; at: string } | { kind: 'error'; text: string } | { kind: 'conflict'; version: number } | { kind: 'off' };
type View = 'open' | 'min' | 'max';
interface Notice {
  text: string;
  action?: { label: string; run: () => void };
}

/** Saved a moment after the last change (and at once when the window is closed or another mail opens). */
const SAVE_AFTER_MS = 1500;
const NOTICE_MS = 12_000;
const newToken = () => crypto.randomUUID().replace(/-/g, '');
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });
const fmtSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

function contentOf(snap: ComposeSnapshot, s: Session, token: string): MailDraftContent {
  return {
    mailboxId: snap.draft.mailboxId,
    to: snap.draft.to,
    cc: snap.draft.cc,
    bcc: snap.draft.bcc,
    replyTo: snap.draft.replyTo ?? '',
    subject: snap.draft.subject,
    body: snap.draft.body,
    replyDue: snap.replyDue,
    dueSentence: snap.dueSentence,
    note: snap.note,
    clientToken: token,
    // Until a file is attached again, the names saved before stay as the reminder.
    attachments: (snap.files.length > 0 ? snap.files : s.savedFiles).slice(0, 10),
  };
}

/** A saved draft's content as the form's start (a From no longer allowed falls back to the first, and says so). */
function fromContent(options: MailSendOptions, c: MailDraftContent): Omit<Session, 'key'> {
  const allowed = options.from.some((f) => f.mailboxId === c.mailboxId);
  const initial: ComposeDraft = {
    mailboxId: allowed ? c.mailboxId : newDraft(options).mailboxId,
    to: c.to,
    cc: c.cc,
    bcc: c.bcc,
    replyTo: c.replyTo,
    subject: c.subject,
    body: c.body,
    replyToReceiptId: null,
    ...(allowed ? {} : { notice: '下書きを書いたときの差出人からは、今は送れません。差出人を選び直してください。' }),
  };
  return { initial, token: c.clientToken, botDraft: true, resubmit: null, replyDue: c.replyDue, dueSentence: c.dueSentence, note: c.note, savedFiles: c.attachments };
}

/** After the window closes, the keyboard goes back to the 「メールを送信」 it came from, when it is on the screen. */
function focusComposeButton(): void {
  window.requestAnimationFrame(() => {
    const buttons = document.querySelectorAll<HTMLElement>('[data-testid="compose-new"], [data-testid="compose-new-list"]');
    Array.from(buttons)
      .find((b) => b.offsetParent !== null)
      ?.focus();
  });
}

/** Nothing written yet: only the signature the form starts with. */
function isEmpty(snap: ComposeSnapshot | null, s: Session): boolean {
  if (!snap) return true;
  const d = snap.draft;
  return !d.to.trim() && !d.cc.trim() && !d.bcc.trim() && !(d.replyTo ?? '').trim() && !d.subject.trim() && d.body.trim() === s.initial.body.trim() && !snap.note.trim() && !snap.replyDue && snap.files.length === 0;
}

export function ComposeDockRoot({ children }: { children: ReactNode }) {
  const [host, setHostState] = useState<ComposeDockHost | null>(null);
  const hostRef = useRef<ComposeDockHost | null>(null);
  const [knownOptions, setKnownOptions] = useState<MailSendOptions | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const [view, setView] = useState<View>('open');
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [subject, setSubject] = useState('');
  const [hasFiles, setHasFiles] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [draftsTick, setDraftsTick] = useState(0);
  const [draftId, setDraftId] = useState<string | null>(null);
  // The send token of the mail being written: a new one when its draft was sent or discarded elsewhere.
  const [token, setToken] = useState('');
  const tokenRef = useRef('');
  const [renewed, setRenewed] = useState(false);
  const keyRef = useRef(0);
  const snapshot = useRef<ComposeSnapshot | null>(null);
  // What the form held when it opened (its first report): a returned request left unchanged needs no question.
  const startJson = useRef<string | null>(null);
  const draftIdRef = useRef<string | null>(null);
  const version = useRef<number | null>(null);
  const savedJson = useRef<string | null>(null);
  const timer = useRef<number | null>(null);
  const inflight = useRef<Promise<boolean> | null>(null);
  // Null: not known yet (the first save says); false: the server has no drafts.
  const supported = useRef<boolean | null>(null);

  const setHost = useCallback((next: ComposeDockHost | null) => {
    hostRef.current = next;
    setHostState(next);
    if (next?.options) setKnownOptions(next.options);
    else if (!next) setKnownOptions(null);
  }, []);

  const stopTimer = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };

  const notify = useCallback((n: Notice | null) => setNotice(n), []);
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(t);
  }, [notice]);

  const setDraft = (id: string | null, v: number | null) => {
    draftIdRef.current = id;
    version.current = v;
    setDraftId(id);
  };

  const begin = useCallback((s: Session, saved: { id: string; version: number; json: string } | null) => {
    stopTimer();
    sessionRef.current = s;
    snapshot.current = null;
    startJson.current = null;
    tokenRef.current = s.token;
    setToken(s.token);
    setRenewed(false);
    savedJson.current = saved?.json ?? null;
    setDraft(saved?.id ?? null, saved?.version ?? null);
    setSave(saved ? { kind: 'idle' } : supported.current === false && !s.resubmit ? { kind: 'off' } : { kind: 'idle' });
    setSubject(s.initial.subject);
    setHasFiles(false);
    setSession(s);
    setView('open');
    // The first field to write in: To when it is empty, else the subject or the body.
    window.requestAnimationFrame(() => {
      const target = !s.initial.to.trim() ? 'dock-to' : !s.initial.subject.trim() ? 'dock-subject' : 'dock-body';
      document.getElementById(target)?.focus();
    });
  }, []);

  const end = useCallback(() => {
    stopTimer();
    sessionRef.current = null;
    snapshot.current = null;
    savedJson.current = null;
    setDraft(null, null);
    setSession(null);
    setSave({ kind: 'idle' });
    setView('open');
  }, []);

  /** Saves what the window holds when it changed; true when it is kept (or there was nothing to keep). */
  const saveNow = useCallback(async (): Promise<boolean> => {
    stopTimer();
    while (inflight.current) await inflight.current;
    const s = sessionRef.current;
    const snap = snapshot.current;
    if (!s || !snap || s.resubmit) return false;
    if (supported.current === false) return false;
    let content = contentOf(snap, s, tokenRef.current);
    let json = JSON.stringify(content);
    if (json === savedJson.current) return true;
    if (!draftIdRef.current && (isEmpty(snap, s) || (json === startJson.current && !s.keepAsIs))) return true;
    const run = (async () => {
      setSave({ kind: 'saving' });
      const firstSave = !draftIdRef.current;
      try {
        let saved: MailDraftView;
        if (draftIdRef.current) {
          try {
            saved = await api<MailDraftView>('PUT', `/api/mail/drafts/${draftIdRef.current}`, { expectedVersion: version.current, content });
          } catch (err) {
            if (!(err instanceof ApiFailure && err.status === 404)) throw err;
            // Sent or discarded elsewhere (another tab or device): kept again as a new draft with a new send token,
            // so sending it is a new mail (the old token only answers the first send).
            tokenRef.current = newToken();
            setToken(tokenRef.current);
            setRenewed(true);
            content = contentOf(snap, s, tokenRef.current);
            json = JSON.stringify(content);
            saved = await api<MailDraftView>('POST', '/api/mail/drafts', { content });
          }
        } else {
          saved = await api<MailDraftView>('POST', '/api/mail/drafts', { content });
        }
        supported.current = true;
        if (sessionRef.current !== s) return true;
        setDraft(saved.id, saved.version);
        savedJson.current = json;
        setSave({ kind: 'saved', at: saved.updatedAt });
        if (firstSave || saved.version === 1) setDraftsTick((n) => n + 1);
        return true;
      } catch (err) {
        const failure = toFailure(err);
        if (sessionRef.current !== s) return false;
        if (failure.status === 404 && !draftIdRef.current) {
          // An older server (or the demo): no drafts; the window keeps the text in memory.
          supported.current = false;
          setSave({ kind: 'off' });
        } else if (failure.status === 409) {
          const newer = (failure.body?.details as { version?: number } | undefined)?.version;
          setSave({ kind: 'conflict', version: typeof newer === 'number' ? newer : (version.current ?? 1) });
        } else {
          setSave({ kind: 'error', text: failure.message });
        }
        return false;
      }
    })();
    inflight.current = run;
    try {
      return await run;
    } finally {
      inflight.current = null;
    }
  }, []);

  const onSnapshot = useCallback(
    (snap: ComposeSnapshot) => {
      snapshot.current = snap;
      if (startJson.current === null && sessionRef.current) startJson.current = JSON.stringify(contentOf(snap, sessionRef.current, tokenRef.current));
      setSubject(snap.draft.subject);
      setHasFiles(snap.files.length > 0);
      const s = sessionRef.current;
      if (!s || s.resubmit || supported.current === false) return;
      if (JSON.stringify(contentOf(snap, s, tokenRef.current)) === savedJson.current) return;
      stopTimer();
      timer.current = window.setTimeout(() => void saveNow(), SAVE_AFTER_MS);
    },
    [saveNow],
  );

  /**
   * Before another mail opens: the one being written is kept as a draft, or (when it cannot be kept) left only when
   * the person says so. False: it stays (the window shows it).
   */
  const makeRoom = useCallback(async (): Promise<boolean> => {
    const s = sessionRef.current;
    if (!s) return true;
    const unchanged = !!snapshot.current && JSON.stringify(contentOf(snapshot.current, s, tokenRef.current)) === startJson.current;
    if ((!draftIdRef.current && (isEmpty(snapshot.current, s) || (unchanged && !s.keepAsIs))) || (s.resubmit && unchanged)) {
      end();
      return true;
    }
    if (!s.resubmit && (await saveNow())) {
      const files = snapshot.current?.files.length ?? 0;
      end();
      notify({ text: `書いていたメールを下書きに保存しました。${files > 0 ? '添付ファイルは下書きに残りません。' : ''}` });
      return true;
    }
    if (!window.confirm('書いているメールを閉じて、別のメールを開きますか？\n書いている内容は保存されていないため、消えます。')) {
      setView('open');
      return false;
    }
    end();
    return true;
  }, [end, notify, saveNow]);

  const openNew = useCallback<ComposeDockControl['openNew']>(
    (o = {}) => {
      void (async () => {
        const options = hostRef.current?.options;
        if (!options) return;
        if (!(await makeRoom())) return;
        keyRef.current += 1;
        const initial = newDraft(options, o.mailboxId ?? undefined, o.botDraft ?? undefined, o.botDraft ? '' : (o.to ?? ''));
        begin({ key: keyRef.current, initial, token: newToken(), botDraft: true, resubmit: null, replyDue: '', dueSentence: undefined, note: undefined, savedFiles: [] }, null);
      })();
    },
    [begin, makeRoom],
  );

  const openResubmit = useCallback<ComposeDockControl['openResubmit']>(
    (detail) => {
      void (async () => {
        if (!hostRef.current?.options) return;
        if (!(await makeRoom())) return;
        keyRef.current += 1;
        const r = resubmitDraft(detail);
        begin({ key: keyRef.current, initial: r.initial, token: newToken(), botDraft: false, resubmit: { ...r, id: detail.id }, replyDue: r.replyDue, dueSentence: undefined, note: undefined, savedFiles: [] }, null);
      })();
    },
    [begin, makeRoom],
  );

  const openDraft = useCallback<ComposeDockControl['openDraft']>(
    (id) => {
      void (async () => {
        const options = hostRef.current?.options;
        if (!options) return;
        if (draftIdRef.current === id && sessionRef.current) {
          setView((v) => (v === 'min' ? 'open' : v));
          return;
        }
        let d: MailDraftView;
        try {
          d = await api<MailDraftView>('GET', `/api/mail/drafts/${id}`);
        } catch (err) {
          notify({ text: `下書きを開けませんでした。${toFailure(err).message}` });
          return;
        }
        if (!(await makeRoom())) return;
        keyRef.current += 1;
        begin({ key: keyRef.current, ...fromContent(options, d.content) }, { id: d.id, version: d.version, json: JSON.stringify(d.content) });
        supported.current = true;
      })();
    },
    [begin, makeRoom, notify],
  );

  const forgetDraft = useCallback(
    (id: string) => {
      if (draftIdRef.current === id) end();
    },
    [end],
  );

  /** The window's × : kept as a draft and closed (asks first when it cannot be kept). */
  const close = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.resubmit) {
      end();
      focusComposeButton();
      return;
    }
    // Nothing written, or opened (to a contact, from a Bot draft) and left as it was: nothing is kept.
    const unchanged = !!snapshot.current && JSON.stringify(contentOf(snapshot.current, s, tokenRef.current)) === startJson.current;
    if (!draftIdRef.current && (isEmpty(snapshot.current, s) || (unchanged && !s.keepAsIs))) {
      end();
      focusComposeButton();
      return;
    }
    if (await saveNow()) {
      const files = snapshot.current?.files.length ?? 0;
      end();
      focusComposeButton();
      notify({ text: `下書きに保存しました。${files > 0 ? '添付ファイルは下書きに残りません。' : ''}` });
      return;
    }
    if (!window.confirm('下書きを保存できませんでした。閉じると、書いた内容は消えます。閉じますか？')) return;
    end();
    focusComposeButton();
  }, [end, notify, saveNow]);

  /** 元に戻す after 破棄: the mail opens again with what it held (kept as a new draft; files are attached again). */
  const reopen = useCallback(
    (content: MailDraftContent) => {
      void (async () => {
        const options = hostRef.current?.options;
        if (!options) return;
        if (!(await makeRoom())) return;
        keyRef.current += 1;
        begin({ key: keyRef.current, ...fromContent(options, content), keepAsIs: true }, null);
      })();
    },
    [begin, makeRoom],
  );

  /** 破棄: the mail and its draft go at once; the line that says so offers 元に戻す (no question first). */
  const discard = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.resubmit) {
      end();
      return;
    }
    stopTimer();
    while (inflight.current) await inflight.current;
    const id = draftIdRef.current;
    const snap = snapshot.current;
    const written = !!id || !isEmpty(snap, s);
    const content = snap ? contentOf(snap, s, tokenRef.current) : null;
    if (id) {
      try {
        await api('DELETE', `/api/mail/drafts/${id}`);
      } catch (err) {
        const failure = toFailure(err);
        if (failure.status !== 404) {
          setSave({ kind: 'error', text: `下書きを消せませんでした。${failure.message}` });
          return;
        }
      }
      setDraftsTick((n) => n + 1);
    }
    end();
    focusComposeButton();
    if (written && content) notify({ text: 'メールを破棄しました。', action: { label: '元に戻す', run: () => reopen(content) } });
  }, [end, notify, reopen]);

  /** After a send or an approval request: its draft goes, the window closes, and a line says what happened. */
  const finish = useCallback(
    async (text: string, action: Notice['action'] | undefined) => {
      stopTimer();
      while (inflight.current) await inflight.current;
      const id = draftIdRef.current;
      end();
      focusComposeButton();
      let left = false;
      if (id) {
        try {
          await api('DELETE', `/api/mail/drafts/${id}`);
        } catch (err) {
          left = toFailure(err).status !== 404;
        }
        setDraftsTick((n) => n + 1);
      }
      hostRef.current?.onChanged();
      notify({ text: left ? `${text} 下書きは消せませんでした（「下書き」から消せます）。` : text, ...(action ? { action } : {}) });
    },
    [end, notify],
  );

  const onSent = useCallback(
    (result: MailSendResponse) => {
      const text = sentNoteText(result);
      void finish(text, result.threadId ? { label: '送ったメールを開く', run: () => hostRef.current?.openThread(result.threadId!, text) } : undefined);
    },
    [finish],
  );

  const onSubmitted = useCallback(
    (detail: MailApprovalDetail) => {
      const resubmitted = !!sessionRef.current?.resubmit;
      void finish(SUBMITTED_NOTE, { label: '依頼を開く', run: () => hostRef.current?.openApproval(detail.id) });
      if (resubmitted) hostRef.current?.openApproval(detail.id);
    },
    [finish],
  );

  // Leaving the page with something not yet kept asks first (the browser's own question).
  useEffect(() => {
    if (!session) return;
    const onLeave = (event: BeforeUnloadEvent) => {
      const s = sessionRef.current;
      const snap = snapshot.current;
      if (!s || isEmpty(snap, s)) return;
      const kept = !s.resubmit && supported.current !== false && !inflight.current && timer.current === null && snap && JSON.stringify(contentOf(snap, s, tokenRef.current)) === savedJson.current;
      if (kept) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onLeave);
    return () => window.removeEventListener('beforeunload', onLeave);
  }, [session]);

  const control = useMemo<ComposeDockControl>(
    () => ({ openNew, openResubmit, openDraft, forgetDraft, setHost, active: !!session, draftId, draftsTick }),
    [openNew, openResubmit, openDraft, forgetDraft, setHost, session, draftId, draftsTick],
  );

  // Signed out: nothing is shown. Signed in, the window keeps the send options it last had (other tabs do not read them).
  const options = host ? knownOptions : null;
  const title = subject.trim() || (session?.resubmit ? '差し戻されたメールを直す' : '新しいメール');
  const stateText =
    save.kind === 'saving'
      ? '保存しています…'
      : save.kind === 'saved'
        ? `下書き保存 ${hhmm(save.at)}`
        : save.kind === 'error'
          ? '保存できませんでした'
          : save.kind === 'conflict'
            ? '別の画面で更新されました'
            : save.kind === 'off'
              ? '下書きは保存されません'
              : '';
  const toggleMin = () => setView((v) => (v === 'min' ? 'open' : 'min'));
  const closeLabel = session?.resubmit || save.kind === 'off' ? '閉じる' : '閉じる（下書きに保存）';

  return (
    <DockContext.Provider value={control}>
      {children}
      {session && options && (
        <section className={`compose-dock is-${view}`} role="dialog" aria-modal="false" aria-labelledby="compose-dock-title" data-testid="compose-dock">
          <div className="compose-dock-bar">
            <button type="button" className="compose-dock-title" onClick={toggleMin} aria-expanded={view !== 'min'} aria-controls="compose-dock-body" data-testid="compose-dock-toggle">
              <span id="compose-dock-title" className="compose-dock-name">
                {title}
              </span>
              <span className="compose-dock-state" data-testid="compose-dock-state">
                {stateText}
              </span>
            </button>
            <button type="button" className="compose-dock-icon" onClick={toggleMin} aria-label={view === 'min' ? '元の大きさに戻す' : '最小化'} title={view === 'min' ? '元の大きさに戻す' : '最小化'} data-testid="compose-dock-min">
              <MailIcon name={view === 'min' ? 'restore' : 'minimize'} />
            </button>
            <button type="button" className="compose-dock-icon only-wide" onClick={() => setView((v) => (v === 'max' ? 'open' : 'max'))} aria-label={view === 'max' ? '小さくする' : '大きくする'} title={view === 'max' ? '小さくする' : '大きくする'} data-testid="compose-dock-max">
              <MailIcon name={view === 'max' ? 'shrink' : 'expand'} />
            </button>
            <button type="button" className="compose-dock-icon" onClick={() => void close()} aria-label={closeLabel} title={closeLabel} data-testid="compose-dock-close">
              <MailIcon name="close" />
            </button>
          </div>
          {/* Folded, the form stays (hidden) so its files, checks and send token are kept. */}
          <div className="compose-dock-body" id="compose-dock-body" hidden={view === 'min'}>
            <p className="sr-only" role="status">
              {save.kind === 'saved' ? '下書きに保存しました。' : ''}
            </p>
            {save.kind === 'conflict' && (
              <p className="status warning dock-save-problem" role="alert" data-testid="compose-dock-conflict">
                <span>この下書きは、別の画面か端末で先に保存されました。</span>
                <button
                  type="button"
                  className="quiet"
                  onClick={() => {
                    version.current = save.version;
                    savedJson.current = null;
                    void saveNow();
                  }}
                >
                  この画面の内容で上書きする
                </button>
              </p>
            )}
            {save.kind === 'error' && (
              <p className="status error dock-save-problem" role="alert" data-testid="compose-dock-error">
                <span>下書きを保存できませんでした。{save.text}</span>
                <button type="button" className="quiet" onClick={() => void saveNow()}>
                  もう一度保存する
                </button>
              </p>
            )}
            {renewed && (
              <p className="status info" role="status" data-testid="compose-dock-renewed">
                この下書きは、別の画面か端末で送信されたか破棄されたため、新しい下書きとして残しました。送ると新しいメールとして送られます。
              </p>
            )}
            {save.kind === 'off' && (
              <p className="status warning" role="status" data-testid="compose-dock-off">
                このサーバーでは下書きを保存できません。閉じると、書いた内容は消えます。
              </p>
            )}
            {session.savedFiles.length > 0 && !hasFiles && (
              <p className="status info" role="status" data-testid="compose-dock-files">
                添付ファイルは下書きに残りません。保存したときに付けていたファイル（{session.savedFiles.map((f) => `${f.filename}・${fmtSize(f.size)}`).join('、')}）を付け直してください。
              </p>
            )}
            <MailCompose
              key={session.key}
              idPrefix="dock"
              inWindow
              options={options}
              initial={session.initial}
              mode={session.resubmit ? session.resubmit.mode : 'new'}
              clientToken={token || session.token}
              initialReplyDue={session.replyDue}
              {...(session.dueSentence !== undefined ? { initialDueSentence: session.dueSentence } : {})}
              {...(session.note !== undefined ? { initialNote: session.note } : {})}
              {...(session.resubmit ? { resubmit: session.resubmit.resubmit, initialMarkDone: session.resubmit.markDone } : {})}
              {...(session.botDraft ? { botDraft: { reply: null } } : {})}
              onSnapshot={onSnapshot}
              onSent={onSent}
              onSubmitted={onSubmitted}
              onCancel={() => void discard()}
              cancelLabel={session.resubmit ? 'やめる' : '破棄'}
            />
          </div>
        </section>
      )}
      {notice && (
        <div className="dock-notice" role="status" data-testid="dock-notice">
          <span>{notice.text}</span>
          {notice.action && (
            <button
              type="button"
              className="dock-notice-action"
              onClick={() => {
                notice.action?.run();
                setNotice(null);
              }}
            >
              {notice.action.label}
            </button>
          )}
          <button type="button" className="dock-notice-close" aria-label="この知らせを閉じる" onClick={() => setNotice(null)}>
            <MailIcon name="close" size={18} />
          </button>
        </div>
      )}
    </DockContext.Provider>
  );
}
