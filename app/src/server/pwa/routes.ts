import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';

/**
 * The app as an installable web app (2026-12-04). The manifest and the icons are plain files of the built client
 * (src/pwa is Vite's public folder, so `npm run build` copies them into dist/client). The service worker is served
 * here, with or without the rental screen and the built client, so that the common app and the rental screen always
 * find the same worker:
 *
 * - `/sw.js`: what both screens register (scope '/').
 * - `/rental-sw.js`: the same file. The rental screen registered its own worker here until 2026-12-04; a phone that
 *   only opens the rental screen updates through this address, then registers /sw.js.
 *
 * Read once at start, like the rental screen's files. Never stored by the browser's HTTP cache (`no-cache` with an
 * ETag), so a release reaches the next update check.
 */
export const SERVICE_WORKER_PATHS = ['/sw.js', '/rental-sw.js'] as const;

/** The built client's copy when there is one (production), else the source (tests and the dev server). */
export function serviceWorkerFile(staticDir: string | null | undefined): string | null {
  const candidates = [...(staticDir ? [path.join(staticDir, 'sw.js')] : []), path.resolve(import.meta.dirname, '../../pwa/sw.js')];
  return candidates.find((file) => existsSync(file)) ?? null;
}

export function registerPwaRoutes(app: FastifyInstance, options: { staticDir?: string | null }): void {
  const file = serviceWorkerFile(options.staticDir);
  if (!file) return;
  const data = readFileSync(file);
  const etag = `"${createHash('sha256').update(data).digest('hex')}"`;
  for (const route of SERVICE_WORKER_PATHS) {
    app.get(route, async (request, reply) => {
      reply.header('Cache-Control', 'no-cache').header('ETag', etag).header('Service-Worker-Allowed', '/');
      if (request.headers['if-none-match'] === etag) return reply.code(304).send();
      return reply.type('text/javascript; charset=utf-8').send(data);
    });
  }
}
