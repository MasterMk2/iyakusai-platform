import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileboxCandidates, FileboxItemView, FileboxList } from '../../src/shared/books-filebox.js';
import { demoInvoicePdf, demoReceiptPng } from '../../src/server/books/filebox/demo.js';
import { fileboxStore } from '../../src/server/books/filebox/store.js';
import { setBookVersion } from '../../src/server/books/ledger/mode.js';
import { LedgerStore } from '../../src/server/books/ledger/store.js';
import { createTx } from '../../src/server/books/ledger/write.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import type { PaymentsStore } from '../../src/server/payments/store.js';
import { ADMIN, EDITOR_C, NOACCESS_D, seedState, T0, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// 証憑 (2026-12-04, freee会計 の「ファイルボックス」に寄せる): files put in first and attached to the books later. The
// demo's five made-up files (filebox/demo.ts) and synthetic uploads only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read loosely here
type Res = { status: number; json: any };

let dir: string;
let app: FastifyInstance;
let books: BooksStore;
let payments: PaymentsStore;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-filebox-'));
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0)!;
  books = demo.ledger;
  payments = demo.payments;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (persona: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Res> => {
  const res = await app.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
};

const upload = async (persona: string, filename: string, data: Buffer, thumb?: Buffer): Promise<Res> => {
  const boundary = `----synthetic${randomBytes(8).toString('hex')}`;
  const part = (name: string, fname: string, body: Buffer) => [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${fname}"\r\nContent-Type: application/octet-stream\r\n\r\n`), body, Buffer.from('\r\n')];
  const payload = Buffer.concat([...part('file', filename, data), ...(thumb ? part('thumb', 'thumb.jpg', thumb) : []), Buffer.from(`--${boundary}--\r\n`)]);
  const res = await app.inject({ method: 'POST', url: '/api/books/filebox', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', cookie: `${SESSION_COOKIE}=${persona}`, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  return { status: res.statusCode, json: res.json() };
};

/** 証憑を入れる (accounting.filebox), a permission of its own. */
const grantFilebox = (persona: string, on = true) => payments.setAccess(payments.accessRevision(), { kind: 'user', id: persona }, 'accounting.filebox', on, ADMIN, T0);
/** The part on, and 証憑を入れる for 閲覧担当B (会計を見る) and 編集担当C (会計の確定). */
const on = () => {
  books.setSetting('features', { filebox: true });
  grantFilebox(VIEWER_B);
  grantFilebox(EDITOR_C);
};
const list = async (state = 'open', persona = VIEWER_B) => (await call(persona, 'GET', `/api/books/filebox?state=${state}`)).json as FileboxList;
const byMemo = async (memo: string) => (await list('all')).items.find((i) => i.memo === memo)!;
const journalOf = (memo: string) => books.journalsOfYear(2026, false).find((j) => j.memo === memo)!;

describe('証憑: the switch and who sees it', () => {
  it('is not there while switched off (404), and lists the demo’s files once on', async () => {
    expect((await call(VIEWER_B, 'GET', '/api/books/filebox')).status).toBe(404);
    on();
    const l = await list('open');
    expect(l.counts).toEqual({ open: 3, attached: 1, ignored: 1, all: 5 });
    expect(l.items.map((i) => i.no)).toEqual([5, 4, 3]); // newest first
    expect(l.bookMode).toBe('1');
    expect(l.canAttach).toBe(false);
    expect((await list('open', EDITOR_C)).canAttach).toBe(true);
    expect((await call(NOACCESS_D, 'GET', '/api/books/filebox')).status).toBe(403);
    // The count on the section's switch.
    const summary = (await call(VIEWER_B, 'GET', '/api/books/summary?fiscalYear=2026')).json;
    expect(summary.sectionCounts.filebox).toBe(3);
  });

  it('shows what is attached, with its journal', async () => {
    on();
    const invoice = (await list('attached')).items[0]!;
    expect(invoice).toMatchObject({ kind: 'invoice', amountYen: 55_000, state: 'attached', file: { type: 'application/pdf' }, attached: { kind: 'journal', amountYen: 55_000, memo: 'ポスター印刷' } });
    expect(invoice.attached!.number).toMatch(/^J-\d{6}$/);
  });
});

describe('証憑: the permission 証憑を入れる', () => {
  it('needs 証憑を入れる to put a file in, apart from 会計を見る and 会計の確定', async () => {
    books.setSetting('features', { filebox: true });
    expect((await upload(VIEWER_B, 'a.png', demoReceiptPng(1))).status).toBe(403);
    expect((await upload(EDITOR_C, 'a.png', demoReceiptPng(1))).status).toBe(403);
    const l = await list('open');
    expect(l).toMatchObject({ canUpload: false, onlyOwn: false });
    expect((await call(VIEWER_B, 'GET', '/api/books/me')).json.canFilebox).toBe(false);
    grantFilebox(VIEWER_B);
    expect((await call(VIEWER_B, 'GET', '/api/books/me')).json.canFilebox).toBe(true);
    expect((await upload(VIEWER_B, 'a.png', demoReceiptPng(1))).status).toBe(201);
    expect((await list('open')).canUpload).toBe(true);
  });

  it('shows a member with 証憑を入れる alone only the files they put in', async () => {
    on();
    grantFilebox(NOACCESS_D);
    const mine = (await upload(NOACCESS_D, 'mine.png', demoReceiptPng(2), demoReceiptPng(3))).json.item as FileboxItemView;
    const l = (await call(NOACCESS_D, 'GET', '/api/books/filebox?state=all')).json as FileboxList;
    expect(l).toMatchObject({ onlyOwn: true, canUpload: true, canAttach: false, counts: { all: 1, open: 1 } });
    expect(l.items.map((i) => i.id)).toEqual([mine.id]);
    expect(mine).toMatchObject({ canEdit: true, canIgnore: true, canOpenFile: true });
    // Another member's file is not there for them.
    const theirs = await byMemo('養生テープ');
    expect((await call(NOACCESS_D, 'GET', `/api/books/filebox/${theirs.id}`)).status).toBe(404);
    expect((await call(NOACCESS_D, 'GET', `/api/books/receipts/${theirs.file.id}`)).status).toBe(404);
    expect((await call(NOACCESS_D, 'PUT', `/api/books/filebox/${theirs.id}`, { expectedVersion: theirs.version, fields: {} })).status).toBe(404);
    // Their own: the file, the small picture, what it is.
    expect((await call(NOACCESS_D, 'GET', `/api/books/receipts/${mine.file.id}`)).status).toBe(200);
    expect((await call(NOACCESS_D, 'GET', mine.thumbUrl!)).status).toBe(200);
    const fields = { kind: 'receipt', docDate: '2026-09-01', amountYen: 3_300, partner: '合成商店', memo: '自分で入れた' };
    const saved = await call(NOACCESS_D, 'PUT', `/api/books/filebox/${mine.id}`, { expectedVersion: mine.version, fields });
    expect(saved.status).toBe(200);
    expect((await call(NOACCESS_D, 'GET', `/api/books/filebox/${mine.id}/candidates`)).status).toBe(403);
    // Once 会計の確定 attaches it, the file is the books' (会計を見る): the small picture stays.
    const j = journalOf('養生テープ');
    await call(EDITOR_C, 'POST', `/api/books/filebox/${mine.id}/attach`, { expectedVersion: saved.json.item.version, target: { kind: 'journal', id: j.id } });
    const after = (await call(NOACCESS_D, 'GET', `/api/books/filebox/${mine.id}`)).json.item as FileboxItemView;
    expect(after).toMatchObject({ state: 'attached', canOpenFile: false, canEdit: false });
    expect((await call(NOACCESS_D, 'GET', `/api/books/receipts/${mine.file.id}`)).status).toBe(404);
    expect((await call(NOACCESS_D, 'GET', mine.thumbUrl!)).status).toBe(200);
    // Taking 証憑を入れる away: nothing to see without 会計を見る.
    grantFilebox(NOACCESS_D, false);
    expect((await call(NOACCESS_D, 'GET', '/api/books/filebox')).status).toBe(403);
  });
});

describe('証憑: putting files in and describing them', () => {
  it('takes a photo or a PDF from 証憑を入れる, and nothing else', async () => {
    on();
    const put = await upload(VIEWER_B, 'レシート.png', demoReceiptPng(9));
    expect(put.status).toBe(201);
    const item = put.json.item as FileboxItemView;
    expect(item).toMatchObject({ no: 6, state: 'open', kind: null, amountYen: null, file: { type: 'image/png', name: 'レシート.png' }, canEdit: true, canIgnore: true, canAttach: false });
    expect((await upload(EDITOR_C, '請求書.pdf', demoInvoicePdf(['X']))).status).toBe(201);
    expect((await upload(VIEWER_B, 'memo.txt', Buffer.from('hello'))).status).toBe(422);
    expect((await upload(NOACCESS_D, 'レシート.png', demoReceiptPng(1))).status).toBe(403);
    expect((await call(VIEWER_B, 'GET', `/api/books/receipts/${item.file.id}`)).status).toBe(200);
    expect((await call(NOACCESS_D, 'GET', `/api/books/receipts/${item.file.id}`)).status).toBe(404);
    expect((await list('open')).counts.open).toBe(5);
  });

  it('keeps the small picture a screen sends with a photo, for the list', async () => {
    on();
    const withThumb = (await upload(VIEWER_B, 'big.png', demoReceiptPng(11), demoReceiptPng(12))).json.item as FileboxItemView;
    expect(withThumb.thumbUrl).toBe(`/api/books/filebox/${withThumb.id}/thumb`);
    const res = await app.inject({ method: 'GET', url: withThumb.thumbUrl!, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${VIEWER_B}` } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.rawPayload.equals(demoReceiptPng(12))).toBe(true);
    expect((await call(NOACCESS_D, 'GET', withThumb.thumbUrl!)).status).toBe(403);
    const without = (await upload(VIEWER_B, 'plain.png', demoReceiptPng(13))).json.item as FileboxItemView;
    expect(without.thumbUrl).toBeNull();
    expect((await call(VIEWER_B, 'GET', `/api/books/filebox/${without.id}/thumb`)).status).toBe(404);
    // A thumb that is not a picture, or too big, is refused with the file.
    expect((await upload(VIEWER_B, 'c.png', demoReceiptPng(14), demoInvoicePdf(['X']))).status).toBe(422);
    expect((await upload(VIEWER_B, 'd.png', demoReceiptPng(15), Buffer.concat([demoReceiptPng(16), Buffer.alloc(300 * 1024)]))).status).toBe(422);
  });

  it('fills in a PDF’s small picture once, for those who may open it and write in the box, without a new version (2026-12-05)', async () => {
    books.setSetting('features', { filebox: true });
    grantFilebox(EDITOR_C);
    const fill = async (persona: string, id: string, thumb: Buffer): Promise<Res> => {
      const boundary = `----synthetic${randomBytes(8).toString('hex')}`;
      const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="thumb"; filename="thumb.jpg"\r\nContent-Type: application/octet-stream\r\n\r\n`), thumb, Buffer.from(`\r\n--${boundary}--\r\n`)]);
      const res = await app.inject({ method: 'PUT', url: `/api/books/filebox/${id}/thumb`, headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', cookie: `${SESSION_COOKIE}=${persona}`, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
      return { status: res.statusCode, json: res.json() };
    };
    const thumbOf = async (url: string) => (await app.inject({ method: 'GET', url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${EDITOR_C}` } })).rawPayload;
    const pdf = (await upload(EDITOR_C, '請求書.pdf', demoInvoicePdf(['X']))).json.item as FileboxItemView;
    expect(pdf).toMatchObject({ thumbUrl: null, canFillThumb: true });
    const before = (await call(EDITOR_C, 'GET', `/api/books/filebox/${pdf.id}`)).json;
    const row = fileboxStore(books).item(pdf.id)!;
    // 会計を見る alone sees it but does not fill it (a viewer's phone does not fetch every PDF); no access at all: 403.
    expect(((await call(VIEWER_B, 'GET', `/api/books/filebox/${pdf.id}`)).json.item as FileboxItemView).canFillThumb).toBe(false);
    expect((await fill(VIEWER_B, pdf.id, demoReceiptPng(1))).status).toBe(403);
    expect((await fill(NOACCESS_D, pdf.id, demoReceiptPng(1))).status).toBe(403);
    // Not a picture (a PDF), or too big: refused.
    expect((await fill(EDITOR_C, pdf.id, demoInvoicePdf(['Y']))).status).toBe(422);
    expect((await fill(EDITOR_C, pdf.id, Buffer.concat([demoReceiptPng(2), Buffer.alloc(300 * 1024)]))).status).toBe(422);
    // Filled: kept for everyone; the version, 更新 and the history as they were.
    const filled = await fill(EDITOR_C, pdf.id, demoReceiptPng(3));
    expect(filled.status).toBe(200);
    expect(filled.json).toMatchObject({ filled: true, item: { thumbUrl: `/api/books/filebox/${pdf.id}/thumb`, version: pdf.version, canFillThumb: false } });
    expect((await thumbOf(filled.json.item.thumbUrl)).equals(demoReceiptPng(3))).toBe(true);
    expect(fileboxStore(books).item(pdf.id)).toMatchObject({ version: row.version, updated_at: row.updated_at, updated_by: row.updated_by });
    expect((await call(EDITOR_C, 'GET', `/api/books/filebox/${pdf.id}`)).json.history).toEqual(before.history);
    // Never replaced: another screen that comes later changes nothing.
    expect((await fill(EDITOR_C, pdf.id, demoReceiptPng(4))).json).toMatchObject({ filled: false });
    expect((await thumbOf(filled.json.item.thumbUrl)).equals(demoReceiptPng(3))).toBe(true);
    // A photo's picture is made when it is put in, not afterwards.
    const photo = (await upload(EDITOR_C, 'plain.png', demoReceiptPng(5))).json.item as FileboxItemView;
    expect(photo.canFillThumb).toBe(false);
    expect((await fill(EDITOR_C, photo.id, demoReceiptPng(6))).status).toBe(422);
  });

  it('lets whoever put a file in describe it; another file needs 会計の確定; an old screen gets 409', async () => {
    on();
    const mine = (await upload(VIEWER_B, 'a.png', demoReceiptPng(5))).json.item as FileboxItemView;
    const fields = { kind: 'receipt', docDate: '2026-09-30', amountYen: 4_400, partner: '合成商店', memo: '合成の文具' };
    const saved = await call(VIEWER_B, 'PUT', `/api/books/filebox/${mine.id}`, { expectedVersion: mine.version, fields });
    expect(saved.status).toBe(200);
    expect(saved.json.item).toMatchObject({ ...fields, version: mine.version + 1 });
    expect((await call(VIEWER_B, 'PUT', `/api/books/filebox/${mine.id}`, { expectedVersion: mine.version, fields })).status).toBe(409);
    expect((await call(VIEWER_B, 'PUT', `/api/books/filebox/${mine.id}`, { expectedVersion: mine.version + 1, fields: { ...fields, amountYen: -1 } })).json).toMatchObject({ details: { field: 'amountYen' } });
    const theirs = await byMemo('マーカー 12 本');
    expect(theirs.canEdit).toBe(false);
    expect((await call(VIEWER_B, 'PUT', `/api/books/filebox/${theirs.id}`, { expectedVersion: theirs.version, fields })).status).toBe(403);
    expect((await call(EDITOR_C, 'PUT', `/api/books/filebox/${theirs.id}`, { expectedVersion: theirs.version, fields: { ...fields, memo: '直した' } })).status).toBe(200);
  });

  it('sets a file aside and back (対象外 ↔ 未処理), with its history', async () => {
    on();
    const mine = (await upload(VIEWER_B, 'b.png', demoReceiptPng(6))).json.item as FileboxItemView;
    const ignored = await call(VIEWER_B, 'POST', `/api/books/filebox/${mine.id}/ignore`, { expectedVersion: mine.version });
    expect(ignored.json.item).toMatchObject({ state: 'ignored', canAttach: false });
    const back = await call(VIEWER_B, 'POST', `/api/books/filebox/${mine.id}/restore`, { expectedVersion: ignored.json.item.version });
    expect(back.json.item.state).toBe('open');
    const detail = (await call(VIEWER_B, 'GET', `/api/books/filebox/${mine.id}`)).json;
    expect(detail.history.map((h: { text: string }) => h.text)).toEqual(expect.arrayContaining(['対象外にしました', '未処理に戻しました']));
  });
});

describe('証憑: attaching to the books (版 1: journals)', () => {
  it('offers the journals of the same amount first, to 会計の確定 only', async () => {
    on();
    const tape = await byMemo('養生テープ');
    expect((await call(VIEWER_B, 'GET', `/api/books/filebox/${tape.id}/candidates`)).status).toBe(403);
    const c = (await call(EDITOR_C, 'GET', `/api/books/filebox/${tape.id}/candidates`)).json as FileboxCandidates;
    expect(c.basis).toBe('amount');
    expect(c.candidates.map((x) => x.memo)).toEqual(['養生テープ']);
    const searched = (await call(EDITOR_C, 'GET', `/api/books/filebox/${tape.id}/candidates?q=${encodeURIComponent('ポスター')}`)).json as FileboxCandidates;
    expect(searched).toMatchObject({ basis: 'query', candidates: [{ memo: 'ポスター印刷' }] });
    const none = await byMemo('マーカー 12 本'); // 1,980 円: no journal of that amount
    expect(((await call(EDITOR_C, 'GET', `/api/books/filebox/${none.id}/candidates`)).json as FileboxCandidates).basis).toBe('recent');
  });

  it('moves the file onto the journal; the same request again changes nothing; another target is refused', async () => {
    on();
    const tape = await byMemo('養生テープ');
    const j = journalOf('養生テープ');
    const target = { kind: 'journal', id: j.id };
    expect((await call(VIEWER_B, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: tape.version, target })).status).toBe(403);
    const done = await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: tape.version, target });
    expect(done.json.item).toMatchObject({ state: 'attached', attached: { kind: 'journal', id: j.id, memo: '養生テープ' } });
    expect(books.receipts('journal', j.id).map((r) => r.id)).toEqual([tape.file.id]);
    expect(books.receipts('box', tape.id)).toEqual([]);
    const again = await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: tape.version, target });
    expect(again.status).toBe(200);
    expect(again.json.item.version).toBe(done.json.item.version);
    const other = journalOf('ポスター印刷');
    expect((await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: done.json.item.version, target: { kind: 'journal', id: other.id } })).status).toBe(409);
    // The journal's own screen shows it and its history says so.
    const journal = (await call(VIEWER_B, 'GET', `/api/books/journals/${j.id}`)).json;
    expect(journal.journal.receipts.map((r: { id: string }) => r.id)).toEqual([tape.file.id]);
    expect((await list('open')).counts).toMatchObject({ open: 2, attached: 2 });
    // Set aside only while in the box.
    expect((await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/ignore`, { expectedVersion: done.json.item.version })).status).toBe(409);
  });

  it('brings a file taken off its journal back to the box (未処理), on either screen', async () => {
    on();
    const tape = await byMemo('養生テープ');
    const j = journalOf('養生テープ');
    const attached = (await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: tape.version, target: { kind: 'journal', id: j.id } })).json.item as FileboxItemView;
    // The journal's 外す: back to the box rather than removed.
    expect((await call(VIEWER_B, 'POST', `/api/books/receipts/${tape.file.id}/remove`)).status).toBe(403);
    const off = await call(EDITOR_C, 'POST', `/api/books/receipts/${tape.file.id}/remove`);
    expect(off.json).toEqual({ removed: true, returnedToFilebox: true });
    expect(books.receipts('journal', j.id)).toEqual([]);
    const back = (await call(VIEWER_B, 'GET', `/api/books/filebox/${tape.id}`)).json;
    expect(back.item).toMatchObject({ state: 'open', attached: null, removedFromBooks: false });
    expect(back.history[0].text).toMatch(/から外して、未処理に戻しました$/);
    // The box's own 外す.
    const again = (await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: back.item.version, target: { kind: 'journal', id: j.id } })).json.item as FileboxItemView;
    expect(again.version).toBeGreaterThan(attached.version);
    const detached = await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/detach`, { expectedVersion: again.version });
    expect(detached.json.item.state).toBe('open');
    // A file in the box is not taken off through the receipts' route.
    expect((await call(EDITOR_C, 'POST', `/api/books/receipts/${tape.file.id}/remove`)).status).toBe(422);
    // A receipt put on the journal directly is still marked removed as before.
    const direct = books.addReceipt('journal', j.id, { name: '直接.png', type: 'image/png', data: demoReceiptPng(7) }, 5, EDITOR_C, T0);
    expect((await call(EDITOR_C, 'POST', `/api/books/receipts/${direct.id}/remove`)).json).toEqual({ removed: true });
    expect(books.receipt(direct.id)!.removed_at).not.toBeNull();
  });

  it('refuses a journal already holding five receipts', async () => {
    on();
    const tape = await byMemo('養生テープ');
    const j = journalOf('養生テープ');
    for (let i = 0; i < 5; i += 1) books.addReceipt('journal', j.id, { name: `${i}.png`, type: 'image/png', data: demoReceiptPng(i) }, 5, EDITOR_C, T0);
    expect((await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: tape.version, target: { kind: 'journal', id: j.id } })).status).toBe(422);
    const c = (await call(EDITOR_C, 'GET', `/api/books/filebox/${tape.id}/candidates`)).json as FileboxCandidates;
    expect(c.candidates[0]).toMatchObject({ receipts: 5, full: true });
  });

  it('shows a receipt an earlier version marked removed on the books as 対象外, and puts it back', async () => {
    on();
    const tape = await byMemo('養生テープ');
    const j = journalOf('養生テープ');
    await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: tape.version, target: { kind: 'journal', id: j.id } });
    books.removeReceipt(tape.file.id, EDITOR_C, T0); // what the previous image's 外す does
    const seen = (await call(VIEWER_B, 'GET', `/api/books/filebox/${tape.id}`)).json.item as FileboxItemView;
    expect(seen).toMatchObject({ state: 'ignored', removedFromBooks: true });
    const back = await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/restore`, { expectedVersion: seen.version });
    expect(back.json.item).toMatchObject({ state: 'open', removedFromBooks: false });
    expect(books.receipt(tape.file.id)).toMatchObject({ owner_kind: 'box', owner_id: tape.id, removed_at: null });
  });
});

