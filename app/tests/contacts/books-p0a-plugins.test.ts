import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimNumber, claimsStore } from '../../src/server/books/claims/store.js';
import { featureFlags, featureOn } from '../../src/server/books/features.js';
import { isSelf, ownedBySelf, requireNotSelf } from '../../src/server/books/not-self.js';
import { BooksStore } from '../../src/server/books/store.js';
import { BOOKS_BACKUP_TABLES, BOOKS_MODULE_SCHEMAS } from '../../src/server/books/tables.js';
import { DomainError } from '../../src/server/domain/types.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// The plug-in points of 会計 (2026-12-03, P0a): the parts' tables, the claims moved to claims/ without a change, the
// switches of the parts (off by default), and the shared "someone other than the person checks" rule. Synthetic
// names and amounts only. The switches are tried with a made-up part: the real list (books-features.ts) is empty.

vi.mock('../../src/shared/books-features.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/shared/books-features.js')>();
  return { ...real, BOOKS_FEATURES: [{ key: 'trial-part', label: '試しの機能', owner: 'P0a' }] };
});

vi.setConfig({ testTimeout: 60_000 });

const LIST = [{ key: 'trial-part', label: '試しの機能', owner: 'P0a' }];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-p0a-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('books p0a: someone other than the person checks', () => {
  it('tells the person from someone else, and refuses the person with the given words', () => {
    expect(isSelf('u-1', 'u-1')).toBe(true);
    expect(isSelf('u-1', 'u-2')).toBe(false);
    expect(isSelf('u-1', null)).toBe(false);
    expect(isSelf('u-1', undefined)).toBe(false);
    expect(isSelf('', '')).toBe(false);
    expect(() => requireNotSelf('u-1', 'u-2', '本人は確認できません')).not.toThrow();
    let refused: unknown = null;
    try {
      requireNotSelf('u-1', 'u-1', '本人は確認できません');
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(DomainError);
    expect((refused as DomainError).code).toBe('forbidden');
    expect((refused as DomainError).message).toBe('本人は確認できません');
    const items = [{ by: 'u-1', n: 1 }, null, { by: 'u-2', n: 2 }, { by: 'u-1', n: 3 }];
    expect(ownedBySelf('u-1', items, (i) => i?.by).map((i) => i!.n)).toEqual([1, 3]);
  });
});

describe('books p0a: the tables', () => {
  it('opens a new file with the same tables and version as before the move', () => {
    const store = new BooksStore(dir);
    try {
      expect(BOOKS_MODULE_SCHEMAS.length).toBeGreaterThan(0);
      const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
      // The tables of before the move are all there; any other is a part's own (its name prefix), added beside them.
      const before = ['accounts', 'budgets', 'claims', 'deposit_links', 'history', 'journals', 'lines', 'meta', 'openings', 'receipts', 'settings', 'yayoi_exports', 'yayoi_imports'];
      expect(tables).toEqual(expect.arrayContaining(before));
      for (const t of tables.filter((n) => !before.includes(n))) expect(t).toMatch(/^(ledger|claim|cash|stmt|doc|purchase|sub|yayoi|filebox)_/);
      const claimColumns = (store.db.prepare('PRAGMA table_info(claims)').all() as { name: string }[]).map((r) => r.name);
      expect(claimColumns).toEqual([
        'id', 'seq', 'client_token', 'fiscal_year', 'claimant_id', 'claimant_name', 'spent_on', 'amount_yen', 'payee', 'purpose', 'department', 'account_id', 'preapproval', 'state', 'note',
        'accrual_journal_id', 'payment_journal_id', 'approved_at', 'approved_by', 'paid_on', 'paid_from', 'version', 'created_at', 'updated_at', 'updated_by',
      ]);
      const indexes = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='claims' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
      expect(indexes).toEqual(['claims_claimant', 'claims_seq']);
      // The file's version stays '1': an earlier image opens it (it refuses any other).
      expect(store.meta('schema')).toBe('1');
      for (const table of BOOKS_BACKUP_TABLES) expect(tables).toContain(table);
    } finally {
      store.close();
    }
  });

  it('opens a file an earlier version wrote, and the claims in it read as before', () => {
    // A file of the earlier version: its own schema with the claims' table (the same SQL), and one claim.
    const first = new BooksStore(dir);
    const claim = claimsStore(first).createClaim({ spentOn: '2026-07-01', amountYen: 1_234, payee: '合成文具店', purpose: '合成の文具', department: '', accountId: null, preapproval: '' }, 2026, { id: 'u-synthetic', name: '合成 太郎' }, 'synthetic-token-000001', T0);
    first.close();
    const again = new BooksStore(dir);
    try {
      const claims = claimsStore(again);
      expect(claims).toBe(claimsStore(again));
      const row = claims.claim(claim.id)!;
      expect(row).toMatchObject({ seq: 1, fiscal_year: 2026, amount_yen: 1_234, state: 'submitted', version: 1, claimant_name: '合成 太郎' });
      expect(claimNumber(row.fiscal_year, row.seq)).toBe('TK-2026-001');
      expect(claims.claimByToken('synthetic-token-000001')?.id).toBe(claim.id);
      expect(again.years()).toContain(2026);
      expect(again.history('claim', claim.id).map((h) => h.action)).toEqual(['claim_submitted']);
    } finally {
      again.close();
    }
  });

  it('leaves a part off until it is switched on, and knows only the parts of the list', () => {
    const store = new BooksStore(dir);
    try {
      expect(featureFlags(store, LIST)).toEqual({ 'trial-part': false });
      expect(featureOn(store, 'trial-part', LIST)).toBe(false);
      store.setSetting('features', { 'trial-part': true, 'not-listed': true });
      expect(featureFlags(store, LIST)).toEqual({ 'trial-part': true });
      expect(featureOn(store, 'trial-part', LIST)).toBe(true);
      expect(featureOn(store, 'not-listed', LIST)).toBe(false);
      store.setSetting('features', ['broken']);
      expect(featureOn(store, 'trial-part', LIST)).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe('books p0a: over HTTP (the demo)', () => {
  const ORIGIN = `http://${TEST_HOST}`;

  async function demoApp() {
    const seed = await seedState();
    const books = openDemoBooks(path.join(dir, 'demo'), seed.users, T0);
    expect(books).not.toBeNull();
    let tick = 0;
    const app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: books });
    const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
      const res = await app.inject({
        method,
        url,
        headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
      });
      let json: unknown = null;
      try {
        json = res.json();
      } catch {
        // not JSON
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: res.statusCode, json: json as any };
    };
    return { app, call };
  }

  it('switches a part on and off: off by default, 会計の確定 only, with the version', async () => {
    const { app, call } = await demoApp();
    try {
      expect((await call('u-viewer-b', 'GET', '/api/books/me')).json.features).toEqual({ 'trial-part': false });
      const listed = await call('u-viewer-b', 'GET', '/api/books/features');
      expect(listed.status).toBe(200);
      expect(listed.json).toEqual({ features: [{ key: 'trial-part', label: '試しの機能', owner: 'P0a', enabled: false }], version: 1 });
      expect((await call('u-noaccess-d', 'GET', '/api/books/features')).status).toBe(403);
      expect((await call('u-viewer-b', 'PUT', '/api/books/features', { expectedVersion: 1, key: 'trial-part', enabled: true })).status).toBe(403);

      const on = await call('u-editor-c', 'PUT', '/api/books/features', { expectedVersion: 1, key: 'trial-part', enabled: true });
      expect(on.status).toBe(200);
      expect(on.json).toEqual({ features: [{ key: 'trial-part', label: '試しの機能', owner: 'P0a', enabled: true }], version: 2 });
      expect((await call('u-noaccess-d', 'GET', '/api/books/me')).json.features).toEqual({ 'trial-part': true });
      // An older screen, a part that is not in the list.
      expect((await call('u-editor-c', 'PUT', '/api/books/features', { expectedVersion: 1, key: 'trial-part', enabled: false })).status).toBe(409);
      expect((await call('u-editor-c', 'PUT', '/api/books/features', { expectedVersion: 2, key: 'no-such-part', enabled: true })).status).toBe(422);
      const off = await call('u-editor-c', 'PUT', '/api/books/features', { expectedVersion: 2, key: 'trial-part', enabled: false });
      expect(off.json.version).toBe(3);
      expect((await call('u-viewer-b', 'GET', '/api/books/me')).json.features).toEqual({ 'trial-part': false });
    } finally {
      await app.close();
    }
  });

  it('keeps the claims where they were: the demo claim, its history, the own-claim refusal and the summary', async () => {
    const { app, call } = await demoApp();
    try {
      const mine = (await call('u-viewer-b', 'GET', '/api/books/claims')).json;
      expect(mine.mine).toHaveLength(1);
      const claim = mine.mine[0];
      expect(claim).toMatchObject({ number: expect.stringMatching(/^TK-\d{4}-001$/), state: 'submitted', mine: true, amountYen: 1_980 });
      const summary = (await call('u-editor-c', 'GET', `/api/books/summary?fiscalYear=${claim.fiscalYear}`)).json;
      expect(summary).toMatchObject({ claimsWaiting: 1, owedYen: 0, sectionCounts: {} });
      const detail = (await call('u-viewer-b', 'GET', `/api/books/claims/${claim.id}`)).json;
      expect(detail.history.map((h: { text: string }) => h.text)).toEqual(['申請しました（1,980円）']);
      // Someone else than the claimant approves it; the books get the journal, the claim is owed.
      const accounts = (await call('u-editor-c', 'GET', '/api/books/settings')).json.accounts as { id: string; name: string }[];
      const spending = accounts.find((a) => a.name === '事務用品費')!.id;
      const approved = await call('u-editor-c', 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: spending });
      expect(approved.status).toBe(200);
      expect(approved.json.claim.state).toBe('approved');
      expect((await call('u-editor-c', 'GET', `/api/books/summary?fiscalYear=${claim.fiscalYear}`)).json).toMatchObject({ claimsWaiting: 0, owedYen: 1_980 });
      const history = (await call('u-editor-c', 'GET', `/api/books/claims/${claim.id}`)).json.history.map((h: { text: string }) => h.text);
      expect(history[0]).toMatch(/^承認して帳簿に入れました（J-\d{6}）$/);
      // The claimant's own claim is not paid back by the claimant (u-viewer-b has no 会計の確定: 403 before the rule).
      expect((await call('u-viewer-b', 'POST', '/api/books/claims/pay', { paidOn: claim.spentOn, moneyAccountId: accounts.find((a) => a.name === '現金')!.id, claims: [{ id: claim.id, expectedVersion: approved.json.claim.version }] })).status).toBe(403);
    } finally {
      await app.close();
    }
  });
});

describe('books p0a: the backup counts', () => {
  it('counts only the tables a file has', () => {
    const store = new BooksStore(dir);
    store.close();
    const db = new DatabaseSync(path.join(dir, 'books.sqlite3'), { readOnly: true });
    try {
      const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
      // The tables of before the move first, in their order; the parts' tables after them.
      expect(BOOKS_BACKUP_TABLES.filter((t) => present.has(t)).slice(0, 6)).toEqual(['accounts', 'journals', 'lines', 'claims', 'receipts', 'history']);
      expect(BOOKS_BACKUP_TABLES.every((t) => present.has(t))).toBe(true);
    } finally {
      db.close();
    }
  });
});
