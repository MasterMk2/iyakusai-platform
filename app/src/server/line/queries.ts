import type { HandlingStatus, LabelFacet, TriageView } from '../../shared/api.js';
import type { LineAccountSummary, LineConversationDetail, LineInboxItem, LineMessageView, LineSending } from '../../shared/line.js';
import { normalizeForSearch } from '../domain/queries.js';
import type { AppState, User } from '../domain/types.js';
import { canEditLine, canReadLine, canReplyLine, canTriageLine, lineGrant, permittedConversations, readableConversation } from './access.js';
import { shadowedHistory } from './history.js';
import { isInboundImage } from './inbound-media.js';
import { fileView } from './files.js';
import { MEDIA_PATH } from './media.js';
import { lineNameBeside, mergedHistoryOf, shownTitle } from './names.js';
import { mergeView, namingView } from './naming.js';
import { draftFileIds, draftImageIds, evaluateTarget, intentImages, outboxView, targetView } from './reply.js';
import type { LineAccount, LineConversation, LineMessage, LineState, OutboxIntent } from './types.js';

export const sendingOf = (account: LineAccount): LineSending => (account.outbound === 'push' ? 'live' : account.outbound === 'push_mock' ? 'mock' : 'none');

// LINE read paths. Each starts from permittedConversations()/readableConversation(),
// so filters, snippets, counts, facets and paging only see permitted accounts.
// People are never linked across sources or accounts by name, address or ID.

export interface LineQuery {
  accountId?: string;
  q?: string;
  status?: HandlingStatus;
  label?: string;
  assignee?: string;
}

export type NameOf = (userId: string) => string;

/** The people LINE shows names of and offers as assignees (the mail state, or the committee's Discord people). */
export type LinePeople = Pick<AppState, 'users'>;

export function namesFrom(mail: LinePeople): NameOf {
  return (id) => (id === 'system' ? 'システム（取り込み）' : (mail.users.find((u) => u.id === id)?.displayName ?? '（不明な利用者）'));
}

function accountOf(state: LineState, accountId: string) {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) throw new Error(`integrity: missing LINE account ${accountId}`);
  return account;
}

/**
 * Stable timeline order: send time, then ID, regardless of arrival order. A history row that the webhook (or this
 * app's own send) already shows is left out, whichever of the two arrived first (2026-11-02). The rows of history
 * conversations shown inside this one come too (2026-11-30); with a viewer, only those of history they may read.
 */
export function messagesOf(state: LineState, conv: LineConversation, viewer?: User): LineMessage[] {
  const ids = new Set([conv.id, ...mergedHistoryOf(state, conv, viewer).map((c) => c.id)]);
  const own = state.messages.filter((m) => ids.has(m.conversationId));
  const hidden = shadowedHistory(own, state.outbox, conv);
  return own.filter((m) => !hidden.has(m.id)).sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.id.localeCompare(b.id));
}

function searchableText(m: LineMessage): string {
  return m.content.kind === 'text' ? m.content.text : '';
}

function snippet(text: string, terms: string[]): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const first = terms[0];
  if (first) {
    const idx = normalizeForSearch(flat).indexOf(first);
    if (idx > 30) return `…${flat.slice(idx - 30, idx + 90)}`;
  }
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
}

function triageMatches(conv: LineConversation, user: User, q: LineQuery): boolean {
  if (q.status && conv.triage.status !== q.status) return false;
  if (q.label && !conv.triage.labels.includes(q.label)) return false;
  if (q.assignee) {
    const target = q.assignee === 'me' ? user.id : q.assignee;
    if (q.assignee === 'none' ? conv.triage.assigneeId !== null : conv.triage.assigneeId !== target) return false;
  }
  return true;
}

/** Where the person read up to in each conversation (2026-11-13), for the unread count; `since` where they have no place. */
export interface UnreadPlaces {
  places: Map<string, string>;
  since: string;
}

/**
 * Messages from the other side after the place (2026-11-13). The committee's own sends do not count, nor a withdrawn
 * message, nor a row of the admin screen's history (it repeats what the receiver brought, and pictures are not
 * matched up with it).
 */
export function unreadOf(messages: LineMessage[], place: string): number {
  const seen = Date.parse(place);
  return messages.filter((m) => countsAsUnread(m) && Date.parse(m.sentAt) > seen).length;
}

const countsAsUnread = (m: LineMessage): boolean => m.direction === 'inbound' && m.provenance.source !== 'oa_history' && m.content.kind !== 'unsent';

/** Unread messages in each of the given conversations, in one pass over the messages (the accounts' totals). */
function unreadByConversation(state: LineState, conversationIds: ReadonlySet<string>, unread: UnreadPlaces): Map<string, number> {
  const places = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const m of state.messages) {
    if (!conversationIds.has(m.conversationId) || !countsAsUnread(m)) continue;
    let place = places.get(m.conversationId);
    if (place === undefined) {
      place = Date.parse(unread.places.get(m.conversationId) ?? unread.since);
      places.set(m.conversationId, place);
    }
    if (Date.parse(m.sentAt) > place) counts.set(m.conversationId, (counts.get(m.conversationId) ?? 0) + 1);
  }
  return counts;
}

