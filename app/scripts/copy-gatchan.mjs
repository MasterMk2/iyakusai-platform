// Copies GATCHAN's built files (vendor/gatchan, see vendor/gatchan.README.md) next to the built client: dist/gatchan.
// The server serves them at /gatchan/ to signed-in members (src/server/gatchan/routes.ts).
import { cpSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const target = path.join(root, 'dist', 'gatchan');
rmSync(target, { recursive: true, force: true });
cpSync(path.join(root, 'vendor', 'gatchan'), target, { recursive: true });
