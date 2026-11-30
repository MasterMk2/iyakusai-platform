import type { LineMergeTarget, LineMergeView, LineNamingView } from '../../shared/line.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { canEditLine, canReadLine, canReplyLine, readableConversation } from './access.js';
import { automaticTitle, lineNameBeside, mergedHistoryOf, shownTitle } from './names.js';
import { nextLineId, type LineConversation, type LineState } from './types.js';

// Naming a conversation and showing a read-only history conversation inside a 1:1 conversation (2026-11-30).
//
// Both change what the send confirmation calls the person, so they need more than the labels do: an edit or a send
// grant on the account (the people who write to the person). Merging also needs reading the history account. Both
// are recorded in the conversations' history and can be undone; nothing moves (the history rows stay where they
// were imported, and the 1:1 conversation reads them while `mergedInto` points to it). Whether a person can be sent
// to is never changed: history rows are not webhook events (reply.ts, contract §2).

export const LINE_NAME_MAX = 60;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** An edit or a send grant on the account. */
export const canNameLine = (state: LineState, user: User, accountId: string) => canEditLine(state, user, accountId) || canReplyLine(state, user, accountId);

const kindOf = (state: LineState, conv: LineConversation) => state.accounts.find((a) => a.id === conv.accountId)?.kind;
const isHistory = (state: LineState, conv: LineConversation) => kindOf(state, conv) === 'legacy_archive' && conv.target.kind === 'legacy_chat';
const isPerson = (state: LineState, conv: LineConversation) => kindOf(state, conv) === 'official_account' && conv.target.kind === 'messaging_api' && conv.target.type === 'user';
/** The send time of the conversation's newest message (its own rows), or null. */
function newestOf(state: LineState, conv: LineConversation): string | null {
  let newest: string | null = null;
  for (const m of state.messages) if (m.conversationId === conv.id && (newest === null || m.sentAt > newest)) newest = m.sentAt;
  return newest;
}
const maskedId = (conv: LineConversation) => (conv.target.kind === 'messaging_api' ? `…${conv.target.id.slice(-4)}` : '');

function record(state: LineState, conv: LineConversation, actorId: string, now: string, action: 'renamed' | 'history_merged' | 'history_unmerged', from: string | null, to: string | null) {
  conv.history.push({ id: nextLineId(state, 'lhist'), at: now, actorId, action, from, to });
}

/** Gives a conversation of the official account a name of the committee's own; an empty name goes back to the automatic one. */
export function renameConversation(state: LineState, user: User, conversationId: string, name: string, now: string): LineNamingView {
  const conv = readableConversation(state, user, conversationId);
  if (conv.target.kind !== 'messaging_api') throw new DomainError('validation', '旧履歴の会話の名前は変えられません。');
  if (!canNameLine(state, user, conv.accountId)) {
    throw new DomainError('forbidden', '名前を変えるには、この LINE アカウントの編集か送信の権限が要ります。権限管理者に依頼してください。');
  }
  const text = name.normalize('NFC').trim();
  if (CONTROL.test(text)) throw new DomainError('validation', '名前に改行や制御文字は使えません。');
  if (Array.from(text).length > LINE_NAME_MAX) throw new DomainError('validation', `名前は ${LINE_NAME_MAX} 文字までです。`);
  const before = shownTitle(state, conv);
  const custom = text === '' || text === automaticTitle(state, conv) ? null : text;
  if (custom === (conv.customTitle?.name ?? null)) return namingView(state, user, conv);
  if (custom === null) delete conv.customTitle;
  else conv.customTitle = { name: custom, by: user.id, at: now };
  record(state, conv, user.id, now, 'renamed', before, shownTitle(state, conv));
  return namingView(state, user, conv);
}

export function namingView(state: LineState, user: User, conv: LineConversation): LineNamingView {
  return {
    custom: conv.customTitle?.name ?? null,
    automatic: automaticTitle(state, conv),
    canRename: conv.target.kind === 'messaging_api' && canNameLine(state, user, conv.accountId),
  };
}

/** Merging needs the history readable and an edit or a send grant on an official account (on the target's, checked there). */
function canMerge(state: LineState, user: User, history: LineConversation): boolean {
  return canReadLine(state, user, history.accountId) && state.accounts.some((a) => a.kind === 'official_account' && canNameLine(state, user, a.id));
}

