/**
 * The one site menu, shown under the masthead on every page, with a search
 * box. Search goes to the homepage catalog (`index.html?q=…`), which already
 * restores ?q= from the URL and scrolls to the results.
 *
 *   prefix  path back to the site root from the page ('' or '../')
 *   active  section key to mark as current (e.g. 'countries'), or ''
 */
const NAV_ITEMS = [
  ['', 'index.html', 'Collection'],
  ['countries', 'countries/', 'Countries'],
  ['techniques', 'techniques/', 'Techniques'],
  ['studios', 'studios/', 'Studios'],
  ['directors', 'directors/', 'Directors'],
  ['series', 'series/', 'Series'],
  ['decades', 'decades/', 'Decades'],
  ['platforms', 'platforms/', 'Platforms'],
  ['about', 'about.html', 'About'],
];

export function siteNav(prefix = '', active = null) {
  const links = NAV_ITEMS.map(([key, href, label]) => {
    const cur = active !== null && key === active;
    return `<a href="${prefix}${href}"${cur ? ' class="active" aria-current="page"' : ''}>${label}</a>`;
  }).join('');
  return `<nav class="main-nav" aria-label="Main navigation"><div class="main-nav-links">${links}</div><form class="nav-search" action="${prefix}index.html" method="get" role="search"><label for="nav-search-q" class="visually-hidden">Search the archive</label><input type="search" id="nav-search-q" name="q" placeholder="Search films, directors…" autocomplete="off"></form></nav>`;
}

export const SITE_NAV_CSS = `.main-nav{align-items:center;justify-content:center;flex-wrap:wrap}.main-nav-links{display:flex;flex-wrap:wrap;justify-content:center;gap:var(--space-2)}.nav-search{display:flex;align-items:center;margin-left:var(--space-3)}.nav-search input{font-family:var(--mono);font-size:var(--type-data-sm);padding:8px 12px;min-height:36px;width:210px;border:1px solid var(--rule);background:var(--paper);color:var(--ink);border-radius:2px}.nav-search input:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--accent)}a.masthead-home{text-decoration:none;color:inherit}a.masthead-home:hover{color:var(--accent)}@media(max-width:900px){.main-nav{flex-direction:column;align-items:stretch;flex-wrap:nowrap;overflow:visible;gap:var(--space-2);padding:10px var(--space-4)}.main-nav-links{flex-wrap:nowrap;justify-content:flex-start;overflow-x:auto;gap:var(--space-4);scrollbar-width:none;-webkit-overflow-scrolling:touch}.main-nav-links::-webkit-scrollbar{display:none}.main-nav-links a{min-height:40px;padding:8px 0;white-space:nowrap}.nav-search{margin:0}.nav-search input{width:100%;min-height:44px;font-size:16px}}`;
