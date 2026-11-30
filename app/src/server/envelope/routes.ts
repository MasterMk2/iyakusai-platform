import type { FastifyInstance } from 'fastify';
import { registerBundledTool, type BundledTool, type BundledToolOptions } from '../bundled-tool/routes.js';

/**
 * The envelope tool (2026-11-30): addresses printed straight onto 長3窓付 and 角2 envelopes, one by one or from a
 * list (CSV, Excel, rows pasted from a spreadsheet), as a PDF of the envelope's real size. Served by the app at
 * /envelope/ to committee members who are signed in (印刷 › 封筒に宛名を印刷). The files are the committee's own tool
 * (iyakusai-envelope) as published, kept in vendor/envelope and copied to dist/envelope by the build; see
 * vendor/envelope.README.md. The addresses stay in the browser: the tool sends nothing, and keeps only the layout
 * (its own key in localStorage).
 */

export const ENVELOPE_PREFIX = '/envelope';

/**
 * The tool's needs, and no more: its scripts and styles (inline style attributes too), its fonts read by fetch, the
 * scan laid under the envelope (a data: image). connect-src 'self' leaves out the tool's 「URLから読む」 (a published
 * Google spreadsheet): that button fails and the tool says to paste the rows instead (docs/print.md).
 */
export const ENVELOPE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const ENVELOPE_TOOL: BundledTool = {
  prefix: ENVELOPE_PREFIX,
  name: '封筒印刷ツール',
  link: '封筒印刷ツールを開く',
  csp: ENVELOPE_CSP,
};

export function registerEnvelopeRoutes(app: FastifyInstance, options: BundledToolOptions): void {
  registerBundledTool(app, ENVELOPE_TOOL, options);
}
