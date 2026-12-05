import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { BooksRouteContext } from '../context.js';
import { historyDetail } from '../context.js';
import type { HistoryRow } from '../store.js';
import { conversionPreview, saveConversionDecisions, type ConversionPreview, type StoredDecisions } from './switch.js';

// The switch's preview (単式への切り替えの下見, P1): what the conversion would write, what a person has to decide, and
// what stops the switch. 会計の確定 only, and only while the part is switched on (ledger-switch; off by default).
// The switch itself is not here: it runs on the server with the chair's approval (switch-cli.ts).

export const LEDGER_SWITCH_FEATURE = 'ledger-switch';

export function conversionHistoryText(h: HistoryRow): string | null {
  if (h.subject !== 'conversion') return null;
  const { n } = historyDetail(h);
  switch (h.action) {
    case 'conversion_decided':
      return `単式への切り替えの下見で、合わない仕訳の扱いを保存しました（${n('count')} 件）`;
    case 'conversion_switched':
      return `帳簿を単式に切り替えました（取引 ${n('txs')} 件・一覧の項目 ${n('items')} 件）`;
    case 'conversion_reverted':
      return `単式への切り替えを戻しました（単式の帳簿の ${n('rows')} 件を外しました）`;
    default:
      return null;
  }
}

export function registerConversionRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  ctx.addHistoryText(conversionHistoryText);

  app.get('/api/books/conversion', async (request): Promise<ConversionPreview> => {
    ctx.editor(request);
    ctx.requireFeature(LEDGER_SWITCH_FEATURE);
    return conversionPreview(ctx.store, undefined, deps.payments);
  });

  app.put('/api/books/conversion/decisions', async (request): Promise<StoredDecisions> => {
    const user = ctx.editor(request);
    ctx.requireFeature(LEDGER_SWITCH_FEATURE);
    const body = deps.parse(z.strictObject({ expectedVersion: z.number().int().min(0), decisions: z.array(z.unknown()).max(2000) }), request.body);
    const saved = ctx.checked(() => saveConversionDecisions(ctx.store, body.decisions, body.expectedVersion, { actor: user.id, now: deps.clock() }));
    ctx.changed();
    return saved;
  });
}
