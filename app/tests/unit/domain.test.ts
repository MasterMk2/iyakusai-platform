import { describe, expect, it } from 'vitest';
import { MOCK_FEED, SAMPLE_MAILBOXES, SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { MockInboundConnector } from '../../src/server/connector/mock.js';
import { canRead, permittedReceipts } from '../../src/server/domain/access.js';
import { setGrant } from '../../src/server/domain/admin.js';
import { getReceipt, getThread, labelFacets, listThreads, mailboxSummaries } from '../../src/server/domain/queries.js';
import { displayRecipients } from '../../src/server/domain/recipients.js';
import { StateStore } from '../../src/server/domain/store.js';
import { applyBatches, applyFetchedItems, fetchAll } from '../../src/server/domain/sync.js';
import { addNote, assigneeCandidates, normalizeLabels, updateTriage } from '../../src/server/domain/triage.js';
import { DomainError, type AppState } from '../../src/server/domain/types.js';
import { ADMIN, EDITOR_A, EDITOR_C, NOACCESS_D, memberOf, R, seedState, T0, VIEWER_B } from '../helpers.js';

const page = { page: 1, pageSize: 50 };

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof DomainError) return err.code;
    throw err;
  }
  return 'ok';
}

function connectorFor(state: AppState, failing: string | null = null) {
  return new MockInboundConnector({ releasedBatch: () => state.mockConnector.releasedBatch, failingSourceKey: () => failing });
}

describe('synthetic fixtures', () => {
  it('use only reserved .example/.invalid addresses', () => {
    const text = JSON.stringify({ MOCK_FEED, SAMPLE_MAILBOXES, SAMPLE_USERS });
    const emails = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g) ?? [];
    expect(emails.length).toBeGreaterThan(10);
    for (const email of emails) expect(email).toMatch(/\.(example|invalid)$/);
    const urls = text.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
    for (const url of urls) expect(new URL(url).hostname).toMatch(/\.example$/);
  });
});

describe('message / receipt separation', () => {
  it('stores one message for a two-mailbox delivery but keeps separate receipts and handling data', async () => {
    const state = await seedState();
    const sales = state.receipts.find((r) => r.id === R.salesContract)!;
    const billing = state.receipts.find((r) => r.id === R.billingContract)!;
    expect(sales.messageId).toBe(billing.messageId);
    expect(sales.threadId).not.toBe(billing.threadId);
    expect(sales.triage).toMatchObject({ labels: ['契約'], status: 'unhandled', assigneeId: null });
    expect(billing.triage).toMatchObject({ labels: ['請求'], status: 'on_hold', assigneeId: EDITOR_C });
    expect(sales.notes).toHaveLength(0);
    expect(billing.notes).toHaveLength(1);

    // Editing one receipt never touches the other.
    updateTriage(state, memberOf(state, EDITOR_A), R.salesContract, { expectedVersion: 1, status: 'done', labels: ['契約', '完了確認'] }, T0);
    expect(state.receipts.find((r) => r.id === R.billingContract)!.triage).toMatchObject({ labels: ['請求'], status: 'on_hold' });
  });

  it('threads per mailbox; every current member reads the same threads, a non-member none', async () => {
    const state = await seedState();
    const c = memberOf(state, EDITOR_C); // billing edit + sales read
    const billingThread = getThread(state, c, state.receipts.find((r) => r.id === R.billingContract)!.threadId);
    expect(billingThread.receipts.map((r) => r.receiptId)).toEqual([R.billingContract, R.billingContractReply]);
    const salesThread = getThread(state, c, state.receipts.find((r) => r.id === R.salesContract)!.threadId);
    expect(salesThread.receipts).toHaveLength(1);
    // A has no billing grant, but a current member reads every approved shared mailbox (app/docs/requirements.md R13).
    const a = memberOf(state, EDITOR_A);
    expect(getThread(state, a, billingThread.threadId).receipts.map((r) => r.receiptId)).toEqual([R.billingContract, R.billingContractReply]);
    // No member proof (the demo administrator) or a deactivated member: refused.
    expect(code(() => getThread(state, memberOf(state, ADMIN), billingThread.threadId))).toBe('forbidden');
    state.users.find((u) => u.id === EDITOR_A)!.disabled = true;
    expect(code(() => getThread(state, a, billingThread.threadId))).toBe('forbidden');
  });
});

