import type { Route } from '@playwright/test';
import type { MailDraftContent, MailDraftView } from '../../src/shared/mailDrafts.js';

// The drafts routes of the compose window (2026-12-04) as a small in-memory fake for the browser tests that answer
// the API themselves (tests/mailbox/drafts.test.ts covers the server). Not answered: the route falls through.

export interface DraftsFake {
  drafts: Map<string, MailDraftView>;
  /** Every call, in order: "POST", "PUT md_… v1", "DELETE md_…", … */
  calls: string[];
  /** The next PUT answers 409 (another tab saved first). */
  conflictNext: boolean;
  handle: (route: Route) => Promise<boolean>;
}

export function draftsFake(mailboxNames: Record<string, string>): DraftsFake {
  const fake: DraftsFake = { drafts: new Map(), calls: [], conflictNext: false, handle: async () => false };
  let seq = 0;
  let clock = Date.parse('2026-12-04T10:00:00Z');
  const now = () => new Date((clock += 60_000)).toISOString();
  fake.handle = async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json }).then(() => true);
    if (path === '/api/mail/drafts' && request.method() === 'GET') {
      const drafts = [...fake.drafts.values()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((d) => ({ id: d.id, version: d.version, mailboxId: d.content.mailboxId, mailboxName: mailboxNames[d.content.mailboxId] ?? null, to: d.content.to, subject: d.content.subject, snippet: d.content.body.replace(/\s+/g, ' ').trim().slice(0, 100), attachments: d.content.attachments.length, updatedAt: d.updatedAt }));
      return respond({ drafts, max: 100 });
    }
    if (path === '/api/mail/drafts' && request.method() === 'POST') {
      fake.calls.push('POST');
      const { content } = request.postDataJSON() as { content: MailDraftContent };
      seq += 1;
      const at = now();
      const view: MailDraftView = { id: `md_${seq.toString(16).padStart(16, '0')}`, version: 1, content, createdAt: at, updatedAt: at };
      fake.drafts.set(view.id, view);
      return respond(view, 201);
    }
    const one = /^\/api\/mail\/drafts\/(md_[0-9a-f]{16})$/.exec(path);
    if (!one) return false;
    const id = one[1]!;
    const stored = fake.drafts.get(id);
    if (request.method() === 'GET') return stored ? respond(stored) : respond({ error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' }, 404);
    if (request.method() === 'DELETE') {
      fake.calls.push(`DELETE ${id}`);
      if (!stored) return respond({ error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' }, 404);
      fake.drafts.delete(id);
      return respond({ deleted: true });
    }
    if (request.method() === 'PUT') {
      const { expectedVersion, content } = request.postDataJSON() as { expectedVersion: number; content: MailDraftContent };
      fake.calls.push(`PUT ${id} v${expectedVersion}`);
      if (!stored) return respond({ error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' }, 404);
      if (fake.conflictNext || expectedVersion !== stored.version) {
        fake.conflictNext = false;
        const newer = { ...stored, version: stored.version + 1, updatedAt: now() };
        fake.drafts.set(id, newer);
        return respond({ error: 'conflict', message: 'この下書きは、別の画面か端末で先に保存されました。', details: { version: newer.version } }, 409);
      }
      const view = { ...stored, version: stored.version + 1, content, updatedAt: now() };
      fake.drafts.set(id, view);
      return respond(view);
    }
    return false;
  };
  return fake;
}
