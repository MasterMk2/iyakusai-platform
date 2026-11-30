import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/server/auth.js';
import { validateSiteEditorConfig } from '../../src/server/site-editor/config.js';

// site-editor.json's switch for splitting the editing by kind of thing (2026-11-30, 編集の分担 G8). Synthetic values.

const KEY = Buffer.alloc(32, 7);
const base = { version: 1, upstream: 'http://wge:8080' };

describe('the split by kind of thing in site-editor.json', () => {
  it('is off unless `scopes` is true, and leaves the configuration as before when off', () => {
    expect(validateSiteEditorConfig(base, KEY)).not.toHaveProperty('scopes');
    expect(validateSiteEditorConfig({ ...base, scopes: false }, KEY)).not.toHaveProperty('scopes');
    expect(validateSiteEditorConfig({ ...base, scopes: true }, KEY).scopes).toBe(true);
  });

  it('accepts only true or false', () => {
    for (const scopes of ['true', 1, null, {}]) expect(() => validateSiteEditorConfig({ ...base, scopes }, KEY), String(scopes)).toThrow(ConfigError);
  });
});
