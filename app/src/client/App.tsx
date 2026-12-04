import { useCallback, useEffect, useState } from 'react';
import type { MailboxSummary, SessionResponse } from '../shared/api';
import type { LineAccountSummary } from '../shared/line';
import type { MailSendOptions, MailStatusResponse } from '../shared/mailbox';
import type { MailDraftsResponse } from '../shared/mailDrafts';
import type { TaskContextResponse } from '../shared/tasks';
import { calendarDateParam } from '../shared/calendar';
import { api, ApiFailure } from './api';
import { AccountBar } from './components/AccountBar';
import { AccountLogin } from './components/AccountLogin';
import { AdminPanel } from './components/AdminPanel';
import { GlobalNav, Masthead, type NavEntry, type NavKey, type NavTarget } from './components/AppShell';
import { buildNav } from './navLayout';
import { DemoBar } from './components/DemoBar';
import { DiscordBar } from './components/DiscordBar';
import { DiscordLogin } from './components/DiscordLogin';
import { HomeView } from './components/HomeView';
import { LoadStatus } from './components/LoadStatus';
import { LineBroadcast } from './components/LineBroadcast';
import { LineConversation } from './components/LineConversation';
import { MailApprovalDetailView, MailApprovalList } from './components/MailApprovals';
import { MailSentList } from './components/MailSentList';
import { ComposeDockRoot, useComposeDock } from './components/ComposeDock';
import { MailDraftList } from './components/MailDraftList';
import { MailReauth } from './components/MailReauth';
import { Login } from './components/Login';
import { ProxyBar } from './components/ProxyBar';
import { SessionUnavailableBar } from './components/SessionUnavailableBar';
import { parseSettingsSection, SettingsView, type SettingsSection } from './components/SettingsView';
import { TasksView, type TaskFocus } from './components/tasks/TasksView';
import { BotView, parseBotSection, type BotSection } from './components/bot/BotView';
import { ContactsView, type ContactPrefill } from './components/contacts/ContactsView';
import { BulletinView } from './components/bulletin/BulletinView';
import { BOARD_HREF, boardHash, parseBoardQuery } from '../shared/bulletin';
import { VAULT_HREF, type VaultMetaResponse } from '../shared/vault';
import { VaultView } from './components/vault/VaultView';
import { PrintView } from './components/print/PrintView';
import { SITE_HREF, type SiteEditorMetaResponse } from '../shared/site-editor';
import { SiteView } from './components/site-editor/SiteView';
import { DecisionsView } from './components/decisions/DecisionsView';
import { decisionHref, decisionNewHref, parseDecisionPrefill, type DecisionPrefill } from './components/decisions/decisionLinks';
import { ThreadDetail } from './components/ThreadDetail';
import { ThreadList, type InboxFilter } from './components/ThreadList';
import { MailIcon } from './components/MailIcons';
import { useLoader } from './useLoader';
import { checkThisDevice } from './push';
import { BooksView, parseBooksSection, type BooksSection } from './components/books/BooksView';

const PROXY_ERRORS = new Set(['untrusted_proxy', 'unauthenticated', 'invalid_identity', 'unknown_identity']);

export interface Route {
  /** `line` is the official LINE tab (2026-11-03), apart from the mail tab. */
  view: 'home' | 'mail' | 'line' | 'admin' | 'tasks' | 'bot' | 'settings' | 'contacts' | 'decisions' | 'books' | 'board' | 'vault' | 'site' | 'print';
  mailboxId: string | null;
  lineAccountId: string | null;
  /** Selected email thread (`thread=`) or LINE conversation (`conv=`); at most one is set. */
  threadId: string | null;
  conversationId: string | null;
  /** Tasks view: committee (`ws=`), selected task (`task=`) or the create form (`new=1`). */
  taskWorkspaceId: string | null;
  taskId: string | null;
  taskNew: boolean;
  taskRemaining: boolean;
  /** Tasks view opened from a home count (`focus=`): that filter is set when the list opens. */
  taskFocus: TaskFocus | null;
  /** Tasks view opened on the calendar's day (`cal=YYYY-MM-DD`), from a deadline on the home screen. */
  taskCalendarDate: string | null;
  /** Inbox opened from a home count (`filter=`): unhandled items or the viewer's own. */
  inboxFilter: InboxFilter | null;
  /** Committee mailbox: a link that opens the compose window (`compose=1`, read once; the window is not in the route). */
  mailCompose: boolean;
  /** Committee mailbox: the person's drafts (`drafts=1`, 2026-12-04) as the list; a thread can stay open beside it. */
  mailDrafts: boolean;
  /** Committee mailbox: the mail that waits for an approval (`approval=list`) or one request (`approval=ar_…`), 2026-11-11. */
  approval: string | null;
  /** Committee mailbox: the 送信箱 (`sent=1`, 2026-11-23) as the list, its From mailbox the route's mailbox; a thread opens beside it. */
  mailSent: boolean;
  /** Official LINE: the broadcast screen (`broadcast=1`) instead of a conversation (2026-11-02). */
  lineBroadcast: boolean;
  /** Bot tab: the sub-view (`#/bot/<section>`) and an opened job (`?job=`). */
  botSection: BotSection | null;
  botJobId: string | null;
  /** Contacts (inside the mailbox tab): an opened contact (`c=`), the add form (`new=1`) or the import (`import=1`). */
  contactId: string | null;
  contactNew: boolean;
  contactImport: boolean;
  /** Decision register (2026-11-03): an opened decision (`d=`) or the form (`new=1`), with a prefill from mail, LINE or minutes. */
  decisionId: string | null;
  decisionNew: boolean;
  decisionPrefill: DecisionPrefill | null;
  /** 掲示板 (2026-11-11): an opened notice (`p=`) or the form (`new=1`). */
  boardPostId: string | null;
  boardNew: boolean;
  /** 会計 (2026-11-05): the part of the books shown (`#/books/<section>`). */
  booksSection: BooksSection | null;
  /** 設定 (2026-11-06): the part of the settings shown (`#/settings/<section>`); none is the list on a phone. */
  settingsSection: SettingsSection | null;
}

const EMPTY_ROUTE: Route = {
  view: 'mail',
  mailboxId: null,
  lineAccountId: null,
  threadId: null,
  conversationId: null,
  taskWorkspaceId: null,
  taskId: null,
  taskNew: false,
  taskRemaining: false,
  taskFocus: null,
  taskCalendarDate: null,
  inboxFilter: null,
  mailCompose: false,
  mailDrafts: false,
  approval: null,
  mailSent: false,
  lineBroadcast: false,
  botSection: null,
  botJobId: null,
  contactId: null,
  contactNew: false,
  contactImport: false,
  decisionId: null,
  decisionNew: false,
  decisionPrefill: null,
  boardPostId: null,
  boardNew: false,
  booksSection: null,
  settingsSection: null,
};

function parseFocus(value: string | null): TaskFocus | null {
  return value === 'overdue' || value === 'today' || value === 'mine' ? value : null;
}

