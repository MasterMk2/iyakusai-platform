import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 立替精算の返金先 (担当 A) on a server without the key (no books-refund.json): the app starts, the claims work as
// before, and only the refund accounts and the bank's file are unavailable (503), with the reason on the screen.
// The demo's key is taken away here to stand for such a server. Synthetic data only.

vi.mock('../../src/server/books/claims/refund-cipher.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/server/books/claims/refund-cipher.js')>();
  return { ...real, DEMO_REFUND_KEY: null };
});

vi.setConfig({ testTimeout: 60_000 });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-a-nokey-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('books a: without the key', () => {
  it('starts, keeps the claims working, and says the accounts are unavailable', async () => {
    const seed = await seedState();
    const books = openDemoBooks(path.join(dir, 'demo'), seed.users, T0);
    let tick = 0;
    const app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: books });
    const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
      const res = await app.inject({
        method,
        url,
        headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: res.statusCode, json: res.json() as any };
    };
    try {
      expect((await call('u-editor-c', 'PUT', '/api/books/features', { expectedVersion: 1, key: 'claims-refund', enabled: true })).status).toBe(200);
      expect((await call('u-viewer-b', 'GET', '/api/books/refund-account')).json).toEqual({ account: null, available: false, unreadable: false, version: 0 });
      const put = await call('u-viewer-b', 'PUT', '/api/books/refund-account', { expectedVersion: 0, account: { method: 'cash' } });
      expect(put.status).toBe(503);
      expect(put.json.error).toBe('refund_unavailable');
      const overview = (await call('u-editor-c', 'GET', '/api/books/claims')).json;
      expect(overview.refundAvailable).toBe(false);
      const claim = overview.submitted[0];
      expect(overview.refunds['u-viewer-b']).toEqual({ method: null, registered: false, unreadable: false, line: null });
      expect((await call('u-editor-c', 'GET', `/api/books/claims/transfer-file?claims=${claim.id}`)).status).toBe(503);
      // The claims themselves work as before.
      const accounts = (await call('u-editor-c', 'GET', '/api/books/settings')).json.accounts as { id: string; name: string }[];
      const approved = await call('u-editor-c', 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: accounts.find((a) => a.name === '事務用品費')!.id });
      expect(approved.status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
