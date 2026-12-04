// The app as an installable web app (2026-12-04): registers the one service worker of the app (src/pwa/sw.js), the
// same file the rental screen registers. It keeps the page `/` for when the network fails; see the worker's header.

/** Registers after the page has loaded, so the first screen does not wait for it. A failure changes nothing. */
export function registerServiceWorker(): void {
  // The public demo is built with a relative base (GitHub Pages, under the repository's path): no worker there.
  if (import.meta.env.BASE_URL !== '/' || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  const register = () => void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
