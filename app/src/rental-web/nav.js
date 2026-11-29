// The module groups (連絡・運営) on the rental screens (index.html, supplies.html), as on the common screens
// (src/client/components/AppShell.tsx, GlobalNav; 2026-11-29). On a PC the modules are a column on the left and need
// no script (styles.css). In the row of tabs a group's tab is a link to the module opened last in that group on this
// device (localStorage iy-nav-last, shared with the app): the first one until then, or when that module is not shown
// to this person. This screen's own group (運営) keeps its modules in the row under the tabs; its tab brings that row
// back into view.
(() => {
  const nav = document.querySelector('.global-nav');
  if (!nav) return;
  const KEY = 'iy-nav-last';
  const moduleOf = (a) => (a.getAttribute('href') === '/rental' ? 'rental' : a.getAttribute('href').replace(/^\/#\//, ''));
  const kept = () => {
    try {
      const value = JSON.parse(localStorage.getItem(KEY) || '{}');
      return value && typeof value === 'object' ? value : {};
    } catch {
      return {};
    }
  };
  const own = nav.querySelector('.nav-group.is-current');
  if (own) {
    try {
      localStorage.setItem(KEY, JSON.stringify({ ...kept(), [own.dataset.group]: 'rental' }));
    } catch {
      // Private browsing or a full store: the group's tab opens its first module.
    }
  }

  // Points each other group's tab at its module: the links shown to this person can change after the page loads
  // (パスワード帳 and Webサイト appear once the server says so), so this runs again at the press.
  const point = () => {
    const last = kept();
    for (const group of nav.querySelectorAll('.nav-group:not(.is-current)')) {
      const links = [...group.querySelectorAll('.nav-menu > li:not([hidden]) > a')];
      const goal = links.find((a) => moduleOf(a) === last[group.dataset.group]) || links[0];
      const tab = group.querySelector('.nav-group-link');
      if (!goal || !tab) continue;
      tab.setAttribute('href', goal.getAttribute('href'));
      const note = tab.querySelector('.sr-only');
      if (note) note.textContent = `（${goal.textContent.trim()}を開く）`;
    }
  };
  point();
  nav.addEventListener(
    'click',
    (e) => {
      const tab = e.target.closest('.nav-group-link');
      if (!tab) return;
      if (tab.parentElement.classList.contains('is-current')) {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        window.scrollTo({ top: 0 });
        return;
      }
      point();
    },
    true,
  );
})();
