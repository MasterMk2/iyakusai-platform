// Copies the envelope tool's files (vendor/envelope, see vendor/envelope.README.md) next to the built client:
// dist/envelope. The server serves them at /envelope/ to signed-in members (src/server/envelope/routes.ts).
import { cpSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const target = path.join(root, 'dist', 'envelope');
rmSync(target, { recursive: true, force: true });
cpSync(path.join(root, 'vendor', 'envelope'), target, { recursive: true });
