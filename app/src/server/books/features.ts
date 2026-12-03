import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BOOKS_FEATURE_KEY, BOOKS_FEATURES, type BooksFeature, type BooksFeaturesResponse } from '../../shared/books-features.js';
import { DomainError } from '../domain/types.js';
import type { BooksRouteContext } from './context.js';
import type { BooksStore } from './store.js';

// The switches of the parts of 会計 (機能の切り替え, 2026-12-03, P0a), kept in the books' settings table: `features`
// holds { key: true } for the parts switched on, `featuresVersion` guards a change against an older screen. A key that
// is not saved, or not true, is off. An earlier image ignores both keys, so a roll back opens the books unchanged.

const KEY = 'features';
const VERSION_KEY = 'featuresVersion';

function saved(store: BooksStore): Record<string, unknown> {
  const value = store.setting<unknown>(KEY, {});
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Every switch of the list, on or off. */
export function featureFlags(store: BooksStore, list: readonly BooksFeature[] = BOOKS_FEATURES): Record<string, boolean> {
  const on = saved(store);
  return Object.fromEntries(list.map((f) => [f.key, on[f.key] === true]));
}

export function featureOn(store: BooksStore, key: string, list: readonly BooksFeature[] = BOOKS_FEATURES): boolean {
  return list.some((f) => f.key === key) && saved(store)[key] === true;
}

function response(store: BooksStore): BooksFeaturesResponse {
  const on = featureFlags(store);
  return { features: BOOKS_FEATURES.map((f) => ({ ...f, enabled: on[f.key] === true })), version: store.setting<number>(VERSION_KEY, 1) };
}

/** GET /api/books/features (会計を見る) and PUT (会計の確定): one switch at a time, with the version. */
export function registerFeatureRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  ctx.addHistoryText((h) => (h.action === 'feature_switched' ? `「${String(h.detail?.label ?? h.detail?.key ?? '')}」を${h.detail?.enabled === true ? '使う' : '使わない'}にしました` : null));

  app.get('/api/books/features', async (request): Promise<BooksFeaturesResponse> => {
    ctx.viewer(request);
    return response(store);
  });

  app.put('/api/books/features', async (request): Promise<BooksFeaturesResponse> => {
    const user = ctx.editor(request);
    const body = deps.parse(z.strictObject({ expectedVersion: z.number().int().min(1), key: z.string().regex(BOOKS_FEATURE_KEY), enabled: z.boolean() }), request.body);
    const feature = BOOKS_FEATURES.find((f) => f.key === body.key);
    if (!feature) throw new DomainError('validation', 'その機能はありません。画面を読み直してください。', { field: 'key' });
    store.tx(() => {
      if (store.setting<number>(VERSION_KEY, 1) !== body.expectedVersion) throw new DomainError('conflict', 'ほかの人が先に機能の切り替えを変えました。読み直してください。');
      const on = saved(store);
      if ((on[body.key] === true) === body.enabled) return;
      store.setSetting(KEY, { ...on, [body.key]: body.enabled });
      store.setSetting(VERSION_KEY, body.expectedVersion + 1);
      store.addHistory('settings', 'features', user.id, deps.clock(), 'feature_switched', { key: feature.key, label: feature.label, enabled: body.enabled });
    });
    return response(store);
  });
}
