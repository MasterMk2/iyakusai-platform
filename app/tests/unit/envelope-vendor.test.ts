import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The envelope tool's files (vendor/envelope, 2026-11-30) are kept byte for byte as published (iyakusai-envelope,
// commit 88d905b, the same bytes as its GitHub Pages copy), with one file added here, THIRD_PARTY_NOTICES.txt. The list
// of their SHA-256 (vendor/envelope.sha256) was taken when they were brought in. A changed byte (a line ending turned
// by git, an edit by hand) fails here. Replacing the version means replacing both (vendor/envelope.README.md).
const ROOT = path.resolve(__dirname, '../..');
const DIR = path.join(ROOT, 'vendor', 'envelope');

function walk(sub = ''): string[] {
  return readdirSync(path.join(DIR, sub)).flatMap((name) => {
    const rel = sub ? `${sub}/${name}` : name;
    return statSync(path.join(DIR, rel)).isDirectory() ? walk(rel) : [rel];
  });
}

describe('the envelope tool’s files', () => {
  it('are exactly the files of the list, with the same bytes', () => {
    const listed = readFileSync(path.join(ROOT, 'vendor', 'envelope.sha256'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
        expect(m, line).not.toBeNull();
        return [m![2]!, m![1]!] as const;
      });
    expect(listed.length).toBe(26);
    expect(walk().sort()).toEqual(listed.map(([rel]) => rel).sort());
    for (const [rel, sum] of listed) expect(createHash('sha256').update(readFileSync(path.join(DIR, rel))).digest('hex'), rel).toBe(sum);
  });

  it('carry their licences, load their files by relative paths (served under /envelope/) and leave out the file:// fonts', () => {
    const files = walk();
    for (const licence of ['LICENSE', 'fonts/OFL.txt', 'THIRD_PARTY_NOTICES.txt']) expect(files).toContain(licence);
    const notices = readFileSync(path.join(DIR, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
    for (const lib of ['pdf-lib@1.17.1', '@pdf-lib/fontkit@1.1.1', 'xlsx@0.20.3']) expect(notices).toContain(`\n${lib}`);
    const index = readFileSync(path.join(DIR, 'index.html'), 'utf8');
    const refs = [...index.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBe(20);
    for (const ref of refs) {
      expect(ref, ref).toMatch(/^(?:css|js|vendor|data\/envelopes|data\/templates)\/[\w.-]+\.(?:css|js)$/);
      expect(files, ref).toContain(ref);
    }
    // Only for opening index.html from the disk (3 MB each); over HTTP the tool fetches the .ttf.
    expect(files.filter((f) => f.endsWith('.b64.js'))).toEqual([]);
  });
});
