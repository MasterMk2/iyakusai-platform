import { boardPostHref } from '../../shared/bulletin.js';
import type { PushMessage } from '../../shared/push.js';
import type { BulletinRow } from '../bulletin/store.js';
import type { ApprovalNotice } from '../mailbox/approval-notice.js';
import type { LineArrival } from '../mailbox/routes.js';
import { pushSubject } from './service.js';

// What each kind shows on the lock screen (2026-12-04): the kind in the title, the subject (or the conversation's
// name) in the text, as the chair chose. Never the mail's or the message's text, an address or a phone number. The
// address it opens is a path of this app, so the notification cannot be pointed elsewhere.

const APPROVAL_TITLE: Record<ApprovalNotice['kind'], string> = {
  requested: 'メールの承認依頼',
  approved: '依頼したメールが承認・送信されました',
  returned: '依頼したメールが差し戻されました',
};

export function approvalPush(notice: ApprovalNotice): PushMessage {
  return {
    title: APPROVAL_TITLE[notice.kind],
    body: pushSubject(notice.subject),
    url: `/#/all?approval=${encodeURIComponent(notice.requestId)}`,
    tag: `approval-${notice.requestId}`,
  };
}

export function linePush(arrival: Pick<LineArrival, 'accountId' | 'conversationId' | 'title' | 'count'>): PushMessage {
  return {
    title: '公式LINE の新着',
    body: arrival.count > 1 ? `${pushSubject(arrival.title, 60)}（${arrival.count} 件）` : pushSubject(arrival.title, 60),
    url: `/#/line/${encodeURIComponent(arrival.accountId)}?conv=${encodeURIComponent(arrival.conversationId)}`,
    // One notification per conversation: a newer one replaces the older.
    tag: `line-${arrival.conversationId}`,
  };
}

export function bulletinPush(row: BulletinRow): PushMessage {
  return {
    title: row.input.important ? '掲示板：重要なお知らせ' : '掲示板の新しいお知らせ',
    body: pushSubject(row.input.title),
    url: `/${boardPostHref(row.id)}`,
    tag: `bulletin-${row.id}`,
  };
}