describe('recipient display policy', () => {
  it('shows the own mailbox and external addresses but never other app mailboxes', async () => {
    const state = await seedState();
    const c = memberOf(state, EDITOR_C);
    const salesView = getReceipt(state, c, R.salesContract);
    const billingView = getReceipt(state, c, R.billingContract);
    expect(salesView.to.map((a) => a.address)).toEqual(['sales@shared-mail.example']);
    expect(billingView.to.map((a) => a.address)).toEqual(['billing@shared-mail.example']);
    expect(salesView.cc.map((a) => a.address)).toEqual(['partner2@partner.example']);
    // Independent of the viewer's grants: the same rule for everyone.
    const mbx = SAMPLE_MAILBOXES[0]!;
    expect(displayRecipients([{ name: null, address: 'SALES@shared-mail.example' }, { name: null, address: mbx.address }], mbx, SAMPLE_MAILBOXES)).toEqual([
      { name: null, address: mbx.address },
    ]);
  });

  it('never exposes hidden delivery metadata in views', async () => {
    const state = await seedState();
    const json = JSON.stringify(getThread(state, memberOf(state, EDITOR_C), state.receipts.find((r) => r.id === R.billingContract)!.threadId));
    expect(json).not.toMatch(/mock-src-|mock-billing-|Delivered-To|providerMessageId|sourceMailboxKey|contract-100@/);
  });
});

describe('mock synchronization', () => {
  it('is idempotent and never erases local handling data', async () => {
    const state = await seedState();
    const before = structuredClone(state.receipts);
    const report = applyBatches(state, 'mock-inbound', await fetchAll(state, connectorFor(state), 'full'), ADMIN, T0);
    expect(report.imported).toBe(0);
    expect(report.duplicates).toBe(before.length);
    expect(state.receipts).toEqual(before);
  });

  it('imports released items, counts duplicates and rejects malformed items without aborting', async () => {
    const state = await seedState();
    const receiptsBefore = state.receipts.length;
    state.mockConnector.releasedBatch = 2;
    const report = applyBatches(state, 'mock-inbound', await fetchAll(state, connectorFor(state), 'incremental'), ADMIN, T0);
    expect(report).toMatchObject({ imported: 2, duplicates: 1, rejected: 1, failed: 0 });
    expect(state.receipts.length).toBe(receiptsBefore + 2);
    const login = state.receipts.find((r) => r.id === R.supportLogin)!;
    expect(login.triage).toMatchObject({ status: 'in_progress', assigneeId: EDITOR_A, labels: ['要確認'] });
    // A new reply joins the existing sales thread.
    const quoteThread = state.receipts.find((r) => r.id === R.salesQuote)!.threadId;
    expect(state.receipts.filter((r) => r.threadId === quoteThread)).toHaveLength(2);
  });

  it('keeps the cursor of a failed mailbox so a retry imports exactly the missing items', async () => {
    const state = await seedState();
    state.mockConnector.releasedBatch = 2;
    const failing = applyBatches(state, 'mock-inbound', await fetchAll(state, connectorFor(state, 'mock-src-support'), 'incremental'), ADMIN, T0);
    expect(failing.failed).toBe(1);
    expect(failing.mailboxes.find((m) => m.mailboxId === 'mbx-support')).toMatchObject({ failed: true, imported: 0 });
    expect(failing.imported).toBe(1); // sales reply
    const retry = applyBatches(state, 'mock-inbound', await fetchAll(state, connectorFor(state), 'incremental'), ADMIN, T0);
    expect(retry).toMatchObject({ imported: 1, duplicates: 1, failed: 0 });
    const again = applyBatches(state, 'mock-inbound', await fetchAll(state, connectorFor(state), 'incremental'), ADMIN, T0);
    expect(again).toMatchObject({ imported: 0, duplicates: 0, rejected: 0 });
  });

  it('treats a Message-ID collision with different content as a separate message', async () => {
    const state = await seedState();
    const mailbox = state.mailboxes[0]!;
    const base = {
      receivedAt: '2026-09-10T00:00:00.000Z',
      deliveredTo: mailbox.address,
      headers: { messageId: '<login-001@customer.example>', subject: '別内容', from: { address: 'other@customer.example' } },
      text: 'different',
    };
    const out = applyFetchedItems(state, 'mock-inbound', mailbox, [{ providerMessageId: 'collide-1', ...base }]);
    expect(out.imported).toBe(1);
    const created = state.receipts[state.receipts.length - 1]!;
    expect(created.messageId).not.toBe(state.receipts.find((r) => r.id === R.supportLogin)!.messageId);
  });
});

