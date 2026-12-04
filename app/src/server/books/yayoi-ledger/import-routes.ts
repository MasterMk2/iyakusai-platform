import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { YayoiLedgerImportPreview, YayoiLedgerImportView, YayoiOpeningsCheck } from '../../../shared/books-yayoi.js';
import { DomainError } from '../../domain/types.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { bookMode, LedgerRefused } from '../ledger/index.js';
import { checkOpenings, importPreviewOf, ledgerImports, planLedgerImport, readImportChoices, recordLedgerImport } from './import.js';

// The import from 弥生 after the switch (版 '2', P1y-3, 2026-12-04), at /api/books/ledger/yayoi/…: the preview and the
// import of a 弥生 file of 仕訳 (the same route, dryRun 1 then 0 with the preview's planToken, the same file and the
// same choices), the imports kept, and 弥生's opening balances compared with the book (not imported). For 会計の確定
// (as the rest of 弥生): the permission first, then the book's version (409 ledger_inactive until the switch; the old
// books' import goes on at /api/books/yayoi/import as it is), then the body. Called from routes.ts (registerYayoiLedgerRoutes).
// The screen comes with P1y-4. The design: P1y_弥生との往復の形_v1.md §5.

const FILE_BYTES = 5 * 1024 * 1024;
const importQuery = z.strictObject({ dryRun: z.enum(['1', '0']), planToken: z.string().regex(/^[0-9a-f]{64}$/).optional() });

export function registerYayoiLedgerImportRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps, store } = ctx;
  const switched = () =>
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    });

  ctx.addHistoryText((h) => {
    if (h.action !== 'yayoi_ledger_imported') return null;
    const { n } = historyDetail(h);
    const parts = [`取引 ${n('txs')} 件`, `項目 ${n('items')} 件`];
    if (n('matched') > 0) parts.push(`基盤で記録済み ${n('matched')} 件`);
    return `弥生から ${n('journals')} 件の仕訳を取り込みました（${parts.join('・')}）`;
  });

  /** The file, and the field `choices` (JSON) when sent. */
  async function readUpload(request: FastifyRequest): Promise<{ data: Buffer; name: string; choicesText: string }> {
    if (!request.isMultipart()) throw new DomainError('validation', 'multipart/form-data の形式で送ってください。');
    let data: Buffer | null = null;
    let name = '';
    let choicesText = '';
    try {
      for await (const part of request.parts({ limits: { files: 1, fields: 1, parts: 2, fieldSize: 512 * 1024 } })) {
        if (part.type === 'file' && !data) {
          data = await part.toBuffer();
          name = part.filename ?? '';
        } else if (part.type === 'file') await part.toBuffer();
        else if (part.fieldname === 'choices') choicesText = String(part.value);
      }
    } catch {
      throw new DomainError('validation', 'ファイルが大きすぎるか、読み取れませんでした（5 MB まで）。', { field: 'file' });
    }
    if (!data || data.length === 0) throw new DomainError('validation', '弥生から書き出したファイルを選んでください。', { field: 'file' });
    return { data, name, choicesText };
  }

  void app.register(async (scope) => {
    await scope.register(multipart, { limits: { fileSize: FILE_BYTES, files: 1, fields: 1, parts: 2 } });

    /** The preview (dryRun=1) and the import (dryRun=0 with its planToken), of the same file and choices. */
    scope.post('/api/books/ledger/yayoi/import', { bodyLimit: FILE_BYTES + 576 * 1024 }, async (request): Promise<YayoiLedgerImportPreview> => {
      const user = ctx.editor(request);
      switched();
      const q = deps.parse(importQuery, request.query);
      const { data, name, choicesText } = await readUpload(request);
      const choices = ctx.checked(() => readImportChoices(choicesText));
      if (q.dryRun === '1') return importPreviewOf(planLedgerImport(store, data, choices), { dryRun: true, importId: null });
      if (!q.planToken) throw new DomainError('validation', '下見を見てから取り込んでください。');
      const out = ctx.checked(() => recordLedgerImport(store, { data, label: name, choices, planToken: q.planToken! }, user.id, deps.clock()));
      ctx.changed();
      return importPreviewOf(out.plan, { dryRun: false, importId: out.importId });
    });

    /** 弥生's opening balances against the book's money accounts (not imported: 要件 §6 の 21 の仮の扱い). */
    scope.post('/api/books/ledger/yayoi/openings-check', { bodyLimit: FILE_BYTES + 576 * 1024 }, async (request): Promise<YayoiOpeningsCheck> => {
      ctx.editor(request);
      switched();
      const { data } = await readUpload(request);
      return checkOpenings(store, data);
    });
  });

  app.get('/api/books/ledger/yayoi/imports', async (request): Promise<{ imports: YayoiLedgerImportView[] }> => {
    ctx.editor(request);
    switched();
    return { imports: ledgerImports(store).map((x) => ({ id: x.id, at: x.at, actorName: ctx.nameOf(x.actorId), label: x.label, journals: x.journals, txs: x.txs, items: x.items, matched: x.matched, ours: x.ours, later: x.later })) };
  });
}
