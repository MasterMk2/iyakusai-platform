import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from '../../src/server/auth.js';
import { loadBooksRefundConfig } from '../../src/server/books/claims/refund-config.js';
import { RefundCipher, RefundUnreadable } from '../../src/server/books/claims/refund-cipher.js';
import { refundAccountsStore } from '../../src/server/books/claims/refund-store.js';
import { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { BooksValidationError } from '../../src/shared/books.js';
import { refundLine, transferFileLine, validateRefundAccount, zenginName } from '../../src/shared/books-claims.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 立替精算の返金先と総合振込 (2026-12-03, 担当 A): the account's checks and half-width name, the encryption at rest (the
// chair's decision), who sees what, the bank's transfer file, and the switch (off by default). Synthetic names, codes
// and amounts only.

vi.setConfig({ testTimeout: 60_000 });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-a-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff));
const OTHER_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 11 + 5) & 0xff));
const FIELDS = { bankCode: '0310', bankName: '合成銀行', branchCode: '101', branchName: '合成支店', accountType: 1 as const, accountNumber: '0123456', holder: 'ｺﾞｳｾｲ ﾀﾛｳ' };

describe('books a: the account (返金先)', () => {
  it('writes a holder’s name as a transfer takes it', () => {
    expect(zenginName('ごうせい　たろう')).toBe('ｺﾞｳｾｲ ﾀﾛｳ');
    expect(zenginName('ゴウセイ・パール')).toBe('ｺﾞｳｾｲ ﾊﾟ-ﾙ');
    expect(zenginName('きょうこ')).toBe('ｷﾖｳｺ');
    expect(zenginName('ｶ)ｱｵｿﾞﾗ')).toBe('ｶ)ｱｵｿﾞﾗ');
    expect(zenginName('ヴィ ｓｍｉｔｈ')).toBe('ｳﾞｲ SMITH');
  });

  it('checks the codes, the number and the name, and lets cash go without an account', () => {
    const base = { method: 'transfer', bankCode: '0310', bankName: '', branchCode: '101', branchName: '', accountType: 1, accountNumber: '1234567', holder: 'ｺﾞｳｾｲ ﾀﾛｳ' };
    expect(validateRefundAccount(base)).toMatchObject({ accountNumber: '1234567' });
    expect(refundLine(validateRefundAccount(base))).toBe('0310 / 101 / 普通 1234567 / ｺﾞｳｾｲ ﾀﾛｳ');
    const field = (input: Record<string, unknown>) => {
      try {
        validateRefundAccount(input);
        return null;
      } catch (err) {
        return err instanceof BooksValidationError ? err.field : 'other';
      }
    };
    expect(field({ ...base, bankCode: '310' })).toBe('bankCode');
    expect(field({ ...base, branchCode: '1' })).toBe('branchCode');
    expect(field({ ...base, accountType: 3 })).toBe('accountType');
    expect(field({ ...base, accountNumber: '12345' })).toBe('accountNumber');
    expect(field({ ...base, holder: '合成太郎' })).toBe('holder');
    expect(field({ ...base, holder: 'ｱ'.repeat(31) })).toBe('holder');
    expect(validateRefundAccount({ method: 'cash' })).toMatchObject({ method: 'cash', bankCode: '' });
    expect(field({ method: 'cash', bankCode: '0310' })).toBe('branchCode');
    expect(transferFileLine(FIELDS, 1_980)).toBe('0310,101,1,0123456,ｺﾞｳｾｲ ﾀﾛｳ,1980,,');
  });
});