function historyConversation(state: LineState, user: User, conversationId: string): LineConversation {
  const conv = readableConversation(state, user, conversationId);
  if (!isHistory(state, conv)) throw new DomainError('validation', '1:1 の会話にまとめられるのは、旧履歴の会話だけです。');
  if (!canMerge(state, user, conv)) {
    throw new DomainError('forbidden', '旧履歴をまとめるには、公式LINE の編集か送信の権限が要ります。権限管理者に依頼してください。');
  }
  return conv;
}

/** The 1:1 conversations a history conversation can be shown in, the most recent first. */
export function mergeTargets(state: LineState, user: User, historyId: string): LineMergeTarget[] {
  historyConversation(state, user, historyId);
  return state.conversations
    .filter((c) => isPerson(state, c) && canReadLine(state, user, c.accountId) && canNameLine(state, user, c.accountId))
    .map((c) => ({
      conversationId: c.id,
      title: shownTitle(state, c),
      lineName: lineNameBeside(state, c),
      maskedId: maskedId(c),
      latestAt: newestOf(state, c),
    }))
    .sort((a, b) => (b.latestAt ?? '').localeCompare(a.latestAt ?? '') || a.conversationId.localeCompare(b.conversationId));
}

/** Shows a history conversation inside a 1:1 conversation (the same one again: nothing changes). */
export function mergeHistory(state: LineState, user: User, historyId: string, targetId: string, now: string): LineMergeView {
  const history = historyConversation(state, user, historyId);
  const target = state.conversations.find((c) => c.id === targetId);
  if (!target || !canReadLine(state, user, target.accountId)) throw notFound();
  if (!isPerson(state, target)) throw new DomainError('validation', 'まとめ先は、公式LINE の 1:1 の会話だけです。');
  if (!canNameLine(state, user, target.accountId)) throw new DomainError('forbidden', 'まとめ先の LINE アカウントの編集か送信の権限が要ります。');
  if (history.mergedInto) {
    if (history.mergedInto.conversationId === target.id) return mergeView(state, user, history);
    throw new DomainError('conflict', 'この旧履歴は別の会話にまとめてあります。先に元に戻してください。');
  }
  const targetBefore = shownTitle(state, target);
  history.mergedInto = { conversationId: target.id, by: user.id, at: now };
  record(state, history, user.id, now, 'history_merged', history.title, targetBefore);
  record(state, target, user.id, now, 'history_merged', history.title, targetBefore);
  return mergeView(state, user, history);
}

/** Shows the history conversation on its own again. */
export function unmergeHistory(state: LineState, user: User, historyId: string, now: string): LineMergeView {
  const history = historyConversation(state, user, historyId);
  const into = history.mergedInto;
  if (!into) return mergeView(state, user, history);
  const target = state.conversations.find((c) => c.id === into.conversationId);
  if (target && !canNameLine(state, user, target.accountId)) throw new DomainError('forbidden', 'まとめ先の LINE アカウントの編集か送信の権限が要ります。');
  const targetTitle = target ? shownTitle(state, target) : null;
  delete history.mergedInto;
  record(state, history, user.id, now, 'history_unmerged', history.title, targetTitle);
  if (target) record(state, target, user.id, now, 'history_unmerged', history.title, targetTitle);
  return mergeView(state, user, history);
}

export function mergeView(state: LineState, user: User, conv: LineConversation): LineMergeView {
  const intoConv = conv.mergedInto ? state.conversations.find((c) => c.id === conv.mergedInto!.conversationId) : undefined;
  return {
    into: intoConv && canReadLine(state, user, intoConv.accountId) ? { conversationId: intoConv.id, accountId: intoConv.accountId, title: shownTitle(state, intoConv) } : null,
    from: mergedHistoryOf(state, conv, user).map((h) => ({ conversationId: h.id, accountId: h.accountId, title: h.title, messageCount: state.messages.filter((m) => m.conversationId === h.id).length })),
    canMerge: isHistory(state, conv) ? canMerge(state, user, conv) : isPerson(state, conv) && canNameLine(state, user, conv.accountId),
  };
}