describe('mailbox ACL', () => {
  it('lets every current member read every approved shared mailbox, never by grant or assignment; refuses others', async () => {
    const state = await seedState();
    const ids = (u: string) => new Set(permittedReceipts(state, memberOf(state, u)).map((r) => r.mailboxId));
    const every = new Set(['mbx-support', 'mbx-sales', 'mbx-billing']);
    // The default is that every current member reads every shared mailbox (app/docs/requirements.md R13).
    // Exceptions (people who may not read) are to be added later.
    for (const u of [EDITOR_A, VIEWER_B, EDITOR_C, NOACCESS_D]) expect(ids(u), u).toEqual(every);
    expect(code(() => ids(ADMIN))).toBe('forbidden');
    expect(new Set(permittedReceipts(state, memberOf(state, EDITOR_A), 'mbx-billing').map((r) => r.mailboxId))).toEqual(new Set(['mbx-billing']));
    expect(code(() => permittedReceipts(state, memberOf(state, EDITOR_A), 'mbx-unknown'))).toBe('not_found');
    // Membership ends or the member is deactivated: the next read is refused.
    state.committeeSharedMailReadPolicy!.syntheticCurrentMemberIds = [EDITOR_A, VIEWER_B, EDITOR_C];
    expect(code(() => ids(NOACCESS_D))).toBe('forbidden');
    state.users.find((u) => u.id === VIEWER_B)!.disabled = true;
    expect(code(() => ids(VIEWER_B))).toBe('forbidden');
  });

  it('rejects edits without an edit grant (403) and hides receipts from non-members (404)', async () => {
    const state = await seedState();
    expect(code(() => updateTriage(state, memberOf(state, VIEWER_B), R.supportLogin, { expectedVersion: 1, status: 'done' }, T0))).toBe('forbidden');
    expect(code(() => addNote(state, memberOf(state, VIEWER_B), R.supportLogin, 'x', T0))).toBe('forbidden');
    // A reads billing as a member, but has no grant there: editing is still refused.
    expect(code(() => updateTriage(state, memberOf(state, EDITOR_A), R.billingLate, { expectedVersion: 1, status: 'done' }, T0))).toBe('forbidden');
    expect(code(() => addNote(state, memberOf(state, NOACCESS_D), R.supportLogin, 'x', T0))).toBe('forbidden');
    // No member proof: the receipt does not exist for them, for reads and writes alike.
    expect(code(() => getReceipt(state, memberOf(state, ADMIN), R.supportLogin))).toBe('not_found');
    expect(code(() => updateTriage(state, memberOf(state, ADMIN), R.supportLogin, { expectedVersion: 1, status: 'done' }, T0))).toBe('not_found');
    state.users.find((u) => u.id === NOACCESS_D)!.disabled = true;
    expect(code(() => getReceipt(state, memberOf(state, NOACCESS_D), R.supportLogin))).toBe('not_found');
  });

  it('assigning requires an existing grant and does not grant any', async () => {
    const state = await seedState();
    const a = memberOf(state, EDITOR_A);
    expect(code(() => updateTriage(state, a, R.salesQuote, { expectedVersion: 1, assigneeId: VIEWER_B }, T0))).toBe('validation');
    expect(code(() => updateTriage(state, a, R.salesQuote, { expectedVersion: 1, assigneeId: 'u-missing' }, T0))).toBe('validation');
    expect(assigneeCandidates(state, a, R.salesQuote).map((u) => u.id).sort()).toEqual([EDITOR_A, EDITOR_C]);
    updateTriage(state, a, R.salesQuote, { expectedVersion: 1, assigneeId: EDITOR_C }, T0);
    expect(canRead(state, EDITOR_C, 'mbx-sales')).toBe(true);
    // Revoke C's sales grant: the assignment stays and editors see the warning flag. C still reads the mail as a
    // current member (grants govern handling only), but is no longer an assignee candidate.
    setGrant(state, memberOf(state, ADMIN), { userId: EDITOR_C, mailboxId: 'mbx-sales', level: 'none', expectedVersion: 1 }, T0);
    expect(getReceipt(state, memberOf(state, EDITOR_C), R.salesQuote).access).toBe('read');
    expect(getReceipt(state, a, R.salesQuote).triage.assignee).toMatchObject({ id: EDITOR_C, hasMailboxAccess: false });
    expect(canRead(state, EDITOR_C, 'mbx-sales')).toBe(false);
    expect(assigneeCandidates(state, a, R.salesQuote).map((u) => u.id)).toEqual([EDITOR_A]);
  });

  it('ends reading on every read path at once when membership ends or the member is deactivated', async () => {
    const state = await seedState();
    const q = { ...page, q: '請求限定キーワード' };
    expect(listThreads(state, memberOf(state, VIEWER_B), q).total).toBe(1);
    // Grants govern handling only: taking B's billing read grant away leaves B's reading as it is.
    setGrant(state, memberOf(state, ADMIN), { userId: VIEWER_B, mailboxId: 'mbx-billing', level: 'none', expectedVersion: 1 }, T0);
    expect(listThreads(state, memberOf(state, VIEWER_B), q).total).toBe(1);
    // Dropped from the current members: the next request carries no member proof.
    state.committeeSharedMailReadPolicy!.syntheticCurrentMemberIds = [EDITOR_A, EDITOR_C, NOACCESS_D];
    const b = memberOf(state, VIEWER_B);
    expect(code(() => listThreads(state, b, q))).toBe('forbidden');
    expect(code(() => getReceipt(state, b, R.billingLate))).toBe('not_found');
    expect(code(() => labelFacets(state, b))).toBe('forbidden');
    expect(code(() => mailboxSummaries(state, b))).toBe('forbidden');
    // Deactivated: even a proof issued for the current request stops working.
    const c = memberOf(state, EDITOR_C);
    expect(listThreads(state, c, q).total).toBe(1);
    state.users.find((u) => u.id === EDITOR_C)!.disabled = true;
    expect(code(() => listThreads(state, c, q))).toBe('forbidden');
    expect(code(() => getReceipt(state, c, R.billingLate))).toBe('not_found');
    expect(code(() => labelFacets(state, c))).toBe('forbidden');
    expect(code(() => mailboxSummaries(state, c))).toBe('forbidden');
  });

  it('keeps the demo administrator away from mail', async () => {
    const state = await seedState();
    const admin = memberOf(state, ADMIN);
    expect(code(() => setGrant(state, admin, { userId: ADMIN, mailboxId: 'mbx-support', level: 'read', expectedVersion: 1 }, T0))).toBe('validation');
    expect(code(() => setGrant(state, memberOf(state, EDITOR_A), { userId: EDITOR_A, mailboxId: 'mbx-billing', level: 'edit', expectedVersion: 1 }, T0))).toBe('forbidden');
    expect(code(() => setGrant(state, admin, { userId: VIEWER_B, mailboxId: 'mbx-sales', level: 'read', expectedVersion: 99 }, T0))).toBe('conflict');
  });
});

