// The app's Content-Security-Policy, and the one of the website editor's screens (2026-12-05).

export const APP_CSP_PARTS = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  // blob: for the minutes recorder's own check player, which plays the recording from memory before it is sent (2026-11-10).
  "media-src 'self' blob:",
  "connect-src 'self' http://127.0.0.1:48731",
  // blob: for 印刷 › 小分け印刷 (2026-11-30): the browser's PDF viewer prints a job the page made in memory, in a
  // frame out of sight. A blob: address is made only by this page's own scripts.
  "frame-src 'self' blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
] as const;

export const APP_CSP = APP_CSP_PARTS.join('; ');

/**
 * The website editor's screens and their parts, as relayed from WebGenEngine under /site-editor/ (2026-12-05, the
 * committee's chair's choice): the app's policy, with the fonts of the design screen's samples and of the editor's
 * preview let in (Google Fonts: the stylesheet from fonts.googleapis.com, the font files it names from
 * fonts.gstatic.com). The rest of the app (mail, the password book, …) keeps APP_CSP.
 */
export const SITE_EDITOR_CSP = APP_CSP_PARTS.map((part) =>
  part.startsWith('style-src ') ? `${part} https://fonts.googleapis.com` : part.startsWith('font-src ') ? `${part} https://fonts.gstatic.com` : part,
).join('; ');
