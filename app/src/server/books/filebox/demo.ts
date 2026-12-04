import { deflateSync } from 'node:zlib';
import type { FileboxFields } from '../../../shared/books-filebox.js';
import type { BooksDemoContext } from '../demo.js';
import type { BooksStore } from '../store.js';
import { fileboxStore } from './store.js';

// The box of 証憑 in the demo (2026-12-04): five made-up files. The pictures are drawn here (grey bars where a receipt
// has its lines, no words), so the demo carries no real paper and no image files. One is a small PDF of an invoice.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crc32 = (data: Buffer) => {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const chunk = (type: string, data: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
};

/** A grey-scale picture of a receipt: a title, lines of different lengths, a rule and a bold total. */
export function demoReceiptPng(seed: number): Buffer {
  const w = 240;
  const h = 320;
  const px = Buffer.alloc((w + 1) * h, 255);
  for (let y = 0; y < h; y += 1) px[y * (w + 1)] = 0; // filter: none
  const rect = (x0: number, y0: number, x1: number, y1: number, v: number) => {
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y += 1) for (let x = Math.max(0, x0); x < Math.min(w, x1); x += 1) px[y * (w + 1) + 1 + x] = v;
  };
  rect(0, 0, w, 2, 200);
  rect(0, h - 2, w, h, 200);
  rect(70, 22, 170, 36, 40); // the title
  rect(60, 46, 180, 50, 150);
  let r = seed * 7 + 3;
  const next = () => {
    r = (r * 1103515245 + 12345) & 0x7fffffff;
    return r;
  };
  let y = 66;
  for (let i = 0; i < 5 + (seed % 3); i += 1) {
    rect(24, y, 24 + 60 + (next() % 70), y + 7, 110);
    rect(176, y, 216, y + 7, 110);
    y += 18;
  }
  rect(24, y + 4, 216, y + 6, 60);
  rect(24, y + 16, 90, y + 30, 30); // 合計
  rect(140, y + 14, 216, y + 32, 30);
  rect(60, h - 40, 180, h - 34, 150);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grey
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(px)), chunk('IEND', Buffer.alloc(0))]);
}

/** A one-page PDF with a few words in Helvetica (ASCII only). */
export function demoInvoicePdf(lines: string[]): Buffer {
  const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 20 : 12} Tf 60 ${760 - i * 28} Td (${l.replace(/[()\\]/g, '')}) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export function seedFileboxDemo(store: BooksStore, demo: BooksDemoContext): void {
  const files = fileboxStore(store);
  const put = (name: string, data: Buffer, type: 'image/png' | 'application/pdf', fields: FileboxFields | null) => files.add({ name, type, data }, fields, demo.actor, demo.now);
  const fields = (f: Partial<FileboxFields>): FileboxFields => ({ kind: null, docDate: null, amountYen: null, partner: '', memo: '', ...f });

  const poster = store.journalsOfYear(demo.year, false).find((j) => j.memo === 'ポスター印刷');
  const invoice = put('請求書_合成印刷.pdf', demoInvoicePdf(['INVOICE', 'Gousei Insatsu Co.', 'Posters A2 x 50', 'Total 55,000 JPY']), 'application/pdf', fields({ kind: 'invoice', docDate: demo.day('06-05'), amountYen: 55_000, partner: '合成印刷株式会社', memo: 'ポスター印刷' }));
  if (poster) files.attach(invoice.id, invoice.version, { kind: 'journal', id: poster.id }, demo.actor, demo.now);
  const extra = put('IMG_0101.png', demoReceiptPng(4), 'image/png', fields({ kind: 'other', memo: '同じ写真を 2 回入れた' }));
  files.ignore(extra.id, extra.version, demo.actor, demo.now);
  put('IMG_0102.png', demoReceiptPng(1), 'image/png', fields({ kind: 'receipt', docDate: demo.day('08-03'), amountYen: 3_300, partner: '合成ホームセンター', memo: '養生テープ' }));
  put('IMG_0103.png', demoReceiptPng(2), 'image/png', fields({ kind: 'receipt', docDate: demo.day('09-12'), amountYen: 1_980, partner: '合成文具店', memo: 'マーカー 12 本' }));
  put('IMG_0104.png', demoReceiptPng(3), 'image/png', null);
}
