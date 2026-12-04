import { useEffect, useState, type ReactNode } from 'react';

// A PDF of 証憑 shown inside the page (2026-12-05), as a picture is: the browser's own PDF viewer in a frame. The file
// is fetched and shown from a blob: address made here — the file's own address answers with X-Frame-Options: DENY and a
// sandbox (http/app.ts, books/routes.ts), which stay as they are. The blob is always typed application/pdf, whatever
// the answer said, so nothing but the PDF viewer reads it. Where the browser has no viewer in the page (Chrome on
// Android; a browser set to save PDFs) or the file cannot be fetched, the caller's fallback is shown instead: the mark
// and the link to open it in a new tab, as before. print/PrintView.tsx shows its jobs the same way.

/** Whether this browser shows a PDF inside a page (false on Chrome for Android, or when set to save PDFs instead). */
export const canShowPdfInPage = (): boolean => typeof navigator !== 'undefined' && navigator.pdfViewerEnabled === true;

/** After this long without the frame loading, say how else to open it (the frame stays where it is). */
const SLOW_MS = 8000;

/** What was read for one src: its blob: address, or null when it could not be read. */
type Read = { src: string; url: string | null };

export function PdfPreview({ src, name, fallback }: { src: string; name: string; fallback: (reason: string) => ReactNode }) {
  const [read, setRead] = useState<Read | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [slowSrc, setSlowSrc] = useState<string | null>(null);
  // Only what belongs to this src counts: until its answer comes, it is loading (never the file shown before).
  const current = read?.src === src ? read : null;
  const ready = current?.url ?? null;

  // A late answer for the file shown before is dropped (abort); an address is let go only when another file is shown
  // or the screen closes (the viewer reads it again to save or print).
  useEffect(() => {
    const abort = new AbortController();
    let url: string | null = null;
    void (async () => {
      try {
        const res = await fetch(src, { credentials: 'same-origin', signal: abort.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bytes = await res.arrayBuffer();
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        setRead({ src, url });
      } catch {
        if (!abort.signal.aborted) setRead({ src, url: null });
      }
    })();
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src]);

  useEffect(() => {
    if (!ready || loadedSrc === src) return;
    const timer = window.setTimeout(() => setSlowSrc(src), SLOW_MS);
    return () => window.clearTimeout(timer);
  }, [ready, loadedSrc, src]);

  if (current && !current.url) return <>{fallback('PDF を読み込めませんでした。下のリンクから開いてください。')}</>;
  return (
    <>
      <div className="filebox-pdf-view" aria-busy={!ready}>
        {ready ? (
          // Out of the Tab order, as a picture is: the viewer's own dozen buttons would stand between ‹ › and the form
          // on the right (14 Tabs instead of 2 in Chrome, measured). A click still works the viewer; the link opens it.
          <iframe src={`${ready}#navpanes=0&view=FitH`} title={`${name}（証憑の PDF）`} tabIndex={-1} onLoad={() => setLoadedSrc(src)} data-testid="filebox-pdf-frame" />
        ) : (
          <p className="hint">PDF を読み込んでいます…</p>
        )}
      </div>
      {slowSrc === src && loadedSrc !== src && <p className="hint">表示されないときは、下のリンクから開いてください。</p>}
    </>
  );
}
