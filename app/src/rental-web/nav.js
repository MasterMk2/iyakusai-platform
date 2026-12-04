// The row of tabs on the rental screens (index.html, supplies.html), as on the common screens
// (src/client/components/AppShell.tsx, GlobalNav; 2026-12-05): one tab for every module. Where the row is wider than
// the screen (900px and narrower, styles.css) it scrolls sideways, and this brings this screen's tab into view with a
// little of its neighbour, scrolling only the row.
(() => {
  const row = document.querySelector('.global-nav > ul');
  if (!row) return;
  const show = () => {
    const tab = row.querySelector('a[aria-current="page"]');
    if (!tab || row.scrollWidth <= row.clientWidth) return;
    const box = row.getBoundingClientRect();
    const at = tab.getBoundingClientRect();
    const peek = 24;
    if (at.left < box.left + peek) row.scrollLeft -= box.left + peek - at.left;
    else if (at.right > box.right - peek) row.scrollLeft += at.right - (box.right - peek);
  };
  show();
  // パスワード帳 and Webサイト appear once the server says so, which moves this screen's tab along the row.
  new MutationObserver(show).observe(row, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
})();