describe('thread list, search, counts and paging', () => {
  it('forms search results, snippets, counts and pages from the shared mailboxes, for members only', async () => {
    const state = await seedState();
    const a = memberOf(state, EDITOR_A);
    const b = memberOf(state, VIEWER_B);
    // A has no billing grant and still finds the billing-only keyword: members read every shared mailbox.
    for (const [name, u] of [['A', a], ['B', b]] as const) {
      const hit = listThreads(state, u, { ...page, q: '請求限定キーワード' });
      expect(hit.total, name).toBe(1);
      expect(hit.items[0]!.snippet, name).toContain('請求限定キーワード');
    }
    expect(code(() => listThreads(state, memberOf(state, ADMIN), { ...page, q: '請求限定キーワード' }))).toBe('forbidden');

    // The same contract mail reached sales and billing: one thread per mailbox (sales 1 receipt, billing 2).
    const contractA = listThreads(state, a, { ...page, q: '契約更新' });
    expect(contractA.items.map((i) => `${i.mailbox.id}:${i.receiptCount}`).sort()).toEqual(['mbx-billing:2', 'mbx-sales:1']);
    const contractC = listThreads(state, memberOf(state, EDITOR_C), { ...page, q: '契約更新', mailboxId: 'mbx-billing' });
    expect(contractC.items.map((i) => [i.mailbox.id, i.receiptCount])).toEqual([['mbx-billing', 2]]);

    const all = listThreads(state, a, page);
    const permittedThreads = new Set(permittedReceipts(state, a).map((r) => r.threadId));
    expect(all.total).toBe(permittedThreads.size);
    const pages = Array.from({ length: Math.ceil(all.total / 2) }, (_, i) => i + 1);
    const paged = pages.flatMap((p) => listThreads(state, a, { page: p, pageSize: 2 }).items.map((i) => i.threadId));
    expect(paged).toEqual(all.items.map((i) => i.threadId));
    expect(listThreads(state, a, { page: 99, pageSize: 2 }).items).toEqual([]);
  });

  it('filters by status, label and assignee; label facets are the same for every member and follow the mailbox scope', async () => {
    const state = await seedState();
    const a = memberOf(state, EDITOR_A);
    expect(listThreads(state, a, { ...page, status: 'in_progress' }).items.map((i) => i.subject)).toEqual(['ログインできません']);
    expect(listThreads(state, a, { ...page, assignee: 'me' }).total).toBe(1);
    expect(listThreads(state, a, { ...page, label: '請求' }).total).toBe(1);
    const labels = ['契約', '請求', '請求限定ラベル', '要確認'].sort();
    for (const id of [EDITOR_A, VIEWER_B, EDITOR_C, NOACCESS_D]) {
      expect(labelFacets(state, memberOf(state, id)).map((l) => l.label).sort(), id).toEqual(labels);
    }
    const billingLabels = labelFacets(state, a, 'mbx-billing').map((l) => l.label);
    expect(billingLabels).toContain('請求限定ラベル');
    expect(billingLabels).not.toContain('要確認');
    expect(code(() => labelFacets(state, memberOf(state, ADMIN)))).toBe('forbidden');
  });

  it('searches HTML-only content through the plain-text path without matching script text', async () => {
    const state = await seedState();
    const a = memberOf(state, EDITOR_A);
    expect(listThreads(state, a, { ...page, q: 'イベント属性' }).total).toBe(1);
    expect(listThreads(state, a, { ...page, q: '__smmXss' }).total).toBe(0);
  });
});