describe('証憑: attaching to the single-entry book (版 2: transactions)', () => {
  it('offers and attaches transactions, and refuses a journal', async () => {
    on();
    const tape = await byMemo('養生テープ');
    const j = journalOf('養生テープ');
    setBookVersion(books, '2', '試験', { actor: EDITOR_C, now: T0 });
    const id = (name: string) => books.accountNamed(name)!.id;
    const tx = createTx(
      LedgerStore.of(books),
      { kind: 'expense', date: '2026-08-03', accrualDate: '2026-08-03', amountYen: 3_300, accountId: id('現金'), toAccountId: null, categoryId: id('消耗品費'), toCategoryId: null, counterparty: '合成ホームセンター', memo: '養生テープ', department: '', source: 'manual', sourceRef: null },
      { by: 'manual', actor: EDITOR_C, now: T0 },
    );
    expect((await list('open')).bookMode).toBe('2');
    const c = (await call(EDITOR_C, 'GET', `/api/books/filebox/${tape.id}/candidates`)).json as FileboxCandidates;
    expect(c).toMatchObject({ basis: 'amount', candidates: [{ kind: 'tx', id: tx.id, accountTitle: expect.stringContaining('消耗品費') }] });
    expect((await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: tape.version, target: { kind: 'journal', id: j.id } })).status).toBe(409);
    const done = await call(EDITOR_C, 'POST', `/api/books/filebox/${tape.id}/attach`, { expectedVersion: tape.version, target: { kind: 'tx', id: tx.id } });
    expect(done.json.item).toMatchObject({ state: 'attached', attached: { kind: 'tx', number: tx.number } });
    expect(books.receipts('tx', tx.id).map((r) => r.id)).toEqual([tape.file.id]);
    // Taken off on the transaction: back to the box.
    expect((await call(EDITOR_C, 'POST', `/api/books/receipts/${tape.file.id}/remove`)).json).toEqual({ removed: true, returnedToFilebox: true });
    expect(fileboxStore(books).item(tape.id)!.state).toBe('open');
  });
});

describe('証憑: a file an earlier build wrote', () => {
  it('adds the columns of the small picture when they are missing', async () => {
    // The table as production has it before the intake (thumb, no origin_ref), and as the first build had it.
    books.db.exec('DROP INDEX IF EXISTS filebox_items_origin');
    books.db.exec('ALTER TABLE filebox_items DROP COLUMN origin_ref');
    books.db.exec('ALTER TABLE filebox_items DROP COLUMN thumb_type');
    books.db.exec('ALTER TABLE filebox_items DROP COLUMN thumb');
    const files = fileboxStore(books);
    const cols = (books.db.prepare('PRAGMA table_info(filebox_items)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['thumb', 'thumb_type', 'origin_ref']));
    expect(books.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='filebox_items_origin'").get()).toBeTruthy();
    expect(files.counts().all).toBe(5);
  });
});
