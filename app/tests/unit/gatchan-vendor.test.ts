import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// GATCHAN's built files (vendor/gatchan, 2026-11-30) are kept byte for byte as the released v0.3.0: the list of
// their SHA-256 (vendor/gatchan.sha256) was taken when they were brought in and checked against the published copy.
// A changed byte (a line ending turned by git, an edit by hand) fails here. Replacing the release means replacing
// both, from the tool's own build (vendor/gatchan.README.md).
const ROOT = path.resolve(__dirname, '../..');
const DIR = path.join(ROOT, 'vendor', 'gatchan');

function walk(sub = ''): string[] {
  return readdirSync(path.join(DIR, sub)).flatMap((name) => {
    const rel = sub ? `${sub}/${name}` : name;
    return statSync(path.join(DIR, rel)).isDirectory() ? walk(rel) : [rel];
  });
}

describe('GATCHAN built files', () => {
  it('are exactly the files of the list, with the same bytes', () => {
    const listed = readFileSync(path.join(ROOT, 'vendor', 'gatchan.sha256'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
        expect(m, line).not.toBeNull();
        return [m![2]!, m![1]!] as const;
      });
    expect(listed.length).toBeGreaterThan(200);
    expect(walk().sort()).toEqual(listed.map(([rel]) => rel).sort());
    for (const [rel, sum] of listed) expect(createHash('sha256').update(readFileSync(path.join(DIR, rel))).digest('hex'), rel).toBe(sum);
  });

  it('carry their licences, and the page loads its files by relative paths (served under /gatchan/)', () => {
    const files = walk();
    expect(files).toContain('THIRD_PARTY_NOTICES.txt');
    for (const licence of ['pdfjs/cmaps/LICENSE', 'pdfjs/standard_fonts/LICENSE_FOXIT', 'pdfjs/standard_fonts/LICENSE_LIBERATION', 'pdfjs/wasm/LICENSE_OPENJPEG']) expect(files).toContain(licence);
    const index = readFileSync(path.join(DIR, 'index.html'), 'utf8');
    const refs = [...index.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref, ref).toMatch(/^\.\/assets\//);
  });
});
