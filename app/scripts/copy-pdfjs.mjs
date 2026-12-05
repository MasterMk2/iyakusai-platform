// Copies pdf.js's data files next to the built client (dist/client/pdfjs): the Adobe CMaps (a Japanese PDF whose fonts
// are not embedded needs them) and the standard fonts. The screens fetch them from /pdfjs/ while they draw a PDF's
// first page for the list of 証憑 (src/client/components/books/filebox/pdfThumb.ts). Not the wasm files: the app's
// CSP allows no WebAssembly, and pdfThumb.ts draws without it.
import { cpSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const from = path.join(root, 'node_modules', 'pdfjs-dist');
const target = path.join(root, 'dist', 'client', 'pdfjs');
rmSync(target, { recursive: true, force: true });
for (const dir of ['cmaps', 'standard_fonts']) cpSync(path.join(from, dir), path.join(target, dir), { recursive: true });
