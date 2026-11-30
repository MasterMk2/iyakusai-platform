import { describe, expect, it } from 'vitest';
import { candidateScopes, kindInList, kindOfNew, scopeRights, settled, verdictIn } from '../../src/server/site-editor/scopes.js';
import type { SiteEditorAccess } from '../../src/shared/site-editor.js';

// Splitting the editing by kind of thing (2026-11-30, 編集の分担 G8): how a page's kind is told. Synthetic names only.

const nobody = { departments: [], userIds: [] };
const access: SiteEditorAccess = {
  editors: { everyone: true, departments: [], userIds: [] },
  publishers: nobody,
  scopes: { pages: { editors: { everyone: false, departments: ['合成甲部'], userIds: [] }, publishers: nobody } },
  version: 1,
  updatedAt: null,
  updatedByName: null,
};
const member = (departments: string[], admin = false) => ({ user: { id: 'u-x', canManageAccess: admin }, departments });

describe('the kinds of a page by its id', () => {
  it('are one when the id says, else a post or a site\'s page', () => {
    expect(candidateScopes('part-header')).toEqual(['parts']);
    expect(candidateScopes('part-footer-en')).toEqual(['parts']);
    expect(candidateScopes('data-exhibitor-event-chorus')).toEqual(['type:exhibitor']);
    expect(candidateScopes('top')).toEqual(['pages']);
    expect(candidateScopes('20261130-a1b2')).toEqual(['posts', 'pages']);
    // Not a thing's id (WebGenEngine's type ids are lower-case letters and digits, 16 at most).
    expect(candidateScopes('data-Exhibitor-a')).toEqual(['posts', 'pages']);
    expect(candidateScopes('data-abcdefghijklmnopq-a')).toEqual(['posts', 'pages']);
    expect(candidateScopes('data')).toEqual(['posts', 'pages']);
  });
});

describe('rights in a kind', () => {
  it('follow its own rule when it has one, the whole site\'s otherwise; access administrators always may', () => {
    expect(scopeRights(access, member([]), 'posts')).toEqual({ canEdit: true, canPublish: false, own: false });
    expect(scopeRights(access, member([]), 'pages')).toEqual({ canEdit: false, canPublish: false, own: true });
    expect(scopeRights(access, member(['合成甲部']), 'pages')).toEqual({ canEdit: true, canPublish: false, own: true });
    expect(scopeRights(access, member([], true), 'pages')).toEqual({ canEdit: true, canPublish: true, own: true });
  });

  it('need the list only when the kinds disagree, or a kind of its own refuses', () => {
    const v = (departments: string[], need: 'edit' | 'publish') => ['posts', 'pages'].map((s) => verdictIn(access, member(departments), s, need));
    expect(settled(v([], 'edit'))).toBe(false);
    expect(settled(v(['合成甲部'], 'edit'))).toBe(true);
    // Both refuse publishing, but the site's pages by a rule of their own: their words name them.
    expect(settled(v(['合成甲部'], 'publish'))).toBe(false);
    expect(settled(['posts', 'pages'].map((s) => verdictIn({ ...access, scopes: {} }, member([]), s, 'publish')))).toBe(true);
  });
});

describe('a post or a site\'s page from the editor\'s lists', () => {
  it('reads a site with a blog by its two lists', () => {
    const list = { ok: true, pages: [{ id: 'p' }], sitePages: [{ id: 's' }] };
    expect(kindInList(list, 'p', false)).toBe('posts');
    expect(kindInList(list, 's', false)).toBe('pages');
    expect(kindInList(list, 'x', false)).toBeNull();
    expect(kindInList(list, 's', true)).toBe('pages');
  });

  it('reads the other forms by what each page says, and tells nothing it cannot', () => {
    expect(kindInList({ ok: true, pages: [{ id: 'a', kind: 'post' }] }, 'a', false)).toBe('posts');
    expect(kindInList({ ok: true, pages: [{ id: 'a', path: 'a' }], parts: [] }, 'a', false)).toBe('pages');
    expect(kindInList({ ok: true, pages: [{ id: 'a' }], parts: [] }, 'a', false)).toBe('posts');
    expect(kindInList({ ok: true, pages: [{ id: 'a' }] }, 'a', false)).toBe('pages');
    expect(kindInList({ ok: true, pages: [{ id: 'a' }], parts: [] }, 'a', true)).toBeNull();
    expect(kindInList({ ok: false, pages: [{ id: 'a' }] }, 'a', false)).toBeNull();
    expect(kindInList('nonsense', 'a', false)).toBeNull();
  });

  it('tells a page made now by the key path (whatever its value) or date', () => {
    const body = (v: unknown) => Buffer.from(JSON.stringify(v));
    expect(kindOfNew(body({ meta: { title: 't', path: 'x' } }))).toBe('pages');
    expect(kindOfNew(body({ meta: { title: 't', path: null } }))).toBe('pages');
    expect(kindOfNew(body({ meta: { title: 't', date: '2026-11-30' } }))).toBe('posts');
    expect(kindOfNew(body({ meta: { title: 't' } }))).toBeNull();
    expect(kindOfNew(body({}))).toBeNull();
    expect(kindOfNew(Buffer.from('not json'))).toBeNull();
    expect(kindOfNew(undefined)).toBeNull();
  });
});
