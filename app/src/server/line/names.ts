import type { LineConversation, LineState } from './types.js';

// What the committee calls a person (2026-11-30). In the official account's admin screen the committee renames
// each friend, in practice to the organization and its representative. The Messaging API never returns that
// name, only the person's own LINE display name, which the receiver keeps as the conversation's `title`. The
// admin screen's chat history (contract A, history.ts) carries the admin-screen name as each row's chat name,
// and a received row keeps it as its sender. That name is shown first; the LINE name stays as a second name.
// Nothing is stored: the name follows from rows already imported, and a newer history row with another chat
// name (renamed in the admin screen) wins.

/** The admin screen's name for a 1:1 conversation, from its newest received history row; null when none. */
export function adminNameOf(state: LineState, conv: LineConversation): string | null {
  if (conv.target.kind !== 'messaging_api' || conv.target.type !== 'user') return null;
  let newest: { at: string; name: string } | null = null;
  for (const m of state.messages) {
    if (m.conversationId !== conv.id || m.provenance.source !== 'oa_history' || m.direction !== 'inbound') continue;
    const name = m.senderLabel.trim();
    if (name && (!newest || m.sentAt > newest.at)) newest = { at: m.sentAt, name };
  }
  return newest?.name ?? null;
}

/** The name to show for a conversation: the admin screen's when known, else LINE's. */
export function shownTitle(state: LineState, conv: LineConversation): string {
  return adminNameOf(state, conv) ?? conv.title;
}

/** LINE's own display name, when the shown name is another one (shown beside it); else null. */
export function lineNameBeside(state: LineState, conv: LineConversation): string | null {
  const admin = adminNameOf(state, conv);
  return admin !== null && admin !== conv.title ? conv.title : null;
}