export function parseHash(hash: string): Route {
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(query);
  const threadId = params.get('thread');
  const conversationId = threadId ? null : params.get('conv');
  const parts = path.split('/').filter(Boolean);
  const filter = params.get('filter');
  const inboxFilter: InboxFilter | null = filter === 'unhandled' || filter === 'mine' ? filter : null;
  if (parts[0] === 'home') return { ...EMPTY_ROUTE, view: 'home' };
  if (parts[0] === 'admin') return { ...EMPTY_ROUTE, view: 'admin' };
  // パスワード帳 has its own tab; its first address under the settings (2026-11-23) opens the tab.
  if (parts[0] === 'vault' || (parts[0] === 'settings' && parts[1] === 'vault')) return { ...EMPTY_ROUTE, view: 'vault' };
  // Webサイト has its own tab too; its first address under the settings (2026-11-23) opens the tab.
  if (parts[0] === 'site' || (parts[0] === 'settings' && parts[1] === 'site')) return { ...EMPTY_ROUTE, view: 'site' };
  if (parts[0] === 'print') return { ...EMPTY_ROUTE, view: 'print' };
  if (parts[0] === 'settings') return { ...EMPTY_ROUTE, view: 'settings', settingsSection: parseSettingsSection(parts[1]) };
  if (parts[0] === 'contacts') {
    const contactId = params.get('c');
    return { ...EMPTY_ROUTE, view: 'contacts', contactId: contactId && /^ct_[0-9a-f]{16}$/.test(contactId) ? contactId : null, contactNew: params.get('new') === '1', contactImport: params.get('import') === '1' };
  }
  if (parts[0] === 'decisions') {
    const decisionId = params.get('d');
    return { ...EMPTY_ROUTE, view: 'decisions', decisionId: decisionId && /^dc_[0-9a-f]{16}$/.test(decisionId) ? decisionId : null, decisionNew: params.get('new') === '1', decisionPrefill: parseDecisionPrefill(params) };
  }
  if (parts[0] === 'board') {
    const board = parseBoardQuery(params);
    return { ...EMPTY_ROUTE, view: 'board', boardPostId: board.postId, boardNew: board.creating };
  }
  if (parts[0] === 'books') return { ...EMPTY_ROUTE, view: 'books', booksSection: parseBooksSection(parts[1]) };
  if (parts[0] === 'bot') return { ...EMPTY_ROUTE, view: 'bot', botSection: parseBotSection(parts[1]), botJobId: params.get('job') };
  if (parts[0] === 'tasks') {
    return { ...EMPTY_ROUTE, view: 'tasks', taskWorkspaceId: params.get('ws'), taskId: params.get('task'), taskNew: params.get('new') === '1', taskRemaining: params.get('remaining') === '1', taskFocus: parseFocus(params.get('focus')), taskCalendarDate: calendarDateParam(params.get('cal')) };
  }
  const approvalParam = params.get('approval');
  const approval = !threadId && !conversationId && approvalParam && (approvalParam === 'list' || /^ar_[0-9a-f]{16}$/.test(approvalParam)) ? approvalParam : null;
  const mailCompose = !threadId && !conversationId && !approval && params.get('compose') === '1';
  const mailSent = !conversationId && !approval && params.get('sent') === '1';
  const mailDrafts = !conversationId && !approval && !mailSent && params.get('drafts') === '1';
  if (parts[0] === 'mailbox' && parts[1]) return { ...EMPTY_ROUTE, mailboxId: decodeURIComponent(parts[1]), threadId, inboxFilter, mailCompose, approval, mailSent, mailDrafts };
  if (parts[0] === 'line') {
    const lineBroadcast = !threadId && !conversationId && params.get('broadcast') === '1';
    return { ...EMPTY_ROUTE, view: 'line', lineAccountId: parts[1] ? decodeURIComponent(parts[1]) : null, conversationId, inboxFilter, lineBroadcast };
  }
  // An older link to a LINE conversation from the shared inbox (`#/all?conv=`) opens the LINE tab.
  if (conversationId) return { ...EMPTY_ROUTE, view: 'line', conversationId, inboxFilter };
  return { ...EMPTY_ROUTE, threadId, inboxFilter, mailCompose, approval, mailSent, mailDrafts };
}

/** The official LINE tab: also a route that names a LINE account or conversation (callers spread EMPTY_ROUTE). */
function isLineRoute(route: Route): boolean {
  return route.view === 'line' || (route.view === 'mail' && (route.lineAccountId !== null || route.conversationId !== null || route.lineBroadcast));
}

export function toHash(route: Route): string {
  if (route.view === 'home') return '#/home';
  if (route.view === 'admin') return '#/admin';
  if (route.view === 'vault') return VAULT_HREF;
  if (route.view === 'site') return SITE_HREF;
  if (route.view === 'print') return '#/print';
  if (route.view === 'settings') return route.settingsSection ? `#/settings/${route.settingsSection}` : '#/settings';
  if (route.view === 'contacts') {
    const q = new URLSearchParams();
    if (route.contactId) q.set('c', route.contactId);
    else if (route.contactNew) q.set('new', '1');
    else if (route.contactImport) q.set('import', '1');
    return q.size > 0 ? `#/contacts?${q.toString()}` : '#/contacts';
  }
  if (route.view === 'decisions') {
    if (route.decisionNew) return decisionNewHref(route.decisionPrefill);
    return route.decisionId ? decisionHref(route.decisionId) : '#/decisions';
  }
  if (route.view === 'board') return boardHash({ postId: route.boardPostId, creating: route.boardNew });
  if (route.view === 'books') return route.booksSection ? `#/books/${route.booksSection}` : '#/books';
  if (route.view === 'bot') {
    const base = `#/bot/${route.botSection ?? 'ask'}`;
    return route.botJobId ? `${base}?job=${encodeURIComponent(route.botJobId)}` : base;
  }
  if (route.view === 'tasks') {
    const q = new URLSearchParams();
    if (route.taskWorkspaceId) q.set('ws', route.taskWorkspaceId);
    if (route.taskId) q.set('task', route.taskId);
    if (route.taskNew) q.set('new', '1');
    if (route.taskRemaining) q.set('remaining', '1');
    if (route.taskFocus) q.set('focus', route.taskFocus);
    return q.size > 0 ? `#/tasks?${q.toString()}` : '#/tasks';
  }
  const q = new URLSearchParams();
  if (isLineRoute(route)) {
    const base = route.lineAccountId ? `#/line/${encodeURIComponent(route.lineAccountId)}` : '#/line';
    if (route.conversationId) q.set('conv', route.conversationId);
    else if (route.lineBroadcast) q.set('broadcast', '1');
    if (route.inboxFilter) q.set('filter', route.inboxFilter);
    return q.size > 0 ? `${base}?${q.toString()}` : base;
  }
  const base = route.mailboxId ? `#/mailbox/${encodeURIComponent(route.mailboxId)}` : '#/all';
  if (route.mailSent && !route.approval) q.set('sent', '1');
  else if (route.mailDrafts && !route.approval) q.set('drafts', '1');
  if (route.threadId) q.set('thread', route.threadId);
  else if (route.approval) q.set('approval', route.approval);
  else if (route.mailCompose) q.set('compose', '1');
  if (route.inboxFilter) q.set('filter', route.inboxFilter);
  return q.size > 0 ? `${base}?${q.toString()}` : base;
}