describe('triage mutations', () => {
  it('validates, versions and records history; rejects stale writes keeping the newer state', async () => {
    const state = await seedState();
    const a = memberOf(state, EDITOR_A);
    const first = updateTriage(state, a, R.salesQuote, { expectedVersion: 1, status: 'in_progress', labels: [' 見積 ', '見積', 'ＶＩＰ'] }, T0);
    expect(first).toMatchObject({ version: 2, status: 'in_progress', labels: ['見積', 'VIP'] });
    expect(code(() => updateTriage(state, a, R.salesQuote, { expectedVersion: 1, status: 'done' }, T0))).toBe('conflict');
    expect(getReceipt(state, a, R.salesQuote).triage).toMatchObject({ version: 2, status: 'in_progress' });
    const history = getReceipt(state, a, R.salesQuote).history.map((h) => [h.action, h.from, h.to]);
    expect(history).toEqual([
      ['status', '未対応', '対応中'],
      ['labels', null, '見積, VIP'],
    ]);
    // No-op save neither bumps the version nor adds history.
    expect(updateTriage(state, a, R.salesQuote, { expectedVersion: 2, status: 'in_progress' }, T0).version).toBe(2);
    // done is reachable and reversible; it is only an internal state.
    expect(updateTriage(state, a, R.salesQuote, { expectedVersion: 2, status: 'done' }, T0).status).toBe('done');
    expect(updateTriage(state, a, R.salesQuote, { expectedVersion: 3, status: 'unhandled', assigneeId: null }, T0).status).toBe('unhandled');
  });

  it('rejects invalid labels and notes', async () => {
    const state = await seedState();
    const a = memberOf(state, EDITOR_A);
    expect(code(() => normalizeLabels(['']))).toBe('validation');
    expect(code(() => normalizeLabels(['x'.repeat(21)]))).toBe('validation');
    expect(code(() => normalizeLabels(['a\u0007']))).toBe('validation');
    expect(code(() => normalizeLabels(['1', '2', '3', '4', '5', '6', '7', '8', '9']))).toBe('validation');
    expect(code(() => addNote(state, a, R.salesQuote, '   ', T0))).toBe('validation');
    expect(code(() => addNote(state, a, R.salesQuote, 'x'.repeat(2001), T0))).toBe('validation');
    const note = addNote(state, a, R.salesQuote, '  合成メモ  ', T0);
    expect(note.body).toBe('合成メモ');
    const view = getReceipt(state, a, R.salesQuote);
    expect(view.history.at(-1)).toMatchObject({ action: 'note_added', from: null, to: null });
    // Note on the sales receipt is invisible from the billing receipt of the same message.
    const c = memberOf(state, EDITOR_C);
    expect(getReceipt(state, c, R.billingContract).notes.map((n) => n.body)).toEqual(['サンプルメモ: 請求窓口だけの内部メモです。']);
  });
});

describe('state store', () => {
  it('leaves state untouched when a transaction throws', async () => {
    const store = new StateStore(await seedState(), null);
    const before = JSON.stringify(store.current);
    expect(() =>
      store.transact((s) => {
        s.receipts[0]!.triage.status = 'done';
        throw new DomainError('validation', 'boom');
      }),
    ).toThrow('boom');
    expect(JSON.stringify(store.current)).toBe(before);
  });
});