/** The conversations a list shows: the permitted ones, without history shown inside a 1:1 conversation (2026-11-30). */
function listedConversations(state: LineState, user: User, accountId?: string): LineConversation[] {
  return permittedConversations(state, user, accountId).filter((c) => !c.mergedInto);
}

/** The text a list row shows for a send from this app: its body, or what it carried when it had none. */
function sentText(o: OutboxIntent): string {
  if (o.body.trim()) return o.body;
  const images = intentImages(o).length;
  const files = o.files?.length ?? 0;
  return images + files > 0 ? `（${[images > 0 ? `画像 ${images} 枚` : '', files > 0 ? `ファイル ${files} 個` : ''].filter(Boolean).join('・')}）` : '';
}

/**
 * The newest send from this app in each conversation (2026-12-04), so the list's latest text and time include it as
 * LINE's own list does. A failed send never reached the other side and is left out.
 */
function latestSends(state: LineState): Map<string, OutboxIntent> {
  const latest = new Map<string, OutboxIntent>();
  for (const o of state.outbox) {
    if (o.status === 'failed') continue;
    const prev = latest.get(o.conversationId);
    if (!prev || o.createdAt > prev.createdAt || (o.createdAt === prev.createdAt && o.id > prev.id)) latest.set(o.conversationId, o);
  }
  return latest;
}

export function collectLineItems(state: LineState, names: NameOf, user: User, q: LineQuery, unread?: UnreadPlaces | null): LineInboxItem[] {
  const terms = q.q ? normalizeForSearch(q.q).split(/\s+/).filter(Boolean) : [];
  const sends = latestSends(state);
  const items: LineInboxItem[] = [];
  for (const conv of listedConversations(state, user, q.accountId)) {
    if (!triageMatches(conv, user, q)) continue;
    const messages = messagesOf(state, conv, user);
    const account = accountOf(state, conv.accountId);
    // Both names find the conversation: the admin screen's (shown) and LINE's own.
    const head = normalizeForSearch(`${shownTitle(state, conv)}\n${conv.title}\n${account.name}`);
    const matched = terms.length === 0
      ? messages
      : messages.filter((m) => {
          const hay = `${head}\n${normalizeForSearch(`${m.senderLabel}\n${searchableText(m)}`)}`;
          return terms.every((t) => hay.includes(t));
        });
    const titleMatch = terms.length > 0 && terms.every((t) => head.includes(t));
    if (terms.length > 0 && matched.length === 0 && !titleMatch) continue;
    const latest = messages[messages.length - 1];
    const latestText = [...(matched.length > 0 ? matched : messages)].reverse().find((m) => m.content.kind === 'text');
    // A send from this app newer than the newest message is shown as the latest (when searching, only if it matches).
    const sent = sends.get(conv.id);
    const sentBody = sent ? sentText(sent) : '';
    const sentShown =
      sent && sentBody && (!latestText || sent.createdAt >= latestText.sentAt) && (terms.length === 0 || matched.length === 0 || terms.every((t) => normalizeForSearch(sentBody).includes(t)));
    const latestAt = [latest?.sentAt, sent?.createdAt].filter((x): x is string => !!x).sort().pop();
    items.push({
      source: 'line',
      conversationId: conv.id,
      account: { id: account.id, name: account.name, kind: account.kind },
      title: shownTitle(state, conv),
      targetType: targetView(conv).type,
      latestAt: latestAt ?? conv.eligibility.relationAt ?? '1970-01-01T00:00:00.000Z',
      messageCount: messages.length,
      matchCount: terms.length === 0 ? messages.length : matched.length,
      snippet: sentShown ? snippet(sentBody, terms) : latestText ? snippet(searchableText(latestText), terms) : '（表示できる本文はありません）',
      senders: [...new Set(messages.filter((m) => m.direction === 'inbound').map((m) => m.senderLabel))],
      statuses: [conv.triage.status],
      labels: [...conv.triage.labels].sort(),
      assignees: conv.triage.assigneeId ? [names(conv.triage.assigneeId)] : [],
      canSetStatus: canTriageLine(state, user, conv.accountId),
      triageVersion: conv.triage.version,
      ...(unread ? { unreadCount: unreadOf(messages, unread.places.get(conv.id) ?? unread.since) } : {}),
    });
  }
  return items;
}

export function lineLabelFacets(state: LineState, user: User, accountId?: string): LabelFacet[] {
  const counts = new Map<string, number>();
  for (const c of listedConversations(state, user, accountId)) for (const l of c.triage.labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts.entries()].map(([label, count]) => ({ label, count }));
}

