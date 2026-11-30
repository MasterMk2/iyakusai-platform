import type { User } from '../domain/types.js';
import { canReadLine } from './access.js';
import type { LineConversation, LineState } from './types.js';

// What the committee calls a person (2026-11-30). In the official account's admin screen the committee renames
// each friend, in practice to the organization and its representative. The Messaging API never returns that
// name, only the person's own LINE display name, which the receiver keeps as the conversation's `title`. The
// admin screen's chat history (contract A, history.ts) carries the admin-screen name as each row's chat name,
// and a received row keeps it as its sender. That name is shown first; the LINE name stays as a second name.
// A committee member can also give a conversation a name of their own (`customTitle`, naming.ts), shown before
// both. Nothing else is stored: the admin screen's name follows from rows already imported, and a newer history
// row with another chat name (renamed in the admin screen) wins.

/**
 * The read-only history conversations shown inside a 1:1 conversation (`mergedInto`, 2026-11-30). With a viewer,
 * only those the viewer may read (their rows are never shown to someone who cannot read the history account).
 */
export function mergedHistoryOf(state: LineState, conv: LineConversation, viewer?: User): LineConversation[] {
  return state.conversations.filter((c) => c.mergedInto?.conversationId === conv.id && (!viewer || canReadLine(state, viewer, c.accountId)));
}

/** The admin screen's name for a 1:1 conversation, from its newest received history row (merged ones too); null when none. */
export function adminNameOf(state: LineState, conv: LineConversation): string | null {
  if (conv.target.kind !== 'messaging_api' || conv.target.type !== 'user') return null;
  const ids = new Set([conv.id, ...mergedHistoryOf(state, conv).map((c) => c.id)]);
  let newest: { at: string; name: string } | null = null;
  for (const m of state.messages) {
    if (!ids.has(m.conversationId) || m.provenance.source !== 'oa_history' || m.direction !== 'inbound') continue;
    const name = m.senderLabel.trim();
    if (name && (!newest || m.sentAt > newest.at)) newest = { at: m.sentAt, name };
  }
  return newest?.name ?? null;
}

/** The name without a committee member's own: the admin screen's when known, else LINE's. */
export function automaticTitle(state: LineState, conv: LineConversation): string {
  return adminNameOf(state, conv) ?? conv.title;
}

/** The name to show for a conversation: a committee member's, else the admin screen's, else LINE's. */
export function shownTitle(state: LineState, conv: LineConversation): string {
  return conv.customTitle?.name ?? automaticTitle(state, conv);
}

/** LINE's own display name of a 1:1 conversation, when the shown name is another one (shown beside it); else null. */
export function lineNameBeside(state: LineState, conv: LineConversation): string | null {
  if (conv.target.kind !== 'messaging_api' || conv.target.type !== 'user') return null;
  return shownTitle(state, conv) !== conv.title ? conv.title : null;
}