function useHashRoute(): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    // パスワード帳's first address, under the settings, is written as its tab's (2026-11-23) without a new history entry.
    const canonical = () => {
      if (/^#\/settings\/vault\/?$/.test(window.location.hash)) window.history.replaceState(window.history.state, '', VAULT_HREF);
      if (/^#\/settings\/site\/?$/.test(window.location.hash)) window.history.replaceState(window.history.state, '', SITE_HREF);
    };
    canonical();
    const onChange = () => {
      canonical();
      const next = parseHash(window.location.hash);
      setRoute((prev) => (toHash(prev) === toHash(next) ? prev : next));
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  // Apply the route in the same update as the click; waiting for the async
  // hashchange would remount the list after the user may already be typing.
  const navigate = useCallback((r: Route) => {
    const hash = toHash(r);
    window.location.hash = hash;
    setRoute(parseHash(hash));
  }, []);
  return [route, navigate];
}

/** Answer of GET /api/rental/me (only the part this screen uses). */
interface RentalMe {
  permissions: string[];
  /** False while rental is stopped (設定 › 使う機能); absent on a server from before the switch. */
  enabled?: boolean;
}

// The last answer about the switch, so the tabs do not move on every load while rental is stopped (this browser only).
const RENTAL_PAUSED_KEY = 'iyakusai-rental-paused';
function rememberedRentalPaused(): boolean {
  try {
    return window.localStorage.getItem(RENTAL_PAUSED_KEY) === '1';
  } catch {
    return false;
  }
}
function rememberRentalPaused(paused: boolean): void {
  try {
    if (paused) window.localStorage.setItem(RENTAL_PAUSED_KEY, '1');
    else window.localStorage.removeItem(RENTAL_PAUSED_KEY);
  } catch {
    // Not kept: the tab may show for a moment on the next load.
  }
}

/** Set by the rental phone screen before it sends a signed-out person to this screen. */
const RENTAL_RETURN_KEY = 'iyakusai-return';
const RENTAL_RETURN_PATH = /^\/(rental\/?|i\/IY-[A-Z0-9-]+)$/;

/** The app's screens with the compose window above them (2026-12-04): the window stays open across every screen. */
export function App() {
  return (
    <ComposeDockRoot>
      <AppScreens />
    </ComposeDockRoot>
  );
}

function AppScreens() {
  const [route, navigate] = useHashRoute();
  const dock = useComposeDock();
  const { setHost: setDockHost, openNew: openNewMail, openResubmit, openDraft, forgetDraft } = dock;
  const [refresh, setRefresh] = useState(0);
  const bump = useCallback(() => setRefresh((n) => n + 1), []);
  // The LINE list alone is read again once a conversation was marked read (2026-11-13): its unread count goes, while
  // the open conversation (and the place it holds) is left as it is.
  const [lineReadTick, setLineReadTick] = useState(0);
  const lineRead = useCallback(() => setLineReadTick((n) => n + 1), []);

  const loadSession = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SessionResponse>('GET', '/api/session', undefined, signal);
    },
    [refresh],
  );
  const session = useLoader(loadSession);
  const user = session.data?.user ?? null;
  // Mock authentication is shown only when the session explicitly confirms demo mode. Trusted-proxy
  // mode is known from the session or a proxy rejection; anything else (loading, 5xx, network) is unknown.
  const demoMode = session.data?.demoAuthentication === true;
  const accountSession = session.data && 'authMode' in session.data && session.data.authMode === 'account' ? session.data : null;
  const discordSession = session.data && 'authMode' in session.data && session.data.authMode === 'discord' ? session.data : null;
  const proxyMode = !accountSession && !discordSession && (session.data ? session.data.demoAuthentication === false : PROXY_ERRORS.has(session.error?.body?.error ?? ''));
  // Discord login (the committee's real login) puts the signed-in user into the common header; the
  // test and demo modes keep their own bar under a plain header.
  const bar = demoMode ? (
    <>
      <Masthead serverStatus={!!user} />
      <DemoBar user={user} onChanged={bump} />
    </>
  ) : discordSession ? (
    <DiscordBar
      session={discordSession}
      onLoggedOut={() => {
        navigate(EMPTY_ROUTE);
        bump();
      }}
      onOpenSettings={() => navigate({ ...EMPTY_ROUTE, view: 'settings' })}
    />
  ) : accountSession ? (
    <>
      <Masthead />
      <AccountBar
        session={accountSession}
        onLoggedOut={() => {
          navigate(EMPTY_ROUTE);
          bump();
        }}
      />
    </>
  ) : proxyMode ? (
    <>
      <Masthead />
      <ProxyBar user={user} />
    </>
  ) : (
    <>
      <Masthead />
      <SessionUnavailableBar />
    </>
  );

  // Task gateway status for the signed-in user (one request; gates the per-case task panels).
  const loadTaskContext = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return user ? api<TaskContextResponse>('GET', '/api/tasks/context', undefined, signal) : Promise.resolve(null);
    },
    [refresh, user],
  );
  const taskContext = useLoader(loadTaskContext);
  const caseTasks = !!taskContext.data?.enabled && !!taskContext.data.bound;

  // Rental permissions of the signed-in account: the 物品 entry appears only when the account holds one.
  // Not configured (404), not signed in (401) and no permission all mean no entry.
  const loadRental = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return user ? api<RentalMe>('GET', '/api/rental/me', undefined, signal).catch(() => null) : Promise.resolve(null);
    },
    [refresh, user],
  );
  const rental = useLoader(loadRental);
  // Stopped (設定 › 使う機能): the tab, the home part and the day-of links go; the ledger stays on the server.
  const rentalPaused = rental.data ? rental.data.enabled === false : rental.loading && rememberedRentalPaused();
  useEffect(() => {
    if (rental.data) rememberRentalPaused(rental.data.enabled === false);
  }, [rental.data]);
  const rentalEntry = (rental.data?.permissions.length ?? 0) > 0 && !rentalPaused;

  // パスワード帳 (2026-11-23): its tab is there for the members of a section and the access administrators, once the
  // server says so (vault.json). Everyone else never sees it; an error or an older server means no tab.
  const loadVaultMeta = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return user ? api<VaultMetaResponse>('GET', '/api/vault/meta', undefined, signal).catch(() => null) : Promise.resolve(null);
    },
    [refresh, user],
  );
  const vaultMeta = useLoader(loadVaultMeta);
  const vaultTab = !!vaultMeta.data?.enabled && vaultMeta.data.canOpen;

  // Webサイト (2026-11-23): its tab is there for the people who may write and the access administrators, once the server
  // says the editor is on (site-editor.json). Everyone else never sees it; an error or an older server means no tab.
  const loadSiteMeta = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return user ? api<SiteEditorMetaResponse>('GET', '/api/site-editor/meta', undefined, signal).catch(() => null) : Promise.resolve(null);
    },
    [refresh, user],
  );
  const siteMeta = useLoader(loadSiteMeta);
  const siteTab = !!siteMeta.data?.enabled && (siteMeta.data.canEdit || siteMeta.data.canAdminister);

  // Coming back from the rental screen: after signing in, return to the item that was being read.
  useEffect(() => {
    if (!user) return;
    let target: string | null;
    try {
      target = sessionStorage.getItem(RENTAL_RETURN_KEY);
      sessionStorage.removeItem(RENTAL_RETURN_KEY);
    } catch {
      return;
    }
    if (target && RENTAL_RETURN_PATH.test(target)) window.location.assign(target);
  }, [user]);

  // Committee mailbox (Discord login with the mail store): whether it exists here, whether this account may
  // open it yet, and whether this device must type the password again. 404: the synthetic inbox instead.
  const loadMailStatus = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      if (!user || !discordSession) return Promise.resolve(null);
      return api<MailStatusResponse>('GET', '/api/mail/status', undefined, signal).catch((err: unknown) => {
        if (err instanceof ApiFailure && err.status === 404) return null;
        throw err;
      });
    },
    [refresh, user, discordSession],
  );
  const mailStatus = useLoader(loadMailStatus);
  const committeeMail = mailStatus.data?.enabled === true ? mailStatus.data : null;
  const mailLocked = !!committeeMail && committeeMail.canOpen && committeeMail.reauthRequired;
  // Until the first answer, the kind of inbox is unknown: nothing about mail is loaded or decided yet.
  const mailStatusSettled = !discordSession || !mailStatus.loading || mailStatus.data !== null;

  const loadMailboxes = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      if (!user || !mailStatusSettled) return Promise.resolve([]);
      // Everyone in the committee reads the committee mailbox; the synthetic inbox keeps administrators out of mail.
      if (committeeMail) return committeeMail.canOpen && !committeeMail.reauthRequired ? api<MailboxSummary[]>('GET', '/api/mailboxes', undefined, signal) : Promise.resolve([]);
      return !user.canManageAccess ? api<MailboxSummary[]>('GET', '/api/mailboxes', undefined, signal) : Promise.resolve([]);
    },
    [refresh, user, committeeMail, mailStatusSettled],
  );
  const mailboxes = useLoader(loadMailboxes);

  // Sending from the committee mailbox: the From addresses this person holds a send grant for. Asked once,
  // when the mailbox or the Bot's mail screen is on screen (the other screens never need it; the Bot's mail screen
  // offers its own draft form only to those who cannot write in the mailbox).
  const sendScreen = route.view === 'mail' || route.view === 'contacts' || (route.view === 'bot' && route.botSection === 'mail');
  const mailOpen = !!committeeMail && committeeMail.canOpen && !committeeMail.reauthRequired && sendScreen;
  const loadSendOptions = useCallback(
    (signal: AbortSignal) => (mailOpen ? api<MailSendOptions>('GET', '/api/mail/send/options', undefined, signal).catch(() => null) : Promise.resolve(null)),
    [mailOpen],
  );
  const sendLoader = useLoader(loadSendOptions);
  const sendOptions = sendLoader.data;
  const canSendMail = !!sendOptions?.enabled && sendOptions.from.length > 0;
  // The person's drafts, for the count beside 下書き (read again when a draft is made, sent or discarded).
  const draftsTick = dock.draftsTick;
  const loadDraftList = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void draftsTick;
      if (!canSendMail) return Promise.resolve(null);
      return api<MailDraftsResponse>('GET', '/api/mail/drafts', undefined, signal).catch((err: unknown) => {
        if (err instanceof ApiFailure && err.status === 404) return null;
        throw err;
      });
    },
    [refresh, draftsTick, canSendMail],
  );
  const draftList = useLoader(loadDraftList);
  // Contacts <-> mail (memory only): a sender to add as a contact. New mail (to a contact, from a Bot draft, or a
  // returned request) opens in the compose window (2026-12-04). The search typed on home is handed over the same way
  // (never in the address bar, so not in the history). Each is forgotten as soon as its screen is left.
  const [contactPrefill, setContactPrefill] = useState<ContactPrefill | null>(null);
  const [contactQuery, setContactQuery] = useState('');
  const clearContactPrefill = useCallback(() => setContactPrefill(null), []);
  // The line after a new mail was sent (2026-11-03): shown once on its thread, and forgotten when another thread opens.
  const [newMailNote, setNewMailNote] = useState<{ threadId: string; text: string } | null>(null);
  if (newMailNote && route.threadId !== newMailNote.threadId) setNewMailNote(null);
  // The compose window (2026-12-04) lives above the screens: it is told who writes, and where a sent mail opens.
  useEffect(() => {
    setDockHost(
      user
        ? {
            options: canSendMail && sendOptions ? sendOptions : null,
            openThread: (threadId, note) => {
              navigate({ ...EMPTY_ROUTE, threadId });
              setNewMailNote({ threadId, text: note });
            },
            openApproval: (id) => navigate({ ...EMPTY_ROUTE, approval: id }),
            onChanged: bump,
          }
        : null,
    );
  }, [setDockHost, user, canSendMail, sendOptions, navigate, bump]);
  // An older link (`compose=1`, e.g. from the home screen) opens the window once and leaves the address (after the
  // window was told who writes, just above: effects run in order).
  useEffect(() => {
    if (!route.mailCompose || !canSendMail) return;
    openNewMail({ mailboxId: route.mailboxId });
    navigate({ ...route, mailCompose: false });
  }, [route, canSendMail, openNewMail, navigate]);
  const [handoffScreen, setHandoffScreen] = useState({ contactNew: route.contactNew, contacts: route.view === 'contacts' });
  if (handoffScreen.contactNew !== route.contactNew || handoffScreen.contacts !== (route.view === 'contacts')) {
    setHandoffScreen({ contactNew: route.contactNew, contacts: route.view === 'contacts' });
    if (!route.contactNew) setContactPrefill(null);
    if (route.view !== 'contacts') setContactQuery('');
  }

  // LINE accounts the user may read. 404 means LINE is not enabled on this server.
  // The committee's official LINE (2026-10-28) opens with its mailbox and, like it, to administrators too.
  const lineOpen = committeeMail ? committeeMail.canOpen && !committeeMail.reauthRequired : !!user && !user.canManageAccess;
  const loadLineAccounts = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void lineReadTick;
      if (!user || !mailStatusSettled || !lineOpen) return Promise.resolve([] as LineAccountSummary[]);
      return api<LineAccountSummary[]>('GET', '/api/line/accounts', undefined, signal).catch((err: unknown) => {
        if (err instanceof ApiFailure && err.status === 404) return [] as LineAccountSummary[];
        throw err;
      });
    },
    [refresh, lineReadTick, user, mailStatusSettled, lineOpen],
  );
  const lineAccounts = useLoader(loadLineAccounts);

  // The unified app hides the inbox until a mailbox or LINE account is connected, and opens on the home
  // screen (an empty address, or the inbox address while there is no inbox).
  const inboxCount = (mailboxes.data?.length ?? 0) + (lineAccounts.data?.length ?? 0);
  const inboxEntry = !discordSession || (committeeMail ? committeeMail.canOpen : inboxCount > 0);
  const inboxKnown = mailStatusSettled && mailboxes.data !== null && lineAccounts.data !== null;
  const landing = /^#?\/?$/.test(window.location.hash);
  useEffect(() => {
    if (user && discordSession && route.view === 'mail' && landing) navigate({ ...EMPTY_ROUTE, view: 'home' });
  }, [user, discordSession, landing, route.view, navigate]);
  // Push notifications (2026-12-04): once a member signs in, a subscription someone else turned on on this device stops.
  const memberId = discordSession && user ? user.id : null;
  useEffect(() => {
    if (memberId) void checkThisDevice();
  }, [memberId]);
  // Tabs are never hidden (a tab that comes and goes is confusing): an inbox that cannot be used says why.
  const inboxProblem =
    !discordSession || !inboxKnown
      ? null
      : committeeMail
        ? committeeMail.canOpen
          ? null
          : '受信箱はまだ公開前です（いまは試行中の委員だけが使えます）。公開されるまでお待ちください。'
        : inboxCount === 0
          ? 'このサーバーには、あなたが見られる受信箱がありません。'
          : null;

  useEffect(() => {
    const names: Record<Route['view'], string> = { home: 'ホーム', tasks: 'タスク', bot: 'Bot', mail: 'メール', line: '公式LINE', admin: '設定', settings: '設定', contacts: '連絡先', decisions: '決定事項', books: '会計', board: '掲示板', vault: 'パスワード帳', site: 'Webサイト', print: '印刷' };
    document.title = user ? `${names[route.view]}｜医薬祭 委員会アプリ` : '医薬祭 委員会アプリ';
  }, [route.view, user]);

  if (!session.data) {
    return (
      <div className="app">
        {bar}
        <main className="center">
          <LoadStatus loader={session} what="セッション" />
        </main>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="app">
        {bar}
        {discordSession ? (
          <DiscordLogin session={discordSession} onLoggedIn={bump} />
        ) : accountSession ? (
          <AccountLogin session={accountSession} onLoggedIn={bump} />
        ) : (
          <Login onLoggedIn={() => { navigate(EMPTY_ROUTE); bump(); }} />
        )}
      </div>
    );
  }

  // Same tabs, same order on every screen: the order, names and menus are in navLayout.ts (the rental screens repeat
  // them in src/rental-web/index.html and supplies.html). Here is only where each one goes.
  const navEntries: NavEntry[] = buildNav<NavTarget>({
    home: { href: '#/home', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'home' }) },
    tasks: { href: '#/tasks', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'tasks' }) },
    inbox: { href: '#/all', onSelect: () => navigate(EMPTY_ROUTE) },
    line: { href: '#/line', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'line' }) },
    contacts: { href: '#/contacts', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'contacts' }) },
    board: { href: BOARD_HREF, onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'board' }) },
    books: { href: '#/books', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'books' }) },
    rental: rentalPaused ? null : { href: '/rental' },
    // Only for the people who can open it (see vaultTab).
    vault: vaultTab ? { href: VAULT_HREF, onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'vault' }) } : null,
    // Only for the people who may write and the access administrators (see siteTab).
    site: siteTab ? { href: SITE_HREF, onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'site' }) } : null,
    // For everyone: the PDF is cut in this browser, and nothing goes to the server.
    print: { href: '#/print', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'print' }) },
    bot: { href: '#/bot', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'bot', botSection: 'ask' }) },
    settings: { href: '#/settings', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'settings' }) },
  });
  // The decision register has no tab of its own (the tabs stay as they are): it is reached from home, so home stays marked.
  const currentNav: NavKey = route.view === 'home' || route.view === 'decisions' ? 'home' : route.view === 'board' ? 'board' : route.view === 'tasks' ? 'tasks' : route.view === 'bot' ? 'bot' : route.view === 'contacts' ? 'contacts' : route.view === 'books' ? 'books' : route.view === 'line' ? 'line' : route.view === 'mail' ? 'inbox' : route.view === 'vault' ? 'vault' : route.view === 'site' ? 'site' : route.view === 'print' ? 'print' : 'settings';
  // Contacts exist with the committee mailbox (Discord login), for every committee member.
  const contactsEnabled = !!committeeMail;
  const topNav = <GlobalNav entries={navEntries} current={currentNav} />;

  if (route.view === 'home') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <HomeView
            userName={user.displayName}
            rental={rentalEntry}
            tasks={taskContext.data ?? null}
            mailboxes={mailboxes.data ?? []}
            lineAccounts={lineAccounts.data ?? []}
            inbox={committeeMail ? committeeMail.canOpen : inboxEntry && inboxCount > 0}
            inboxLocked={mailLocked}
            inboxUnhandledTotal={committeeMail?.unhandledTotal ?? null}
            approvals={committeeMail?.approvals ?? null}
            onOpenApprovals={() => navigate({ ...EMPTY_ROUTE, approval: 'list' })}
            refresh={refresh}
            onRefresh={bump}
            onOpenTasks={() => navigate({ ...EMPTY_ROUTE, view: 'tasks' })}
            onOpenInbox={(filter) => navigate({ ...EMPTY_ROUTE, inboxFilter: filter ?? null })}
            onOpenMailbox={(mailboxId) => navigate({ ...EMPTY_ROUTE, mailboxId, inboxFilter: 'unhandled' })}
            onOpenThread={(threadId) => navigate({ ...EMPTY_ROUTE, threadId, inboxFilter: 'unhandled' })}
            onOpenLine={(lineAccountId, filter) => navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: lineAccountId ?? null, inboxFilter: filter === undefined ? 'unhandled' : filter })}
            onOpenBot={(section) => navigate({ ...EMPTY_ROUTE, view: 'bot', botSection: section ?? 'ask' })}
            onOpenBoard={() => navigate({ ...EMPTY_ROUTE, view: 'board' })}
            onOpenContacts={
              contactsEnabled
                ? (query) => {
                    setContactQuery(query);
                    navigate({ ...EMPTY_ROUTE, view: 'contacts' });
                  }
                : undefined
            }
          />
        </div>
      </div>
    );
  }

  if (route.view === 'tasks') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className={`layout tasks-layout ${route.taskId || route.taskNew ? 'has-detail' : ''}`}>
          <TasksView
            route={{ workspaceId: route.taskWorkspaceId, taskId: route.taskId, creating: route.taskNew, remaining: route.taskRemaining, focus: route.taskFocus, calendarDate: route.taskCalendarDate }}
            refresh={refresh}
            onNavigate={(r) => navigate({ ...EMPTY_ROUTE, view: 'tasks', taskWorkspaceId: r.workspaceId, taskId: r.taskId, taskNew: r.creating, taskRemaining: route.taskRemaining, taskFocus: route.taskFocus })}
          />
        </div>
      </div>
    );
  }

  if (route.view === 'bot') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout bot-layout">
          <BotView
            section={route.botSection ?? 'ask'}
            jobId={route.botJobId}
            refresh={refresh}
            onNavigate={(section, jobId) => navigate({ ...EMPTY_ROUTE, view: 'bot', botSection: section, botJobId: jobId ?? null })}
            mail={{
              canSend: !mailStatusSettled || sendLoader.loading ? null : canSendMail,
              onUseDraft: (draft) => openNewMail({ botDraft: draft }),
              onCompose: () => openNewMail(),
            }}
          />
        </div>
      </div>
    );
  }

  if (route.view === 'board') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <BulletinView postId={route.boardPostId} creating={route.boardNew} />
      </div>
    );
  }

  if (route.view === 'decisions') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <DecisionsView decisionId={route.decisionId} creating={route.decisionNew} prefill={route.decisionPrefill} />
      </div>
    );
  }

  // The demo has synthetic contacts, organizations and accounting of its own (no committee mailbox).
  if (route.view === 'contacts' && (contactsEnabled || demoMode)) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className={`layout contacts-layout ${route.contactId || route.contactNew || route.contactImport ? 'has-detail' : ''}`}>
          <ContactsView
            route={{ contactId: route.contactId, creating: route.contactNew, importing: route.contactImport }}
            initialQuery={contactQuery}
            prefill={route.contactNew ? contactPrefill : null}
            onPrefillUsed={clearContactPrefill}
            canWriteMail={canSendMail}
            onWriteMail={(recipient) => openNewMail({ to: recipient })}
            onNavigate={(r) => navigate({ ...EMPTY_ROUTE, view: 'contacts', contactId: r.contactId, contactNew: r.creating, contactImport: r.importing })}
            refresh={refresh}
          />
        </div>
      </div>
    );
  }

  // 会計 exists with the committee mailbox (Discord login), like the contacts; the demo has synthetic books.
  if (route.view === 'books') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout books-layout">
          {contactsEnabled || demoMode ? (
            <BooksView section={route.booksSection} onSection={(booksSection) => navigate({ ...EMPTY_ROUTE, view: 'books', booksSection })} />
          ) : (
            <main className="main" aria-labelledby="books-unavailable-title">
              <h2 id="books-unavailable-title">会計</h2>
              {mailStatusSettled ? (
                <p className="status error" role="alert">
                  このサーバーでは会計を使えません。
                </p>
              ) : (
                <LoadStatus loader={mailStatus} what="会計" />
              )}
            </main>
          )}
        </div>
      </div>
    );
  }

  if (route.view === 'contacts') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <main className="main" aria-labelledby="contacts-unavailable-title">
            <h2 id="contacts-unavailable-title">連絡先</h2>
            {mailStatusSettled ? (
              <p className="status error" role="alert">
                このサーバーでは連絡先を使えません。
              </p>
            ) : (
              <LoadStatus loader={mailStatus} what="連絡先" />
            )}
          </main>
        </div>
      </div>
    );
  }

  if (route.view === 'vault') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <VaultView />
      </div>
    );
  }

  if (route.view === 'site') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <SiteView />
      </div>
    );
  }

  if (route.view === 'print') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <PrintView />
      </div>
    );
  }

  if (route.view === 'settings') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout settings-layout">
          <SettingsView
            session={session.data}
            user={user}
            tasks={taskContext.data ?? null}
            committeeMail={!!committeeMail}
            committeeLine={!!committeeMail && (lineAccounts.data?.length ?? 0) > 0}
            section={route.settingsSection}
            onSection={(settingsSection) => navigate({ ...EMPTY_ROUTE, view: 'settings', settingsSection })}
            onChanged={bump}
          />
        </div>
      </div>
    );
  }

  const mailboxList = mailboxes.data ?? [];
  const lineList = lineAccounts.data ?? [];
  // メール and 公式LINE are separate tabs (2026-11-03): each lists, opens and sends only its own kind.
  const lineTab = isLineRoute(route);
  const canSendFrom = (a: LineAccountSummary) => a.kind === 'official_account' && a.canReply && a.sending !== 'none';
  // The official account the viewer may send from: the send button and screen (2026-11-02).
  const sendableLine = lineList.find(canSendFrom) ?? null;
  // With one account there is no "all" entry: the tab opens on that account.
  const lineAccountId = route.lineAccountId ?? (lineList.length === 1 ? (lineList[0]?.id ?? null) : null);
  const broadcastAccount = lineTab && route.lineBroadcast ? (lineList.find((a) => a.id === (lineAccountId ?? sendableLine?.id) && canSendFrom(a)) ?? null) : null;
  // The synthetic inbox sends administrators to the access screen; the committee mailbox is read by everyone.
  const isAdminView = !committeeMail && (route.view === 'admin' || user.canManageAccess);
  // Approval before sending (2026-11-11): the waiting mail has its own list in the mail tab, when the server has it.
  const approvalCounts = committeeMail?.approvals ?? null;
  const approvalTotal = (approvalCounts?.toReview ?? 0) + (approvalCounts?.returned ?? 0);
  const approvalView = !lineTab && !isAdminView && !!approvalCounts && !!route.approval;
  const approvalId = approvalView && route.approval !== 'list' ? route.approval : null;
  const approvalEntry = !!approvalCounts && (canSendMail || approvalTotal > 0 || approvalView);
  const approvalBadge = approvalTotal > 0 && (
    <span className="count-badge" aria-label={[approvalCounts?.toReview ? `承認待ち ${approvalCounts.toReview} 件` : '', approvalCounts?.returned ? `差し戻し ${approvalCounts.returned} 件` : ''].filter(Boolean).join('・')}>
      {approvalTotal}
    </span>
  );
  // 送信箱 (2026-11-23): mail sent from the committee mailboxes, for everyone who reads the mail (sending or not).
  const sentEntry = !lineTab && !isAdminView && committeeMail?.sentBox === true && committeeMail.canOpen && !committeeMail.reauthRequired;
  const sentView = sentEntry && route.mailSent && !approvalView;
  // 下書き (2026-12-04): the person's own; the entry is there once the server answers the list (an older one has none).
  const draftsEntry = !lineTab && !isAdminView && canSendMail && !!draftList.data;
  const draftsView = !lineTab && !isAdminView && canSendMail && route.mailDrafts && !approvalView;
  const listView = approvalView || sentView || draftsView;
  const inboxDetail = !isAdminView && (lineTab ? !!route.conversationId || !!broadcastAccount : !!route.threadId || !!approvalId);
  // One message in two mailboxes counts once in the committee total; the per-mailbox counts would count it twice.
  const mailUnhandled = committeeMail?.unhandledTotal ?? mailboxList.reduce((n, m) => n + m.unhandledCount, 0);
  const lineUnhandled = lineList.reduce((n, a) => n + a.unhandledCount, 0);
  const lineUnread = lineList.reduce((n, a) => n + (a.unreadCount ?? 0), 0);
  /** 「（未対応 3・未読 2）」 for the narrow-width choice; empty when both are 0. */
  const lineCounts = (unhandled: number, unread: number) => {
    const parts = [unhandled > 0 ? `未対応 ${unhandled}` : '', unread > 0 ? `未読 ${unread}` : ''].filter(Boolean);
    return parts.length > 0 ? `（${parts.join('・')}）` : '';
  };
  const allMailTitle = committeeMail ? 'すべての受信箱' : 'すべての許可された受信箱';
  const scopeKey = lineTab ? (lineAccountId ? `l:${lineAccountId}` : 'line') : route.mailboxId ? `m:${route.mailboxId}` : 'all';
  const scopeAddress = !lineTab && route.mailboxId ? (mailboxList.find((m) => m.id === route.mailboxId)?.address ?? null) : null;
  // Below 1200px the side column folds into this choice above the list (same entries and counts).
  const scopeSwitcher = isAdminView ? null : lineTab ? (
    lineList.length > 1 ? (
      <label className="scope-switcher">
        <span className="sr-only">表示する LINE アカウント</span>
        <select value={scopeKey} onChange={(e) => navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: e.target.value.startsWith('l:') ? e.target.value.slice(2) : null })}>
          <option value="line">
            すべての LINE{lineCounts(lineUnhandled, lineUnread)}
          </option>
          {lineList.map((a) => (
            <option key={a.id} value={`l:${a.id}`}>
              {a.name}
              {lineCounts(a.unhandledCount, a.unreadCount ?? 0)}
            </option>
          ))}
        </select>
      </label>
    ) : null
  ) : (
    <label className="scope-switcher">
      <span className="sr-only">表示する受信箱</span>
      <select value={scopeKey} onChange={(e) => navigate(e.target.value.startsWith('m:') ? { ...EMPTY_ROUTE, mailboxId: e.target.value.slice(2) } : { ...EMPTY_ROUTE })}>
        <option value="all">
          {allMailTitle}
          {mailUnhandled > 0 ? `（未対応 ${mailUnhandled}）` : ''}
        </option>
        {mailboxList.map((m) => (
          <option key={m.id} value={`m:${m.id}`}>
            {m.name}
            {m.unhandledCount > 0 ? `（未対応 ${m.unhandledCount}）` : ''}
          </option>
        ))}
      </select>
    </label>
  );

  if (inboxProblem) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <main className="main" aria-labelledby="inbox-unavailable-title" data-testid="inbox-unavailable">
            <h2 id="inbox-unavailable-title">受信箱を開けません</h2>
            <p className="status error" role="alert">
              {inboxProblem}
            </p>
          </main>
        </div>
      </div>
    );
  }

  if (mailLocked) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <MailReauth idleHours={committeeMail.idleHours} onDone={bump} />
        </div>
      </div>
    );
  }

  if (lineTab && !isAdminView && lineAccounts.data !== null && lineList.length === 0) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <main className="main" aria-labelledby="line-unavailable-title" data-testid="line-unavailable">
            <h2 id="line-unavailable-title">公式LINE</h2>
            <p className="status error" role="alert">
              このサーバーには、あなたが見られる公式LINE のアカウントがありません。
            </p>
          </main>
        </div>
      </div>
    );
  }

  const adminHint = <p className="hint">{proxyMode ? '権限管理者' : 'デモ管理者'}は権限管理とモック同期だけを行えます。メール本文は閲覧できません。</p>;

  if (lineTab) {
    const lineName = lineAccountId ? (lineList.find((a) => a.id === lineAccountId)?.name ?? null) : null;
    const openSend = () => sendableLine && navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: sendableLine.id, lineBroadcast: true });
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className={`layout inbox-layout ${inboxDetail ? 'has-detail' : ''}`}>
          <div className="sidebar">
            {sendableLine && !isAdminView && (
              <section className="sidebar-send" aria-labelledby="sidebar-send-title">
                <h2 className="sidebar-title" id="sidebar-send-title">
                  送信
                </h2>
                <button
                  type="button"
                  className={`send-entry ${broadcastAccount ? 'active' : ''}`}
                  aria-current={broadcastAccount ? 'page' : undefined}
                  onClick={openSend}
                  data-testid="line-broadcast-side"
                >
                  公式LINEを送信
                </button>
                <p className="hint">選んだ相手（1 人でも複数でも）に送ります。</p>
              </section>
            )}
            <nav aria-label="公式LINE のアカウント">
              <h2 className="sidebar-title">公式LINE</h2>
              {isAdminView ? (
                adminHint
              ) : (
                <>
                  <LoadStatus loader={lineAccounts} what="LINE アカウント" compact />
                  {lineList.length > 1 && (
                    <button
                      type="button"
                      className={`nav-item ${lineAccountId === null && !broadcastAccount ? 'active' : ''}`}
                      aria-current={lineAccountId === null && !broadcastAccount ? 'page' : undefined}
                      onClick={() => navigate({ ...EMPTY_ROUTE, view: 'line' })}
                    >
                      <span className="mailbox-name">すべての LINE</span>
                      {lineUnread > 0 && (
                        <span className="unread-count" data-testid="line-all-unread">
                          未読 {lineUnread}
                        </span>
                      )}
                      {lineUnhandled > 0 && <span className="count-badge" aria-label={`未対応 ${lineUnhandled} 件`}>{lineUnhandled}</span>}
                    </button>
                  )}
                  <ul className="mailbox-list" aria-label="LINE アカウント">
                    {lineList.map((a) => (
                      <li key={a.id}>
                        <button
                          type="button"
                          className={`nav-item line-account ${lineAccountId === a.id && !broadcastAccount ? 'active' : ''}`}
                          aria-current={lineAccountId === a.id && !broadcastAccount ? 'page' : undefined}
                          title={a.name}
                          onClick={() => navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: a.id })}
                          data-line-account-id={a.id}
                        >
                          <span className="mailbox-name">{a.name}</span>
                          <span className="mailbox-meta">
                            {committeeMail ? (a.access === 'edit' ? 'メモ可' : '閲覧・対応') : a.access === 'edit' ? '編集可' : '閲覧のみ'}
                            {a.kind === 'legacy_archive' || a.sending === 'none' ? '・返信不可' : a.canReply ? (a.sending === 'mock' ? '・返信可（模擬）' : '・送信可') : '・返信権限なし'}
                          </span>
                          {(a.unreadCount ?? 0) > 0 && (
                            <span className="unread-count" data-testid="line-account-unread">
                              未読 {a.unreadCount}
                            </span>
                          )}
                          {a.unhandledCount > 0 && <span className="count-badge" aria-label={`未対応 ${a.unhandledCount} 件`}>{a.unhandledCount}</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </nav>
          </div>
          {isAdminView ? (
            <main className="main">
              <AdminPanel user={user} onChanged={bump} demoControls={demoMode} />
            </main>
          ) : (
            <>
              <section className="list-pane" aria-label="会話の一覧">
                {/* Below 1200px the side column is folded: sending shows here, marked apart from the list below. */}
                {sendableLine && (
                  <section className="list-compose" aria-labelledby="list-send-title">
                    <h2 className="list-compose-label" id="list-send-title">
                      送信
                    </h2>
                    <button type="button" className="secondary" onClick={openSend} data-testid="line-broadcast-open">
                      公式LINEを送信
                    </button>
                  </section>
                )}
                <ThreadList
                  key={scopeKey}
                  mailboxId={null}
                  lineAccountId={lineAccountId}
                  source="line"
                  initialFilter={route.inboxFilter}
                  onFiltersChanged={() => {
                    if (route.inboxFilter) navigate({ ...route, inboxFilter: null });
                  }}
                  switcher={scopeSwitcher}
                  allTitle="すべての LINE"
                  onReauthRequired={bump}
                  mailboxName={lineName}
                  selectedId={route.conversationId}
                  refresh={refresh + lineReadTick}
                  onChanged={bump}
                  onSelect={(selection) =>
                    navigate(
                      selection.kind === 'conversation'
                        ? { ...route, conversationId: selection.id, lineBroadcast: false }
                        : { ...EMPTY_ROUTE, threadId: selection.id },
                    )
                  }
                />
              </section>
              <section className="detail-pane" aria-label="会話の詳細">
                {inboxDetail && (
                  <button type="button" className="back-link" onClick={() => navigate({ ...route, conversationId: null, lineBroadcast: false })}>
                    ← 一覧に戻る
                  </button>
                )}
                {broadcastAccount ? (
                  <LineBroadcast key={broadcastAccount.id} accountId={broadcastAccount.id} refresh={refresh} onSent={bump} onClose={() => navigate({ ...route, lineBroadcast: false })} />
                ) : route.conversationId ? (
                  <LineConversation key={route.conversationId} conversationId={route.conversationId} refresh={refresh} onChanged={bump} onRead={lineRead} caseTasks={caseTasks} userId={user?.id ?? null} />
                ) : (
                  <div className="detail-placeholder">
                    <h2>会話を選択</h2>
                    <p>一覧から選ぶと、やりとりと対応状況・担当・ラベル・内部メモがここに出ます。{sendableLine ? '新しく送るときは「公式LINEを送信」から。' : ''}</p>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    );
  }

  const openCompose = () => openNewMail({ mailboxId: route.mailboxId });
  const openApprovals = () => navigate({ ...EMPTY_ROUTE, approval: 'list' });
  const openSent = () => navigate({ ...EMPTY_ROUTE, mailSent: true });
  // The drafts keep the thread being read open beside them.
  const openDrafts = () => navigate({ ...EMPTY_ROUTE, mailDrafts: true, threadId: route.threadId });
  const draftCount = draftList.data?.drafts.length ?? 0;
  return (
    <div className="app">
      {bar}
      {topNav}
      <div className={`layout inbox-layout mail-ui ${inboxDetail ? 'has-detail' : ''}`}>
        <div className="sidebar">
          {/* Sending apart from the mailboxes: a new-mail button above the list reads as part of the inbox.
              The Gmail-like look (2026-12-03): the round compose button on top, then the mailboxes, then the mail
              that was sent or waits for an approval; each a rounded row with its count on the right. */}
          {canSendMail && !isAdminView && (
            <section className="sidebar-send" aria-labelledby="sidebar-send-title">
              <h2 className="sr-only" id="sidebar-send-title">
                送信
              </h2>
              <button type="button" className={`send-entry compose-button ${dock.active ? 'active' : ''}`} onClick={openCompose} data-testid="compose-new">
                <MailIcon name="compose" size={22} />
                メールを送信
              </button>
              <p className="hint">委員会のアドレスから送ります。</p>
            </section>
          )}
          <nav aria-label="受信箱">
            <h2 className="sidebar-title">受信箱</h2>
            {isAdminView ? (
              adminHint
            ) : (
              <>
                <button
                  type="button"
                  className={`nav-item ${route.view === 'mail' && route.mailboxId === null && !listView ? 'active' : ''}`}
                  aria-current={route.mailboxId === null && !listView ? 'page' : undefined}
                  onClick={() => navigate({ ...EMPTY_ROUTE })}
                >
                  <MailIcon name="inboxes" />
                  <span className="mailbox-name">{allMailTitle}</span>
                  {mailUnhandled > 0 && <span className="count-badge" aria-label={`未対応 ${mailUnhandled} 件`}>{mailUnhandled}</span>}
                </button>
                <LoadStatus loader={mailboxes} what="受信箱" compact />
                {mailboxes.data && mailboxList.length === 0 && <p className="empty">閲覧を許可された受信箱はありません。</p>}
                <ul className="mailbox-list">
                  {mailboxList.map((m) => (
                    <li key={m.id}>
                      <button
                        type="button"
                        className={`nav-item ${route.mailboxId === m.id && !listView ? 'active' : ''}`}
                        aria-current={route.mailboxId === m.id && !listView ? 'page' : undefined}
                        title={`${m.name}（${m.address}）`}
                        onClick={() => navigate({ ...EMPTY_ROUTE, mailboxId: m.id })}
                        data-mailbox-id={m.id}
                      >
                        <MailIcon name="inbox" />
                        <span className="mailbox-name">{m.name}</span>
                        {/* Committee mail: every member edits the handling; the grant only adds notes (said in the detail). */}
                        {!committeeMail && <span className="mailbox-meta">{m.access === 'edit' ? '編集可' : '閲覧のみ'}</span>}
                        {m.unhandledCount > 0 && <span className="count-badge" aria-label={`未対応 ${m.unhandledCount} 件`}>{m.unhandledCount}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </nav>
          {(approvalEntry || sentEntry || draftsEntry) && !isAdminView && (
            <nav className="sidebar-sent" aria-label="送ったメール・下書き">
              {sentEntry && (
                <button type="button" className={`nav-item ${sentView ? 'active' : ''}`} aria-current={sentView ? 'page' : undefined} onClick={openSent} data-testid="sent-open">
                  <MailIcon name="sent" />
                  <span className="mailbox-name">送信箱</span>
                </button>
              )}
              {draftsEntry && (
                <button type="button" className={`nav-item ${draftsView ? 'active' : ''}`} aria-current={draftsView ? 'page' : undefined} onClick={openDrafts} data-testid="drafts-open">
                  <MailIcon name="draft" />
                  <span className="mailbox-name">下書き</span>
                  {draftCount > 0 && (
                    <span className="draft-count" aria-label={`${draftCount} 件`}>
                      {draftCount}
                    </span>
                  )}
                </button>
              )}
              {approvalEntry && (
                <button type="button" className={`nav-item ${approvalView ? 'active' : ''}`} aria-current={approvalView ? 'page' : undefined} onClick={openApprovals} data-testid="approvals-open">
                  <MailIcon name="approval" />
                  <span className="mailbox-name">承認待ち</span>
                  {approvalBadge}
                </button>
              )}
            </nav>
          )}
        </div>
        {isAdminView ? (
          <main className="main">
            <AdminPanel user={user} onChanged={bump} demoControls={demoMode} />
          </main>
        ) : (
          <>
            <section className="list-pane" aria-label="スレッド一覧">
              {/* Below 1200px the side column is folded: sending shows here, marked apart from the mailbox list below. */}
              {(canSendMail || approvalEntry || sentEntry || draftsEntry) && (
                <section className="list-compose" aria-labelledby="list-send-title">
                  <h2 className="list-compose-label" id="list-send-title">
                    送信
                  </h2>
                  {canSendMail && (
                    <button type="button" className="secondary" onClick={openCompose} data-testid="compose-new-list">
                      メールを送信
                    </button>
                  )}
                  {sentEntry && !sentView && (
                    <button type="button" className="secondary" onClick={openSent} data-testid="sent-open-list">
                      送信箱
                    </button>
                  )}
                  {draftsEntry && !draftsView && (
                    <button type="button" className="secondary" onClick={openDrafts} data-testid="drafts-open-list">
                      下書き{draftCount > 0 ? `（${draftCount}）` : ''}
                    </button>
                  )}
                  {approvalEntry && !approvalView && (
                    <button type="button" className="secondary" onClick={openApprovals} data-testid="approvals-open-list">
                      承認待ち{approvalBadge}
                    </button>
                  )}
                </section>
              )}
              {approvalView ? (
                <MailApprovalList refresh={refresh} selectedId={approvalId} onSelect={(id) => navigate({ ...EMPTY_ROUTE, approval: id })} onBack={() => navigate({ ...EMPTY_ROUTE })} />
              ) : sentView ? (
                <MailSentList
                  mailboxId={route.mailboxId}
                  mailboxes={mailboxList}
                  selectedThreadId={route.threadId}
                  refresh={refresh}
                  canSend={canSendMail}
                  onOpenThread={(threadId) => navigate({ ...EMPTY_ROUTE, mailboxId: route.mailboxId, mailSent: true, threadId })}
                  onChooseMailbox={(mailboxId) => navigate({ ...EMPTY_ROUTE, mailboxId, mailSent: true })}
                  onBack={() => navigate({ ...EMPTY_ROUTE })}
                  onReauthRequired={bump}
                />
              ) : draftsView ? (
                <MailDraftList
                  refresh={refresh + dock.draftsTick}
                  currentId={dock.draftId}
                  onOpen={openDraft}
                  onDiscarded={(id) => {
                    forgetDraft(id);
                    bump();
                  }}
                  onBack={() => navigate({ ...EMPTY_ROUTE, threadId: route.threadId })}
                  onReauthRequired={bump}
                />
              ) : (
              <ThreadList
                key={scopeKey}
                mailboxId={route.mailboxId}
                mailboxAddress={scopeAddress}
                lineAccountId={null}
                source="email"
                initialFilter={route.inboxFilter}
                onFiltersChanged={() => {
                  // The list's own filters replace a home link's (filter=), so a reload shows what is on screen.
                  if (route.inboxFilter) navigate({ ...route, inboxFilter: null });
                }}
                switcher={scopeSwitcher}
                allTitle={committeeMail ? 'すべての受信箱' : undefined}
                onReauthRequired={bump}
                mailboxName={route.mailboxId ? (mailboxList.find((m) => m.id === route.mailboxId)?.name ?? null) : null}
                selectedId={route.threadId}
                refresh={refresh}
                onChanged={bump}
                onSelect={(selection) =>
                  navigate(
                    selection.kind === 'thread'
                      ? { ...route, threadId: selection.id, mailCompose: false }
                      : { ...EMPTY_ROUTE, view: 'line', conversationId: selection.id },
                  )
                }
              />
              )}
            </section>
            <section className="detail-pane" aria-label={approvalView ? '依頼の内容' : 'スレッド詳細'}>
              {inboxDetail && (
                <button type="button" className="back-link" onClick={() => navigate({ ...route, threadId: null, mailCompose: false, approval: route.approval ? 'list' : null })}>
                  ← 一覧に戻る
                </button>
              )}
              {approvalId ? (
                <MailApprovalDetailView
                  key={approvalId}
                  id={approvalId}
                  refresh={refresh}
                  options={sendOptions}
                  onChanged={bump}
                  onResubmit={openResubmit}
                  onOpenThread={(threadId) => navigate({ ...EMPTY_ROUTE, threadId })}
                />
              ) : route.threadId ? (
                <ThreadDetail
                  key={route.threadId}
                  threadId={route.threadId}
                  refresh={refresh}
                  notice={newMailNote?.threadId === route.threadId ? newMailNote.text : null}
                  onChanged={bump}
                  caseTasks={caseTasks}
                  onReauthRequired={bump}
                  sendOptions={canSendMail ? sendOptions : null}
                  contacts={
                    contactsEnabled
                      ? {
                          onAdd: (prefill) => {
                            setContactPrefill(prefill);
                            navigate({ ...EMPTY_ROUTE, view: 'contacts', contactNew: true });
                          },
                          onOpen: (contactId) => navigate({ ...EMPTY_ROUTE, view: 'contacts', contactId }),
                        }
                      : null
                  }
                />
              ) : (
                <div className="detail-placeholder">
                  <h2>{approvalView ? '依頼を選択' : sentView ? '送ったメールを選択' : draftsView ? '下書きを選択' : '受信内容を選択'}</h2>
                  <p>{approvalView ? '一覧から選ぶと、送る内容と、承認・差し戻しなどの操作がここに出ます。' : sentView ? '一覧から選ぶと、そのメールのスレッド（相手からの返信も）がここに出ます。' : draftsView ? '一覧から選ぶと、右下の窓で続きを書けます。' : '一覧から選ぶと、本文と対応状況・担当・ラベル・内部メモがここに出ます。'}</p>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
