import { describe, expect, it } from 'vitest';
import { siteEditionsOf, siteEditionStateName, siteEditorBase, siteEditorPostHref } from '../../src/shared/site-editor.js';

// The site's editions on the Webサイト tab (2026-12-04, WebGenEngine's editions.md): which the tab offers, in which
// order, and where each one's paths are. Synthetic editions only.

describe("the editions the tab offers", () => {
  it('put the live one first, then those being prepared, then the past ones, each in the order listed', () => {
    const editions = siteEditionsOf({
      ok: true,
      editions: [
        { id: '2025', label: '合成 2025', state: 'past', url: 'https://site.example.invalid/2025/' },
        { id: '2027', label: '合成 2027', state: 'preparing', url: 'https://preview.example.invalid/2027/' },
        { id: '2026', label: '合成 2026', state: 'live', url: 'https://site.example.invalid/' },
        { id: '2027-b', label: '合成 2027 別案', state: 'preparing', url: null },
      ],
    });
    expect(editions.map((e) => e.id)).toEqual(['2026', '2027', '2027-b', '2025']);
    expect(editions[1]).toEqual({ id: '2027', label: '合成 2027', state: 'preparing', url: 'https://preview.example.invalid/2027/' });
  });

  it('leave out what they cannot name, and call one without a label by its id', () => {
    const editions = siteEditionsOf({
      editions: [
        { id: '2026', label: '  ', state: 'live', url: 'javascript:alert(1)' },
        { id: 'Bad', label: 'x', state: 'preparing' },
        { id: '2027', label: 'x', state: 'unknown' },
        { id: '2026', label: '重複', state: 'preparing' },
        null,
        'x',
        { id: '2028', label: 3, state: 'preparing', url: 'https://preview.example.invalid/2028/' },
      ],
    });
    expect(editions).toEqual([
      { id: '2026', label: '2026', state: 'live', url: null },
      { id: '2028', label: '2028', state: 'preparing', url: 'https://preview.example.invalid/2028/' },
    ]);
  });

  it('are none without exactly one live edition, or without a list: the tab then works on the live site as before', () => {
    expect(siteEditionsOf(null)).toEqual([]);
    expect(siteEditionsOf({ ok: true })).toEqual([]);
    expect(siteEditionsOf({ editions: [{ id: '2027', label: 'x', state: 'preparing' }] })).toEqual([]);
    expect(siteEditionsOf({ editions: [{ id: 'a', label: 'a', state: 'live' }, { id: 'b', label: 'b', state: 'live' }] })).toEqual([]);
  });

  it('say their state in the words of the tab', () => {
    expect(['live', 'preparing', 'past'].map((s) => siteEditionStateName(s as 'live'))).toEqual(['公開中', '準備中', '過去']);
  });
});

describe("an edition's paths", () => {
  it('are under /site-editor/e/<id>; without an edition, the live site\'s as before', () => {
    expect(siteEditorBase('2027')).toBe('/site-editor/e/2027');
    expect(siteEditorBase(null)).toBe('/site-editor');
    expect(siteEditorBase()).toBe('/site-editor');
    expect(siteEditorPostHref('top', siteEditorBase('2027'))).toBe('/site-editor/e/2027/editor/index.html#p=top');
    expect(siteEditorPostHref('20261101-a1b2')).toBe('/site-editor/editor/index.html#p=20261101-a1b2');
  });
});
