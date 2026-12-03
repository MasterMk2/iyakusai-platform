import { describe, expect, it } from 'vitest';
import { siteLangName, sitePageRows, type SiteEditorSitePage } from '../../src/shared/site-editor.js';

// The site's pages on the Webサイト tab (2026-12-03): each page with its translations in its row. Synthetic pages only.

const page = (id: string, path: string, more: Partial<SiteEditorSitePage> = {}): SiteEditorSitePage => ({ id, title: `合成の${id}`, date: null, published: true, savedAt: 1, path, ...more });

describe('the rows of the site\'s pages', () => {
  it('keep the editor\'s order and put each translation in its original\'s row', () => {
    const pages = [
      page('top', 'index.html', { lang: 'ja', of: null, stale: null }),
      page('access', 'access.html', { lang: 'ja', of: null, stale: null }),
      page('en-access', 'en/access.html', { lang: 'en', of: 'access', stale: true }),
      page('en-top', 'en/index.html', { lang: 'en', of: 'top', published: false }),
      page('events', 'events.html', { lang: 'ja' }),
    ];
    const rows = sitePageRows(pages);
    expect(rows.map((r) => r.page.id)).toEqual(['top', 'access', 'events']);
    expect(rows.map((r) => r.translations.map((t) => t.id))).toEqual([['en-top'], ['en-access'], []]);
  });

  it('give a translation whose original is not listed a row of its own', () => {
    const rows = sitePageRows([page('top', 'index.html'), page('en-gone', 'en/gone.html', { lang: 'en', of: 'gone' })]);
    expect(rows.map((r) => [r.page.id, r.translations.length])).toEqual([
      ['top', 0],
      ['en-gone', 0],
    ]);
  });

  it('list a site in one language as it is', () => {
    const pages = [page('top', 'index.html'), page('about', 'about.html')];
    expect(sitePageRows(pages).map((r) => r.page.id)).toEqual(['top', 'about']);
    expect(sitePageRows([])).toEqual([]);
  });

  it('name the languages, and one without a name by its code', () => {
    expect(siteLangName('en')).toBe('英語');
    expect(siteLangName('ja')).toBe('日本語');
    expect(siteLangName('fr')).toBe('fr');
  });
});
