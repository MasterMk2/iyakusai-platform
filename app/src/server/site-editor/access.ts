import { existsSync, readFileSync } from 'node:fs';
import { SITE_EDITOR_LIMITS, SITE_EDITOR_SCOPE_PATTERN, type SiteEditorAccess, type SiteEditorScopeRule } from '../../shared/site-editor.js';
import { writeFileDurable } from '../durable-file.js';
import type { SiteEditorConfig } from './config.js';

// Who may write and who may publish (2026-11-23), as the access administrators chose on the settings screen. Kept in
// `site-editor-access.json` in the mail folder (the app's backup copies it). Until the first save, the lists of
// site-editor.json apply (version 0).
// Since 2026-11-30 (編集の分担 G8) the file may also hold `scopes`: rules of their own for some kinds of things (posts,
// the site's pages, the shared parts, a data type). A file without them, or with none, means what it meant before.

export const SITE_EDITOR_ACCESS_FILE = 'site-editor-access.json';

interface Stored {
  version: number;
  editors: { everyone: boolean; departments: string[]; userIds: string[] };
  publishers: { departments: string[]; userIds: string[] };
  scopes: Record<string, SiteEditorScopeRule>;
  updatedAt: string;
  updatedBy: string;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// eslint-disable-next-line no-control-regex
const oneLine = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= SITE_EDITOR_LIMITS.label && !/[\u0000-\u001f\u007f]/.test(v);

/**
 * The kinds' own rules as kept. A kind whose rule is not in its shape is kept for the access administrators only (nobody
 * named): a broken file never opens a kind to the whole site's writers. A name that is not a kind is left out (it
 * cannot apply to anything).
 */
function scopesOf(value: unknown): Record<string, SiteEditorScopeRule> {
  if (!isObject(value)) return {};
  const out: Record<string, SiteEditorScopeRule> = {};
  for (const [scope, rule] of Object.entries(value)) {
    if (!SITE_EDITOR_SCOPE_PATTERN.test(scope)) continue;
    const editors = isObject(rule) && isObject(rule.editors) ? rule.editors : null;
    const publishers = isObject(rule) && isObject(rule.publishers) ? rule.publishers : null;
    if (!editors || !publishers) {
      out[scope] = { editors: { everyone: false, departments: [], userIds: [] }, publishers: { departments: [], userIds: [] } };
      continue;
    }
    const label = isObject(rule) && scope.startsWith('type:') && oneLine(rule.label) ? rule.label : undefined;
    out[scope] = {
      editors: { everyone: editors.everyone === true, departments: strings(editors.departments), userIds: strings(editors.userIds) },
      publishers: { departments: strings(publishers.departments), userIds: strings(publishers.userIds) },
      ...(label ? { label } : {}),
    };
  }
  return out;
}

export class SiteEditorAccessStore {
  constructor(private readonly file: string) {}

  /** The saved choice, or null before the first save. A file that cannot be read counts as none (the config applies). */
  read(): Stored | null {
    if (!existsSync(this.file)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      const editors = (raw.editors ?? {}) as Record<string, unknown>;
      const publishers = (raw.publishers ?? {}) as Record<string, unknown>;
      if (typeof raw.version !== 'number' || raw.version < 1) return null;
      return {
        version: raw.version,
        editors: { everyone: editors.everyone === true, departments: strings(editors.departments), userIds: strings(editors.userIds) },
        publishers: { departments: strings(publishers.departments), userIds: strings(publishers.userIds) },
        scopes: scopesOf(raw.scopes),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
        updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : '',
      };
    } catch {
      console.error(`${SITE_EDITOR_ACCESS_FILE} を読めないため、site-editor.json の書ける人・公開できる人を使います。`);
      return null;
    }
  }

  /** Without kinds of their own, the file is written as before 2026-11-30 (no `scopes`). */
  write(next: Omit<Stored, 'version'>, version: number): void {
    const { scopes, ...rest } = next;
    writeFileDurable(this.file, `${JSON.stringify({ ...rest, ...(Object.keys(scopes).length > 0 ? { scopes } : {}), version }, null, 2)}\n`);
  }
}

/**
 * The lists that apply now: the saved choice, else the configuration's (which has no kinds of its own). `scopes` is
 * there only when some kind has a rule of its own and site-editor.json turns the split on (`scopes: true`); without
 * them the answer is the one before 2026-11-30. Kinds kept while it is off stay in the file, unused.
 */
export function effectiveAccess(config: SiteEditorConfig, store: SiteEditorAccessStore | null, nameOf: (userId: string) => string): SiteEditorAccess {
  const saved = store?.read() ?? null;
  if (saved) {
    return {
      editors: saved.editors,
      publishers: saved.publishers,
      ...(config.scopes === true && Object.keys(saved.scopes).length > 0 ? { scopes: saved.scopes } : {}),
      version: saved.version,
      updatedAt: saved.updatedAt || null,
      updatedByName: saved.updatedBy ? nameOf(saved.updatedBy) : null,
    };
  }
  return {
    editors: { everyone: config.editors.everyone, departments: config.editors.departments, userIds: config.editors.userIds },
    publishers: { departments: config.publishers.departments, userIds: config.publishers.userIds },
    version: 0,
    updatedAt: null,
    updatedByName: null,
  };
}