export function lineAccountSummaries(state: LineState, user: User, unread?: UnreadPlaces | null): LineAccountSummary[] {
  return state.accounts
    .filter((a) => canReadLine(state, user, a.id))
    .map((a) => {
      const convs = listedConversations(state, user, a.id);
      const unreadCounts = unread ? unreadByConversation(state, new Set(convs.map((c) => c.id)), unread) : null;
      return {
        id: a.id,
        name: a.name,
        kind: a.kind,
        access: lineGrant(state, user, a.id).level as 'read' | 'edit',
        canReply: canReplyLine(state, user, a.id),
        sending: sendingOf(a),
        conversationCount: convs.length,
        unhandledCount: convs.filter((c) => c.triage.status === 'unhandled').length,
        ...(unreadCounts ? { unreadCount: [...unreadCounts.values()].reduce((n, c) => n + c, 0) } : {}),
      };
    });
}

export function lineTriageView(state: LineState, mail: LinePeople, user: User, conv: LineConversation): TriageView {
  const id = conv.triage.assigneeId;
  const assignee = id ? mail.users.find((u) => u.id === id) : undefined;
  return {
    version: conv.triage.version,
    status: conv.triage.status,
    labels: [...conv.triage.labels],
    assignee: id
      ? {
          id,
          displayName: assignee?.displayName ?? '（不明な利用者）',
          ...(canEditLine(state, user, conv.accountId) ? { hasMailboxAccess: assignee ? canReadLine(state, assignee, conv.accountId) : false } : {}),
        }
      : null,
  };
}

/** Where the screen reads a received image (see inbound-media.ts). */
export const inboundImagePath = (conversationId: string, messageId: string) => `/api/line/conversations/${conversationId}/messages/${messageId}/image`;

function messageView(m: LineMessage, inboundImages: boolean): LineMessageView {
  return {
    id: m.id,
    direction: m.direction,
    senderLabel: m.senderLabel,
    sentAt: m.sentAt,
    content: m.content,
    provenance: m.provenance.source,
    ...(m.history ? { history: { staff: m.history.staff, autoReply: m.history.autoReply } } : {}),
    ...(inboundImages && isInboundImage(m) ? { imageUrl: inboundImagePath(m.conversationId, m.id) } : {}),
  };
}

export function lineConversationDetail(
  state: LineState,
  mail: LinePeople,
  user: User,
  conversationId: string,
  now: string,
  inFlight: ReadonlySet<string>,
  imagesEnabled = false,
  inboundImages = false,
  filesEnabled = false,
): LineConversationDetail {
  const conv = readableConversation(state, user, conversationId);
  const account = accountOf(state, conv.accountId);
  const names = namesFrom(mail);
  const nowMs = Date.parse(now);
  const canReply = canReplyLine(state, user, conv.accountId);
  const check = evaluateTarget(state, conv, nowMs);
  // The screen's own draft; a draft made from Discord stays there.
  const draft = state.drafts.find((d) => d.conversationId === conv.id && d.authorId === user.id && (d.via ?? 'app') === 'app');
  const draftImage = draft?.imageId ? (state.media ?? []).find((m) => m.id === draft.imageId) : undefined;
  return {
    conversationId: conv.id,
    account: { id: account.id, name: account.name, kind: account.kind },
    access: lineGrant(state, user, conv.accountId).level as 'read' | 'edit',
    sending: sendingOf(account),
    canTriage: canTriageLine(state, user, conv.accountId),
    title: shownTitle(state, conv),
    lineName: lineNameBeside(state, conv),
    naming: namingView(state, user, conv),
    merge: mergeView(state, user, conv),
    origin: conv.origin,
    target: targetView(conv),
    messages: messagesOf(state, conv, user).map((m) => messageView(m, inboundImages)),
    triage: lineTriageView(state, mail, user, conv),
    notes: conv.notes.map((n) => ({ id: n.id, authorName: names(n.authorId), createdAt: n.createdAt, body: n.body })),
    history: conv.history.map((h) => ({ id: h.id, at: h.at, actorName: names(h.actorId), action: h.action, from: h.from, to: h.to })),
    reply: {
      // A group whose member count is still unknown: the preview reads it from LINE.
      available: canReply && (check.ok || check.countPending === true),
      canReply,
      reason: !check.ok && !check.countPending ? check.reason : canReply ? null : 'この LINE アカウントで返信する権限がありません（閲覧・対応情報の権限とは別です）。',
      draft:
        canReply && draft
          ? {
              id: draft.id,
              version: draft.version,
              body: draft.body,
              updatedAt: draft.updatedAt,
              imageId: draft.imageId ?? null,
              imagePreviewUrl: draftImage ? `${MEDIA_PATH}/${draftImage.preview.file}` : null,
              images: draftImageIds(draft).flatMap((id) => {
                const m = (state.media ?? []).find((x) => x.id === id);
                return m ? [{ id: m.id, previewUrl: `${MEDIA_PATH}/${m.preview.file}` }] : [];
              }),
              files: draftFileIds(draft).flatMap((id) => {
                const a = (state.attachments ?? []).find((x) => x.id === id);
                return a ? [fileView(a)] : [];
              }),
            }
          : null,
      imagesEnabled: canReply && imagesEnabled,
      filesEnabled: canReply && imagesEnabled && filesEnabled,
    },
    outbox: state.outbox
      .filter((o) => o.conversationId === conv.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .map((o) => outboxView(o, names, nowMs, inFlight.has(o.id))),
  };
}