describe('books a: the account at rest', () => {
  it('opens with the same key for the same member only', () => {
    const cipher = new RefundCipher(KEY);
    const sealed = cipher.seal('u-member', FIELDS);
    expect(sealed.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(sealed)).not.toContain('0123456');
    expect(cipher.open('u-member', sealed)).toEqual(FIELDS);
    // Another member's row, another key, changed bytes: unreadable, never garbage.
    expect(() => cipher.open('u-other', sealed)).toThrow(RefundUnreadable);
    expect(() => new RefundCipher(OTHER_KEY).open('u-member', sealed)).toThrow(RefundUnreadable);
    const data = Buffer.from(sealed.data, 'base64');
    data[0] = data[0]! ^ 1;
    expect(() => cipher.open('u-member', { ...sealed, data: data.toString('base64') })).toThrow(RefundUnreadable);
    expect(() => cipher.open('u-member', { ...sealed, tag: sealed.tag.slice(0, 8) })).toThrow(RefundUnreadable);
  });

  it('keeps the table out of a book until the part is used, and the file’s version as it was', () => {
    const books = new BooksStore(dir);
    try {
      const tables = () => (books.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
      expect(tables()).not.toContain('claim_refund_accounts');
      const store = refundAccountsStore(books);
      expect(tables()).toContain('claim_refund_accounts');
      expect(books.meta('schema')).toBe('1');
      const cipher = new RefundCipher(KEY);
      store.set('u-member', 0, 'transfer', FIELDS, cipher, 'u-member', T0);
      expect(store.opened('u-member', cipher)).toMatchObject({ method: 'transfer', fields: FIELDS, version: 1 });
      expect(store.opened('u-member', new RefundCipher(OTHER_KEY))).toMatchObject({ method: 'transfer', fields: null, version: 1 });
      // The history keeps the way of taking the money, not the account.
      const history = books.db.prepare("SELECT action, detail_json AS detail FROM history WHERE subject='refund_account'").all() as { action: string; detail: string }[];
      expect(history).toEqual([{ action: 'refund_account_set', detail: JSON.stringify({ method: 'transfer' }) }]);
      expect(() => store.set('u-member', 0, 'cash', FIELDS, cipher, 'u-member', T0)).toThrow();
    } finally {
      books.close();
    }
    const file = readFileSync(path.join(dir, 'books.sqlite3'));
    expect(file.includes(Buffer.from('0123456'))).toBe(false);
    expect(file.includes(Buffer.from('ｺﾞｳｾｲ'))).toBe(false);
  });

  it('reads the key file next to the mail configuration, and refuses a weak or unknown one', () => {
    const mail = path.join(dir, 'mail.json');
    expect(loadBooksRefundConfig(mail)).toBeNull();
    const keyFile = path.join(dir, 'books-refund.key');
    writeFileSync(keyFile, KEY.toString('hex'), { mode: 0o600 });
    writeFileSync(path.join(dir, 'books-refund.json'), JSON.stringify({ version: 1, keyFile }));
    expect(loadBooksRefundConfig(mail)?.key.equals(KEY)).toBe(true);
    writeFileSync(path.join(dir, 'books-refund.json'), JSON.stringify({ version: 2, keyFile }));
    expect(() => loadBooksRefundConfig(mail)).toThrow(ConfigError);
    writeFileSync(path.join(dir, 'books-refund.json'), JSON.stringify({ version: 1, keyFile, extra: true }));
    expect(() => loadBooksRefundConfig(mail)).toThrow(ConfigError);
    writeFileSync(keyFile, 'ab'.repeat(8), { mode: 0o600 });
    writeFileSync(path.join(dir, 'books-refund.json'), JSON.stringify({ version: 1, keyFile }));
    expect(() => loadBooksRefundConfig(mail)).toThrow(ConfigError);
  });
});

describe('books a: over HTTP (the demo)', () => {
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
      return { status: res.statusCode, json: json as any, raw: res.rawPayload, headers: res.headers };
    };
    return { app, call };
  }

  const ACCOUNT = { method: 'transfer', bankCode: '０３１０', bankName: '合成銀行', branchCode: '101', branchName: '合成支店', accountType: 1, accountNumber: '123456', holder: 'ごうせい　たろう' };
  const LINE = '0310 合成銀行 / 101 合成支店 / 普通 0123456 / ｺﾞｳｾｲ ﾀﾛｳ';

  it('is not there while the switch is off', async () => {
    const { app, call } = await demoApp();
    try {
      // Other parts' switches may be listed too (証憑 since 2026-12-04): this one is off.
      expect((await call('u-viewer-b', 'GET', '/api/books/me')).json.features).toMatchObject({ 'claims-refund': false });
      expect((await call('u-viewer-b', 'GET', '/api/books/refund-account')).status).toBe(404);
      expect((await call('u-viewer-b', 'PUT', '/api/books/refund-account', { expectedVersion: 0, account: ACCOUNT })).status).toBe(404);
      const overview = (await call('u-editor-c', 'GET', '/api/books/claims')).json;
      expect(overview).not.toHaveProperty('refunds');
      expect(overview).not.toHaveProperty('refundAvailable');
      const claim = overview.submitted[0];
      expect((await call('u-editor-c', 'GET', `/api/books/claims/${claim.id}`)).json).not.toHaveProperty('refunds');
      expect((await call('u-editor-c', 'GET', `/api/books/claims/transfer-file?claims=${claim.id}`)).status).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('keeps a member’s account for that member and 会計の確定 only, and writes the bank’s file from claims waiting', async () => {
    const { app, call } = await demoApp();
    try {
      expect((await call('u-editor-c', 'PUT', '/api/books/features', { expectedVersion: 1, key: 'claims-refund', enabled: true })).status).toBe(200);
      expect((await call('u-viewer-b', 'GET', '/api/books/refund-account')).json).toEqual({ account: null, available: true, unreadable: false, version: 0 });

      const bad = await call('u-viewer-b', 'PUT', '/api/books/refund-account', { expectedVersion: 0, account: { ...ACCOUNT, bankCode: '31' } });
      expect(bad.status).toBe(422);
      expect(bad.json.details).toMatchObject({ field: 'bankCode' });
      // Full-width digits, hiragana and a full-width space become what a transfer takes; a 6-digit number gets its 0.
      const saved = await call('u-viewer-b', 'PUT', '/api/books/refund-account', { expectedVersion: 0, account: ACCOUNT });
      expect(saved.status).toBe(200);
      expect(saved.json.account).toMatchObject({ method: 'transfer', bankCode: '0310', accountNumber: '0123456', holder: 'ｺﾞｳｾｲ ﾀﾛｳ', version: 1 });
      expect((await call('u-viewer-b', 'PUT', '/api/books/refund-account', { expectedVersion: 0, account: ACCOUNT })).status).toBe(409);

      // The demo claim of 閲覧担当B: the line goes to the member and to 会計の確定.
      const overview = (await call('u-editor-c', 'GET', '/api/books/claims')).json;
      expect(overview.refundAvailable).toBe(true);
      const claim = overview.submitted[0];
      expect(claim.claimantId).toBe('u-viewer-b');
      expect(overview.refunds['u-viewer-b']).toEqual({ method: 'transfer', registered: true, unreadable: false, line: LINE });
      expect((await call('u-viewer-b', 'GET', `/api/books/claims/${claim.id}`)).json.refunds['u-viewer-b'].line).toBe(LINE);
      // Not ready to pay back yet: the file names the claim and says why.
      const early = await call('u-editor-c', 'GET', `/api/books/claims/transfer-file?claims=${claim.id}`);
      expect(early.status).toBe(422);
      expect(early.json.message).toContain('返金待ちではない');

      const accounts = (await call('u-editor-c', 'GET', '/api/books/settings')).json.accounts as { id: string; name: string }[];
      const spending = accounts.find((a) => a.name === '事務用品費')!.id;
      const approved = await call('u-editor-c', 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: spending });
      expect(approved.status).toBe(200);

      // A claim of 会計の確定's own, seen by 会計を見る: whether there is an account, never its line.
      const own = await call('u-editor-c', 'POST', '/api/books/claims', { clientToken: 'a-refund-test-000001', claim: { spentOn: claim.spentOn, amountYen: 500, payee: '合成商店', purpose: '合成の買い物', department: '', accountId: spending, preapproval: '' } });
      expect(own.status).toBe(201);
      expect((await call('u-editor-c', 'PUT', '/api/books/refund-account', { expectedVersion: 0, account: { ...ACCOUNT, holder: 'ごうせい　はなこ' } })).status).toBe(200);
      const seen = (await call('u-viewer-b', 'GET', '/api/books/claims')).json;
      expect(seen.refunds['u-editor-c']).toEqual({ method: 'transfer', registered: true, unreadable: false, line: null });
      expect(JSON.stringify(seen.refunds['u-editor-c'])).not.toContain('0123456');

      // The bank's file: Shift_JIS, no header, one line a member; 会計の確定 only; one's own claim refused.
      const file = await call('u-editor-c', 'GET', `/api/books/claims/transfer-file?claims=${claim.id}`);
      expect(file.status).toBe(200);
      expect(String(file.headers['content-type'])).toContain('shift_jis');
      expect(String(file.headers['cache-control'])).toBe('no-store');
      expect(new TextDecoder('shift_jis').decode(file.raw)).toBe('0310,101,1,0123456,ｺﾞｳｾｲ ﾀﾛｳ,1980,,\r\n');
      expect((await call('u-viewer-b', 'GET', `/api/books/claims/transfer-file?claims=${claim.id}`)).status).toBe(403);
      const mine = await call('u-editor-c', 'GET', `/api/books/claims/transfer-file?claims=${claim.id},${own.json.claim.id}`);
      expect(mine.status).toBe(422);
      expect(mine.json.message).toContain('ご自身の申請');
      // Making the file changes nothing: the claim still waits to be paid back.
      expect((await call('u-editor-c', 'GET', `/api/books/claims/${claim.id}`)).json.claim.state).toBe('approved');

      // Taking the money in cash keeps the claim out of the file, with the reason.
      expect((await call('u-viewer-b', 'PUT', '/api/books/refund-account', { expectedVersion: 1, account: { method: 'cash' } })).status).toBe(200);
      const cash = await call('u-editor-c', 'GET', `/api/books/claims/transfer-file?claims=${claim.id}`);
      expect(cash.status).toBe(422);
      expect(cash.json.message).toContain('現金で受け取る');
      expect((await call('u-editor-c', 'GET', '/api/books/claims')).json.refunds['u-viewer-b']).toEqual({ method: 'cash', registered: false, unreadable: false, line: null });
    } finally {
      await app.close();
    }
    // Nothing of the accounts in clear in the book's file.
    const found: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = path.join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.startsWith('books.sqlite3')) found.push(p);
      }
    };
    walk(dir);
    expect(found.length).toBeGreaterThan(0);
    for (const f of found) expect(readFileSync(f).includes(Buffer.from('0123456'))).toBe(false);
  });
});
