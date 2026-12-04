// The small picture of a PDF for the list of 証憑 (2026-12-05): its first page, drawn on this device with pdf.js,
// as a JPEG of the same size as a photo's (FILEBOX_LIMITS.thumbPx). pdf.js is loaded only when a PDF is drawn (its own
// chunk and worker, from this origin). It runs under the app's CSP as it is: no eval, no WebAssembly (useWasm: false),
// no XFA, no scripts of the PDF. A PDF it cannot draw, or whose page comes out (nearly) blank, gives null: the list
// keeps the PDF mark rather than keep a wrong picture for good (a picture is filled in only once).

import { FILEBOX_LIMITS } from '../../../../shared/books-filebox';

type PdfJs = typeof import('pdfjs-dist');

let loading: Promise<PdfJs | null> | null = null;

/** pdf.js and its worker, once; null when it cannot be loaded here (then no picture is made this time). */
function pdfjs(): Promise<PdfJs | null> {
  loading ??= (async () => {
    try {
      const [lib, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
      lib.GlobalWorkerOptions.workerSrc = worker.default;
      return lib;
    } catch {
      return null;
    }
  })();
  return loading;
}

/** Fewer dark pixels than this (in a page of about 480 × 680) is taken as a blank page. */
const MIN_INK_PIXELS = 150;
/** A PDF that takes longer than this to draw is left as the mark. */
const DRAW_MS = 20_000;

function inkOf(g: CanvasRenderingContext2D, width: number, height: number): number {
  const px = g.getImageData(0, 0, width, height).data;
  let ink = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i]! * 0.299 + px[i + 1]! * 0.587 + px[i + 2]! * 0.114 < 200) ink += 1;
  }
  return ink;
}

/** The first page of the PDF as a small JPEG, or null (cannot be drawn here, blank, or too large). */
export async function pdfThumbnail(data: ArrayBuffer): Promise<Blob | null> {
  const lib = await pdfjs();
  if (!lib) return null;
  const base = new URL('/pdfjs/', window.location.origin).href;
  const task = lib.getDocument({
    data: new Uint8Array(data),
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    useWasm: false,
    enableXfa: false,
    stopAtErrors: false,
  });
  const timer = window.setTimeout(() => void task.destroy(), DRAW_MS);
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const unit = page.getViewport({ scale: 1 });
    const scale = FILEBOX_LIMITS.thumbPx / Math.max(unit.width, unit.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const g = canvas.getContext('2d', { willReadFrequently: true });
    if (!g) return null;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    // The context, not the canvas: the same context is read for the blank check (willReadFrequently).
    await page.render({ canvas: null, canvasContext: g, viewport, background: '#fff' }).promise;
    if (inkOf(g, canvas.width, canvas.height) < MIN_INK_PIXELS) return null;
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.8));
    return blob && blob.size <= FILEBOX_LIMITS.thumbBytes ? blob : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
    void task.destroy();
  }
}
