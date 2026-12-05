import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TxDetailResponse, TxListResponse } from '../../src/shared/books-ledger-tx.js';
import { LEDGER_REFUSALS } from '../../src/server/books/ledger/index.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { EDITOR_C, seedState, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// A transaction's receipts (版 '2', 2026-12-05): sent to /api/books/ledger/tx/:txId/receipts by 会計の確定 (the entry
// form after saving, or the opened transaction), shown in its detail and counted on its row, taken off by the
// receipts' route; 409 ledger_inactive before the switch, after the permission. The demo's synthetic book only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const NOW = '2026-12-01T00:00:00.000Z';
const YEAR = 2026;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-tx-receipts-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

async function demoApp(version: '1' | '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, NOW, { bookVersion: version })!;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(NOW) + ++tick * 1000).toISOString(), demoBooks: demo });
  const headers = (persona: string, write: boolean) => ({ host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(write ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}) });
  const call = async (persona: string, method: 'GET' | 'POST', url: string, body?: unknown) => {
    const res = await app!.inject({ method, url, headers: { ...headers(persona, method !== 'GET'), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: (res.body ? res.json() : null) as any };
  };
  const upload = async (persona: string, txId: string, filename = 'IMG_1.png') => {
    const boundary = `----synthetic${randomBytes(8).toString('hex')}`;
    const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), PNG, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const res = await app!.inject({ method: 'POST', url: `/api/books/ledger/tx/${txId}/receipts`, headers: { ...headers(persona, true), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: res.json() as any };
  };
  return { call, upload };
}

describe('a transaction’s receipts', () => {
  it('before the switch: who may not write hears that first, then 409 ledger_inactive', async () => {
    const d = await demoApp('1');
    const fake = 'tx_0000000000000000';
    expect((await d.upload(VIEWER_B, fake)).status).toBe(403);
    const res = await d.upload(EDITOR_C, fake);
    expect(res.status).toBe(409);
    expect(res.json.message).toBe(LEDGER_REFUSALS.ledger_inactive.message);
  });

  it('after the switch: sent by 会計の確定, in the detail and on the row, taken off again; the transaction’s version stays', async () => {
    const d = await demoApp('2');
    const list = (await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx?fiscalYear=${YEAR}`)).json as TxListResponse;
    const tx = list.txs.find((t) => !t.voided)!;
    const before = (await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx/${tx.id}`)).json as TxDetailResponse;
    expect(before.receipts).toEqual([]);
    expect(tx.receiptCount).toBe(0);

    expect((await d.upload(VIEWER_B, tx.id)).status).toBe(403);
    expect((await d.upload(EDITOR_C, 'tx_0000000000000000')).status).toBe(404);
    const sent = await d.upload(EDITOR_C, tx.id, 'IMG_synthetic.png');
    expect(sent.status).toBe(201);

    const after = (await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx/${tx.id}`)).json as TxDetailResponse;
    expect(after.receipts.map((r) => r.name)).toEqual(['IMG_synthetic.png']);
    expect(after.tx.version).toBe(before.tx.version);
    const row = ((await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx?fiscalYear=${YEAR}`)).json as TxListResponse).txs.find((t) => t.id === tx.id)!;
    expect(row.receiptCount).toBe(1);
    const file = await app!.inject({ method: 'GET', url: `/api/books/receipts/${after.receipts[0]!.id}`, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${VIEWER_B}` } });
    expect(file.statusCode).toBe(200);

    expect((await d.call(EDITOR_C, 'POST', `/api/books/receipts/${after.receipts[0]!.id}/remove`, {})).status).toBe(200);
    expect(((await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx/${tx.id}`)).json as TxDetailResponse).receipts).toEqual([]);
  });
});
