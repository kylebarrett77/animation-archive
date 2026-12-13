import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync, copyFileSync } from 'fs';
import * as fs from 'fs';
import { createHash } from 'crypto';
import { generateWatchLinksHTML, WATCH_LINKS_CSS } from './watch-links-renderer.js';
import { explainLink } from './lib/link-explainer.js';
import { generateTagFacetPages } from './lib/facet-builder.js';
import { siteNav, SITE_NAV_CSS } from './lib/site-nav.js';

/**
 * Batch D2: content-hashed asset helpers.
 *
 * Hashes a string (sha256, 8 hex chars) for fingerprinting generated JS.
 * The hash is embedded in the filename (e.g. films-index-a1b2c3d4.js) so
 * we can serve those assets with `max-age=31536000, immutable` — the URL
 * itself changes whenever the content changes, guaranteeing cache safety.
 */
function contentHash(str) {
  return createHash('sha256').update(str).digest('hex').slice(0, 8);
}

/**
 * Wipe stale hashed assets from a previous build matching `prefix-*.ext`.
 * Prevents dist/ accumulating orphan files across rebuilds. Unhashed
 * siblings (e.g. a legacy plain app.js) are left alone.
 */
function cleanHashedAssets(dir, prefix, ext) {
  if (!existsSync(dir)) return;
  const re = new RegExp('^' + prefix + '-[a-f0-9]{8}\\.' + ext + '$');
  for (const name of readdirSync(dir)) {
    if (re.test(name)) {
      try { unlinkSync(`${dir}/${name}`); } catch {}
    }
  }
  // Also sweep legacy unhashed sibling (e.g. pre-D2 plain app.js / films-index.js)
  // left over from a previous build. Safe because the current build no longer
  // emits the unhashed form.
  const legacy = `${dir}/${prefix}.${ext}`;
  if (existsSync(legacy)) {
    try { unlinkSync(legacy); } catch {}
  }
}

const films = JSON.parse(readFileSync('./data/films.json', 'utf-8'));

// ---- Display hygiene (site audit #8). Only what visitors see changes;
// data/films.json is never written by the build.
//  - Exact placeholder values ("N/A", "None", "Unknown", "—") become empty,
//    so templates hide the field instead of printing the placeholder.
//  - Internal research notes (database IDs, disambiguation memos) are
//    stripped from the Curator's Notes shown on film pages.
//  - Curator's Notes that mostly repeat the Background are hidden.
(function sanitizeForDisplay() {
  const PLACEHOLDER = /^\s*(n\/?a|none|unknown|tba|tbd|-|—|–)\s*$/i;
  const PLACEHOLDER_MEMO = /^\s*(n\/?a|none|unknown|tba|tbd)\s*(\(.*\)|[-–—:].*)\s*$/i;
  const fields = ['originalTitle', 'romanizedTitle', 'alternateTitles', 'director', 'studio', 'sourceMaterial', 'keyCredits', 'historicalContext', 'notes', 'synopsis'];
  const INTERNAL = /\b(MAL|AniList|ANN|Kitsu|TMDB|IMDb|Wikidata)\s*(ID)?\s*[:#]\s*\w+|\bNOT the same as\b|\bdisambiguation\b|\bdo not confuse\b/i;
  // Research bookkeeping that the pattern above misses: database IDs and records ("IMDb tt… is on Wikidata (Q…)",
  // "so IMDb is left N/A"), placeholder notes, and references to the research Queue.
  const BOOKKEEPING = /\b(Wikidata|TMDB|IMDb|Letterboxd|Notion|MAL|AniList|Kitsu)\b[^.]*\b(ID|IDs|record|records|entry|entries|item|left (blank|empty|N\/A)|not on|no (match|record|entry|page))\b|\bleft N\/A\b|^N\/A\b|\bQ\d{4,}\b|\btt\d{6,}\b|\bQueue\b|\b(is|was|previously) N\/A\b/i;
  const words = t => new Set(String(t || '').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []);
  for (const f of films) {
    for (const k of fields) if (typeof f[k] === 'string' && PLACEHOLDER.test(f[k])) f[k] = '';
    // A placeholder with a research memo after it ("N/A (co-production)", "Unknown (Studio Gale)",
    // "Unknown - undocumented") is still a placeholder: it leaked into related-film cards.
    for (const k of ['originalTitle', 'romanizedTitle', 'director', 'studio']) if (typeof f[k] === 'string' && PLACEHOLDER_MEMO.test(f[k])) f[k] = '';
    if (typeof f.researchSources === 'string') f.researchSources = f.researchSources.replace(/(^|,\s*)(Queue research notes|Session\s*\d+(\s+(research|validation|review))?)\s*(?=,|$)/gi, '$1').replace(/^,\s*|,\s*$/g, '').replace(/,\s*,/g, ',');
    for (const k of ['historicalContext', 'synopsis']) if (f[k] && /\bQueue\b/.test(f[k])) f[k] = f[k].split(/(?<=[.!?])\s+/).filter(x => !/\bQueue\b/.test(x)).join(' ').trim();
    if (f.notes) {
      // Research-session bookkeeping: "Session 31: <fact>" keeps the fact; "Session 68 validation." and
      // "Converted from studio entry per skill rules." / "Country set to … in review (Session 192)" go.
      const kept = f.notes.split(/(?<=[.!?])\s+/)
        .map(s => s.replace(/^Session\s*\d+\s*[:.–—-]\s*/i, ''))
        .filter(s => s && !/^Session\s*\d+(\s+\w+)?\.?$/i.test(s) && !/\bSession\s*\d+\b|\bper skill rules\b/i.test(s))
        .filter(s => !INTERNAL.test(s) && !BOOKKEEPING.test(s)).join(' ').trim();
      f.notes = kept;
      if (f.notes && f.historicalContext) {
        const a = words(f.notes), b = words(f.historicalContext);
        const overlap = [...a].filter(w => b.has(w)).length / Math.max(1, a.size);
        if (overlap >= 0.7) f.notes = '';   // repeats the Background
      }
    }
  }
})();
const stats = JSON.parse(readFileSync('./data/stats.json', 'utf-8'));

// Hand-curated free-to-watch picks for the homepage. Optional file —
// build proceeds without the panel if it's missing. Schema:
//   { picks: [ { filmId: '...', blurb: '...' }, ... ] }
const featuredPicks = existsSync('./data/featured-picks.json')
  ? JSON.parse(readFileSync('./data/featured-picks.json', 'utf-8'))
  : { picks: [] };

// Per-platform intro / region / tier metadata. Optional — platforms not
// listed here just render without the intro section. See data/platform-meta.json.
const platformMeta = existsSync('./data/platform-meta.json')
  ? JSON.parse(readFileSync('./data/platform-meta.json', 'utf-8'))
  : { platforms: {} };

// Per-country editorial metadata (intro + tradition tagline + era note).
// Optional — countries not listed here render without the hero intro.
// See data/country-meta.json.
const countryMeta = existsSync('./data/country-meta.json')
  ? JSON.parse(readFileSync('./data/country-meta.json', 'utf-8'))
  : { countries: {} };

// Per-decade editorial metadata (tagline + intro + key movements).
// Optional — decades not listed here fall back to the legacy
// `decadeDescriptions` const further down. See data/decade-meta.json.
const decadeMeta = existsSync('./data/decade-meta.json')
  ? JSON.parse(readFileSync('./data/decade-meta.json', 'utf-8'))
  : { decades: {} };

// ===================== DENSITY TIERS =====================
// Single source of truth for "how dense is this taxonomy hub?" — used by
// every .facet-hero consumer (decade, country, platform, director, studio)
// to pick stat-row layout AND hero-stat type size in lockstep. Without
// this const, individual surfaces drift (e.g. decade page 1940s rendered
// a small hero with a full stats row because the breakpoints disagreed).
//
//   thin: < 10 films  → quickstats single line + small hero stat
//   mid:  10-49 films → 2-column stats row + small hero stat
//   full: ≥ 50 films  → 4-column auto-fit stats row + full hero stat
//
// New surfaces should import these and the helpers below; never hard-code
// the boundaries inline.
const DENSITY_TIERS = { thin: 10, mid: 50 };
const densityTier = (count) =>
  count < DENSITY_TIERS.thin ? 'thin'
  : count < DENSITY_TIERS.mid ? 'mid'
  : 'full';
// Returns the value-element class string for a given count. Use in
// .facet-hero-stat-value templates so the hero stat scales fluidly
// across all .facet-hero consumers. The optional baseClass parameter
// is retained for backwards compatibility with the legacy .platform-
// hero-stat-value family (deleted 2026-05-03 in the audit pass; the
// .facet-hero--platform variant now shares the .facet-hero base).
const facetStatClass = (count, baseClass = 'facet-hero-stat-value') =>
  count < DENSITY_TIERS.mid ? `${baseClass} ${baseClass}--small` : baseClass;

// ===== Derived stats computed at build time (not persisted to stats.json) =====
// Platform stats: count of films reachable per streaming platform via their
// embedded watchLinks array. Feeds the sidebar Platform filter + /platforms/ facet.
// A film counts toward a platform if it has at least one visible link (see below).
(function computePlatformStats() {
  const counts = {};
  for (const f of films) {
    const links = Array.isArray(f.watchLinks) ? f.watchLinks : [];
    const seen = new Set();
    for (const l of links) {
      if (!l || !l.platform || !l.url) continue;
      // Same rule as the /platforms/ pages (isVisible): only links shown to
      // visitors count (Verified, or gated Restricted/Unverified).
      if (!['Verified', 'Restricted', 'Unverified'].includes(l.status)) continue;
      if (seen.has(l.platform)) continue;
      seen.add(l.platform);
      counts[l.platform] = (counts[l.platform] || 0) + 1;
    }
  }
  stats.platforms = counts;
  stats.platformsSorted = Object.entries(counts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);
})();

/**
 * Tighten stats.watchable to the honest "actually-Verified" definition.
 *
 * fetch-notion.js computes stats.watchable as "film has any watch-link
 * relationship," which includes Unverified, Dead, Restricted, and Redirect
 * statuses. The site's headline copy and OG metadata claim "verified watch
 * links" — using the loose count makes that assertion factually wrong by
 * a wide margin (1,602 loose vs. 661 actually-verified at last audit).
 *
 * The fix is single-source-of-truth correct: this is the same definition
 * isPlayable() uses for the per-film watch button further down. We just
 * need it aggregated into the stats bucket too.
 *
 * Both numbers are kept:
 *   - stats.watchable             — films with ≥1 Verified link (headline)
 *   - stats.cataloguedWithLeads   — films with ≥1 link of ANY status
 *                                   (legacy meaning, used by the About panel
 *                                   and any "we have leads but haven't
 *                                   verified yet" messaging)
 */
(function tightenWatchableDefinition() {
  // Mirrors the predicates defined further down (WATCHABLE_STATUSES /
  // GATED_STATUSES / payment-tier helpers). Inlined here because those
  // constants are declared after this IIFE runs.
  const isVerified = l => l && l.url && l.status === 'Verified';
  const isGated    = l => l && l.url && (l.status === 'Restricted' || l.status === 'Unverified');
  const FREE = new Set(['FREE','ADS']);
  const PAID = new Set(['SUB','RENT','BUY','DISC']);
  const tierOfLink = l => {
    if (!l || !l.accessType) return null;
    if (FREE.has(l.accessType)) return 'free';
    if (PAID.has(l.accessType)) return 'paid';
    if (l.accessType === 'REGION') return 'region';
    return null;
  };

  let verified = 0;
  let accessible = 0;
  const byPaymentTier = { free: 0, paid: 0, region: 0 };
  for (const f of films) {
    const links = Array.isArray(f.watchLinks) ? f.watchLinks : [];
    if (links.some(isVerified)) verified++;
    const visible = links.filter(l => isVerified(l) || isGated(l));
    if (visible.length > 0) {
      accessible++;
      const tiers = new Set(visible.map(tierOfLink).filter(Boolean));
      if (tiers.has('free')) byPaymentTier.free++;
      else if (tiers.has('paid')) byPaymentTier.paid++;
      else if (tiers.has('region')) byPaymentTier.region++;
    }
  }
  // stats.watchable now means strictly "films with at least one Verified
  // link" — the only number that survives a "click 50 random ones and
  // check" audit. The sidebar filter and About-panel breakdown surface
  // the broader counts so users still see the catalog's full scope.
  stats.cataloguedWithLeads = stats.watchable;  // legacy: any link relation
  stats.accessible = accessible;                // has Verified OR Gated link
  stats.watchable = verified;                   // honest headline
  stats.byPaymentTier = byPaymentTier;          // {free, paid, region}
})();

// Load related data files (may not exist yet)
const studios = existsSync('./data/studios.json') ? JSON.parse(readFileSync('./data/studios.json', 'utf-8')) : [];
const directorsData = existsSync('./data/directors.json') ? JSON.parse(readFileSync('./data/directors.json', 'utf-8')) : [];
const seriesData = existsSync('./data/series.json') ? JSON.parse(readFileSync('./data/series.json', 'utf-8')) : [];
// Display hygiene for entity data (as sanitizeForDisplay does for films): exact placeholders ("N/A" awards or
// native names) become empty, and research-queue memos are cut from series watch orders.
for (const x of [...directorsData, ...studios, ...seriesData]) for (const [k, v] of Object.entries(x)) if (typeof v === 'string' && /^\s*(n\/?a|none|unknown|-|—)\s*$/i.test(v)) x[k] = '';
for (const x of directorsData) if (typeof x.awards === 'string') x.awards = x.awards.replace(/^\s*(n\/?a|none)\s*[—–-]\s*/i, '');   // "N/A — Rising talent…"
// Research memos never reach visitors: a "⚠️ LOW ANIMATION RELEVANCE / Research inconclusive / OVERLAPPING ENTRY …"
// note is cut to the end of the field, and a trailing "(Sources: …)" list moves out of the prose into
// x.sourcesNote (shown as a small sources line), minus fetch notes like "(via search snippet; page blocked…)".
for (const x of [...directorsData, ...studios, ...seriesData]) for (const [k, v] of Object.entries(x)) {
  if (typeof v !== 'string') continue;
  let t = v;
  const warn = t.indexOf('\u26A0');
  if (warn >= 0) t = t.slice(0, warn);
  const src = t.search(/\(Sources?:/i);
  if (src >= 0) {
    let depth = 0, end = src;
    for (; end < t.length; end++) { if (t[end] === '(') depth++; else if (t[end] === ')' && --depth === 0) break; }
    if (!t.slice(end + 1).replace(/[\s.;]/g, '')) {
      const list = t.slice(src + 1, end).replace(/^Sources?:\s*/i, '')
        .replace(/\s*\([^()]*\b(via search|snippet|blocked|automated|summary|not fetched|inaccessible)\b[^()]*\)/gi, '')
        .replace(/\s+/g, ' ').trim();
      if (list && !x.sourcesNote) x.sourcesNote = list;
      t = t.slice(0, src);
    }
  }
  if (t !== v) x[k] = t.replace(/\s+$/, '').replace(/[\s,;:—–-]+$/, '');
}
for (const x of seriesData) if (typeof x.watchOrder === 'string') x.watchOrder = x.watchOrder.replace(/,?\s*in the Queue, not yet in Films/g, '').replace(/\s*\([^)]*\bQueue\b[^)]*\)/g, '');

// Create lookup maps for entities
const studioMap = new Map(studios.map(s => [s.id, s]));
const directorMap = new Map(directorsData.map(d => [d.id, d]));
const seriesMap = new Map(seriesData.map(s => [s.id, s]));
const BUILD_DATE = new Date().toISOString().split('T')[0];
const BUILD_TIMESTAMP = new Date().toISOString();
const SITE_URL = 'https://animationarchive.netlify.app';
// IndexNow key (public by design: search engines fetch /<key>.txt to confirm
// the site owns pings sent by scripts/indexnow.js).
const INDEXNOW_KEY = 'c6a2b272388336cdb1e443b6bb691637';
/** Split a comma/semicolon list on top-level separators only, so
 *  "Wikipedia (Payut Ngaokrachang, Thai animation)" stays one item. */
function splitTopLevel(text) {
  const out = []; let depth = 0, cur = '';
  for (const ch of String(text || '')) {
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    if ((ch === ',' || ch === ';') && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
/** '1 film' / '2 films' (used for every count shown to visitors). */
const plural = (n, word) => `${typeof n === 'number' ? n.toLocaleString() : n} ${Number(String(n).replace(/,/g, '')) === 1 ? word : word + 's'}`;
// Single source of truth for the corrections / contributions intake address.
// Referenced by the About section and any other contact CTAs. Replace
// before public launch — must NOT be a personal address.
const CORRECTIONS_EMAIL = 'corrections@animationarchive.app';

/**
 * Buttondown email signup config.
 *
 * Set BUTTONDOWN_USERNAME to your Buttondown handle (the part of your
 * buttondown.email URL after the slash) to enable the homepage signup
 * form. Until then, the section renders with a placeholder action and a
 * subtle "not yet live" hint so the layout doesn't collapse but the
 * form won't accidentally swallow real signups into nowhere.
 *
 * Setup (10 minutes):
 *   1. Sign up at https://buttondown.email
 *   2. Pick a username (e.g. "global-animation-archive")
 *   3. Replace the placeholder below with that username
 *   4. Rebuild — `npm run deploy`
 */
const BUTTONDOWN_USERNAME = '';  // empty = render placeholder; set to enable
const EMAIL_SIGNUP_ENABLED = Boolean(BUTTONDOWN_USERNAME);

/**
 * Catalog data license. CC-BY-4.0 by default — researcher-friendly,
 * attribution-required, no share-alike obligation on derivatives. The
 * films themselves are owned by their respective rights-holders; this
 * license covers ONLY the catalog metadata (descriptions, classifications,
 * compiled watch links, methodology notes). See dist/license.html for
 * the full text.
 *
 * If you want to switch to CC-BY-SA-4.0 (Wikipedia's license — derivatives
 * must also be BY-SA) or CC0-1.0 (full public domain), set the constants
 * below; the footer + About + /license.html update automatically.
 */
const LICENSE = {
  shortName: 'CC BY 4.0',
  fullName: 'Creative Commons Attribution 4.0 International',
  url: 'https://creativecommons.org/licenses/by/4.0/',
  attribution: 'Global Animation Archive',
};
const FILMS_PER_PAGE = 50;
const FAVICON = `<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🎞️</text></svg>">`;
const OG_IMAGE = `${SITE_URL}/og-image.png`;
// Social preview tags for entity pages: the best poster among the page's films (visible by default,
// highest confidence), else the site card. Directors and series had no og:image at all.
function socialTags({ title, description, url, list = [], fallbackAlt = 'Global Animation Archive' }) {
  const pick = list.filter(f => f.poster && f.poster.file)
    .sort((a, b) => (isHiddenByDefault(a) - isHiddenByDefault(b)) || ((b.confidence || 0) - (a.confidence || 0)) || ((a.year || 9999) - (b.year || 9999)))[0];
  const img = pick ? `${SITE_URL}/posters/${pick.poster.file}` : OG_IMAGE;
  const alt = pick ? `${pick.titleEnglish || 'Film'} poster` : fallbackAlt;
  const dims = pick ? `<meta property="og:image:type" content="image/webp">\n<meta property="og:image:width" content="${POSTER_CARD_W}">\n<meta property="og:image:height" content="${POSTER_CARD_H}">`
    : `<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">`;
  return `<meta property="og:url" content="${url}">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:image" content="${img}">
${dims}
<meta property="og:image:alt" content="${escapeHtml(alt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(String(description || '').slice(0, 200))}">
<meta name="twitter:image" content="${img}">
<meta name="twitter:image:alt" content="${escapeHtml(alt)}">`;
}

/**
 * Self-hosted font block — replaces the Google Fonts <link> on every
 * page template (2026-04-26 perf). Eliminates DNS + CSS round-trip to
 * fonts.googleapis.com and cross-origin font fetches from fonts.gstatic.com.
 *
 * Files live in /fonts/ and ship under the immutable cache header
 * (already configured for /*.woff2 in netlify.toml — see below).
 *
 * Latin subset only (the catalog is ~99% Latin script with romanized
 * CJK/Cyrillic). Variable font binaries are shared across weights:
 * Inter, JetBrains Mono, and Playfair Display each have a single
 * woff2 covering 400/500/600.
 *
 * `font-display: swap` matches the original Google Fonts behavior —
 * fast paint with system fallback, swap to webfont when ready.
 *
 * Critical pair (`Inter` + `Playfair Display`) is preloaded; the rest
 * load on demand. Cuts FCP-blocking font fetch to 2 from 6.
 */
// Round 9 #4: was a constant with absolute /fonts/ paths — broke when the
// site was opened via file:// or served from a non-dist root (Live Server
// at project root, etc). Now a depth-aware function. Pass '' for root-level
// pages (homepage), '../' for sub-pages (films/, countries/, studios/, etc).
// All sub-pages live at exactly one directory below dist/ root.
function fontHead(prefix = '') {
  const p = prefix;
  return `<link rel="preload" href="${p}fonts/source-serif-4.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${p}fonts/playfair-display.woff2" as="font" type="font/woff2" crossorigin>
<style>
@font-face{font-family:'JetBrains Mono';font-style:normal;font-weight:400 600;font-display:swap;src:url('${p}fonts/jetbrains-mono.woff2') format('woff2')}
@font-face{font-family:'Playfair Display';font-style:normal;font-weight:400 600;font-display:swap;src:url('${p}fonts/playfair-display.woff2') format('woff2')}
@font-face{font-family:'Playfair Display';font-style:italic;font-weight:400;font-display:swap;src:url('${p}fonts/playfair-display-italic.woff2') format('woff2')}
@font-face{font-family:'Source Serif 4';font-style:normal;font-weight:400;font-display:swap;src:url('${p}fonts/source-serif-4.woff2') format('woff2')}
@font-face{font-family:'Source Serif 4';font-style:italic;font-weight:400;font-display:swap;src:url('${p}fonts/source-serif-4-italic.woff2') format('woff2')}
</style>`;
}
// Backward-compat shim — old call sites destructure FONT_HEAD as a string.
// Resolves to the homepage variant. Sub-page templates that previously used
// FONT_HEAD must be migrated to fontHead('../') — see migration in the
// per-page edits below.
const FONT_HEAD = fontHead('');

// Per-level scale text used for both the HTML `title` tooltip (mouse hover)
// and the SVG-pip wrapper's aria-label (screen-reader announcement). The
// scale matches the methodology paragraph in /about.html — "Confidence" is
// our editorial signal, not a quality score for the films themselves.
const CONFIDENCE_SCALE = {
  0: 'Confidence: not rated yet',
  1: 'Confidence: 1 of 5 — One source, basic details only',
  2: 'Confidence: 2 of 5 — Two sources; some details unconfirmed',
  3: 'Confidence: 3 of 5 — Three or more sources; title, year and director verified',
  4: 'Confidence: 4 of 5 — Multiple sources; well documented',
  5: 'Confidence: 5 of 5 — Comprehensive; backed by scholarly or archival sources',
};
function confidenceToPips(confidence) {
  const levels = { '★': 1, '★★': 2, '★★★': 3, '★★★★': 4, '★★★★★': 5 };
  const level = levels[confidence] || 0;
  const label = CONFIDENCE_SCALE[level];
  // The wrapper carries both the tooltip (title) and aria-label so it works
  // for sighted users hovering AND screen-reader users tabbing through the
  // table. Inner spans stay aria-hidden to avoid double announcement.
  return `<span class="confidence-pips-inner" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"><span class="filled" aria-hidden="true">${'■'.repeat(level)}</span><span class="empty" aria-hidden="true">${'□'.repeat(5 - level)}</span></span>`;
}

// Complete country code mappings (all 47+ countries)
const countryCodes = {
  'USSR': 'USSR', 'Russia': 'RUS', 'Czechoslovakia': 'CSSR', 'Czech Republic': 'CZE',
  'Poland': 'POL', 'Hungary': 'HUN', 'Yugoslavia': 'YUG', 'Croatia': 'HRV',
  'Serbia': 'SRB', 'Romania': 'ROU', 'East Germany': 'DDR', 'Germany': 'DEU',
  'China': 'CHN', 'Japan': 'JPN', 'USA': 'USA', 'France': 'FRA', 'UK': 'GBR',
  'Canada': 'CAN', 'Italy': 'ITA', 'Australia': 'AUS', 'India': 'IND',
  'Thailand': 'THA', 'Vietnam': 'VNM', 'UAE': 'UAE', 'Cuba': 'CUB',
  'Brazil': 'BRA', 'Belgium': 'BEL', 'Philippines': 'PHL', 'Malaysia': 'MYS',
  'Indonesia': 'IDN', 'South Africa': 'ZAF', 'Egypt': 'EGY', 'Iran': 'IRN',
  'Argentina': 'ARG', 'Mexico': 'MEX', 'South Korea': 'KOR', 'Taiwan': 'TWN',
  'Turkey': 'TUR', 'Nigeria': 'NGA', 'Kenya': 'KEN', 'Zambia': 'ZMB',
  'Saudi Arabia': 'SAU', 'North Korea': 'PRK', 'Spain': 'ESP', 'Netherlands': 'NLD',
  'Sweden': 'SWE', 'Denmark': 'DNK', 'Norway': 'NOR', 'Switzerland': 'CHE',
  'Ireland': 'IRL', 'New Zealand': 'NZL', 'Singapore': 'SGP', 'Israel': 'ISR',
  'Slovakia': 'SVK', 'Bulgaria': 'BGR', 'Ukraine': 'UKR', 'Estonia': 'EST',
  'Latvia': 'LVA', 'Lithuania': 'LTU', 'Georgia': 'GEO', 'Armenia': 'ARM',
  'Chile': 'CHL', 'Colombia': 'COL', 'Peru': 'PER', 'Venezuela': 'VEN',
  'Ecuador': 'ECU', 'Uruguay': 'URY', 'Bolivia': 'BOL', 'Paraguay': 'PRY',
  'Portugal': 'PRT', 'Greece': 'GRC', 'Austria': 'AUT', 'Finland': 'FIN',
  'Iceland': 'ISL', 'Luxembourg': 'LUX', 'Malta': 'MLT', 'Cyprus': 'CYP',
  'Slovenia': 'SVN', 'Bosnia and Herzegovina': 'BIH', 'Montenegro': 'MNE',
  'North Macedonia': 'MKD', 'Albania': 'ALB', 'Moldova': 'MDA', 'Belarus': 'BLR',
  'Azerbaijan': 'AZE', 'Kazakhstan': 'KAZ', 'Uzbekistan': 'UZB', 'Turkmenistan': 'TKM',
  'Tajikistan': 'TJK', 'Kyrgyzstan': 'KGZ', 'Mongolia': 'MNG', 'Myanmar': 'MMR',
  'Cambodia': 'KHM', 'Laos': 'LAO', 'Bangladesh': 'BGD', 'Pakistan': 'PAK',
  'Sri Lanka': 'LKA', 'Nepal': 'NPL', 'Afghanistan': 'AFG', 'Iraq': 'IRQ',
  'Syria': 'SYR', 'Lebanon': 'LBN', 'Jordan': 'JOR', 'Palestine': 'PSE',
  'Kuwait': 'KWT', 'Qatar': 'QAT', 'Bahrain': 'BHR', 'Oman': 'OMN', 'Yemen': 'YEM',
  'Morocco': 'MAR', 'Algeria': 'DZA', 'Tunisia': 'TUN', 'Libya': 'LBY',
  'Sudan': 'SDN', 'Ethiopia': 'ETH', 'Tanzania': 'TZA', 'Uganda': 'UGA',
  'Rwanda': 'RWA', 'Ghana': 'GHA', 'Senegal': 'SEN', 'Ivory Coast': 'CIV',
  'Cameroon': 'CMR', 'DR Congo': 'COD', 'Angola': 'AGO', 'Mozambique': 'MOZ',
  'Zimbabwe': 'ZWE', 'Botswana': 'BWA', 'Namibia': 'NAM', 'Madagascar': 'MDG',
  'Mauritius': 'MUS', 'Jamaica': 'JAM', 'Haiti': 'HTI', 'Dominican Republic': 'DOM',
  'Puerto Rico': 'PRI', 'Trinidad and Tobago': 'TTO', 'Bahamas': 'BHS',
  'Costa Rica': 'CRI', 'Panama': 'PAN', 'Guatemala': 'GTM', 'Honduras': 'HND',
  'El Salvador': 'SLV', 'Nicaragua': 'NIC', 'Hong Kong': 'HKG', 'Macau': 'MAC',
  'Other': 'OTH'
};

function getCountryCode(country) { return countryCodes[country] || country?.substring(0, 3).toUpperCase() || '???'; }

// Round 9 #6: country → BCP-47 language code map for original-title fields.
// Falls back to 'und' (undetermined) for ambiguous/multilingual countries
// (Belgium, Switzerland, Canada, India) where we can't confidently pick one.
// Screen readers use lang attrs to switch voicing — Japanese characters
// announced under lang="ja" sound right; under lang="und" or default English,
// they don't. Conservative map: only countries where one language dominates
// the animation production language.
const countryLangs = {
  'Japan': 'ja', 'China': 'zh', 'Taiwan': 'zh', 'Hong Kong': 'zh', 'Macau': 'zh',
  'South Korea': 'ko', 'North Korea': 'ko',
  'Russia': 'ru', 'USSR': 'ru', 'Belarus': 'ru', 'Ukraine': 'uk',
  'Czech Republic': 'cs', 'Czechoslovakia': 'cs', 'Slovakia': 'sk',
  'Poland': 'pl', 'Hungary': 'hu', 'Romania': 'ro', 'Bulgaria': 'bg',
  'Yugoslavia': 'sh', 'Croatia': 'hr', 'Serbia': 'sr', 'Slovenia': 'sl',
  'Bosnia and Herzegovina': 'bs', 'Montenegro': 'sr', 'North Macedonia': 'mk', 'Albania': 'sq',
  'Greece': 'el', 'Turkey': 'tr', 'Iran': 'fa', 'Israel': 'he',
  'Saudi Arabia': 'ar', 'UAE': 'ar', 'Egypt': 'ar', 'Kuwait': 'ar', 'Qatar': 'ar',
  'Lebanon': 'ar', 'Syria': 'ar', 'Jordan': 'ar', 'Iraq': 'ar', 'Palestine': 'ar',
  'Bahrain': 'ar', 'Oman': 'ar', 'Yemen': 'ar', 'Morocco': 'ar', 'Algeria': 'ar',
  'Tunisia': 'ar', 'Libya': 'ar', 'Sudan': 'ar',
  'Germany': 'de', 'East Germany': 'de', 'Austria': 'de',
  'France': 'fr', 'Italy': 'it', 'Spain': 'es', 'Portugal': 'pt',
  'Netherlands': 'nl', 'Sweden': 'sv', 'Denmark': 'da', 'Norway': 'no',
  'Finland': 'fi', 'Iceland': 'is', 'Estonia': 'et', 'Latvia': 'lv', 'Lithuania': 'lt',
  'Brazil': 'pt', 'Mexico': 'es', 'Argentina': 'es', 'Chile': 'es', 'Colombia': 'es',
  'Peru': 'es', 'Venezuela': 'es', 'Cuba': 'es', 'Ecuador': 'es', 'Uruguay': 'es',
  'Bolivia': 'es', 'Paraguay': 'es', 'Guatemala': 'es', 'Honduras': 'es',
  'El Salvador': 'es', 'Nicaragua': 'es', 'Costa Rica': 'es', 'Panama': 'es',
  'Dominican Republic': 'es', 'Puerto Rico': 'es',
  'Vietnam': 'vi', 'Thailand': 'th', 'Indonesia': 'id', 'Malaysia': 'ms',
  'Philippines': 'fil', 'Cambodia': 'km', 'Laos': 'lo', 'Myanmar': 'my',
  'Mongolia': 'mn', 'Bangladesh': 'bn', 'Pakistan': 'ur', 'Sri Lanka': 'si',
  'Nepal': 'ne', 'Afghanistan': 'fa', 'Armenia': 'hy', 'Georgia': 'ka',
  'Kazakhstan': 'kk', 'Uzbekistan': 'uz', 'Turkmenistan': 'tk', 'Tajikistan': 'tg',
  'Kyrgyzstan': 'ky', 'Azerbaijan': 'az',
  'Ethiopia': 'am', 'Madagascar': 'mg',
  'USA': 'en', 'UK': 'en', 'Australia': 'en', 'New Zealand': 'en', 'Ireland': 'en',
  'Jamaica': 'en', 'Trinidad and Tobago': 'en', 'Bahamas': 'en', 'Singapore': 'en',
  // Multilingual countries default to 'und' (curator can override per-film if needed):
  // Belgium (nl/fr/de), Switzerland (de/fr/it/rm), Canada (en/fr), India (hi+22 others),
  // South Africa (en/af/zu+9), Cameroon (en/fr), Luxembourg, Malta, Cyprus.
};
function getCountryLang(country) { return countryLangs[country] || 'und'; }

// Technique descriptions for technique pages
const techniqueDescriptions = {
  '2D Cel': 'Traditional cel animation drawn frame by frame on transparent sheets',
  '2D Digital': 'Computer-generated 2D animation using digital drawing tools',
  'Stop Motion': 'Frame-by-frame animation of physical objects or puppets',
  'Cutout': 'Animation using flat characters and backgrounds cut from paper or card',
  'Puppet': 'Three-dimensional puppet animation, often with armatures',
  'Clay': 'Stop-motion using malleable clay or plasticine figures',
  'Pixilation': 'Stop-motion technique using live actors as frame-by-frame subjects',
  'Silhouette': 'Animation using backlit black shapes against bright backgrounds',
  'Sand': 'Animation created by manipulating sand on a lightbox',
  'Paint on Glass': 'Slow-drying oil paints manipulated on glass sheets',
  'Pinscreen': 'Animation using thousands of pins pushed through a screen',
  'Rotoscope': 'Animation traced over live-action footage',
  'CGI': 'Three-dimensional computer-generated imagery',
  'Mixed': 'Combination of multiple animation techniques',
  'Experimental': 'Non-traditional or avant-garde animation approaches',
  'Direct on Film': 'Animation drawn or scratched directly onto film stock',
  'Collage': 'Animation using assembled found materials and images',
  'Ink-Wash': 'Traditional East Asian ink wash painting animated frame by frame',
  'Paper Cut': 'Animation using traditional paper cutting techniques',
  'Documentary': 'Animated documentary combining real events with animation'
};

// Decade descriptions for decade pages
const decadeDescriptions = {
  1900: 'The birth of animation — pioneers experiment with motion pictures',
  1910: 'Early animation studios emerge, theatrical shorts gain popularity',
  1920: 'Silent era golden age — Felix the Cat, Fleischer Studios rise',
  1930: 'Sound transforms animation — Disney dominates, Snow White debuts',
  1940: 'Wartime propaganda and postwar experimentation across the globe',
  1950: 'Television reshapes the industry, UPA modernism, anime beginnings',
  1960: 'Artistic renaissance — Zagreb School, NFB, auteur animation flourishes',
  1970: 'Independent animation grows, Eastern European masters peak',
  1980: 'Anime goes global, MTV generation, early CGI experiments',
  1990: 'Digital revolution begins, Pixar emerges, anime mainstream breakthrough',
  2000: '3D CGI dominates mainstream, indie animation thrives online',
  2010: 'Streaming era, global co-productions, diverse voices emerge',
  2020: 'Pandemic production shifts, AI tools debut, hybrid techniques'
};

function escapeHtml(str) { if (!str) return ''; if (Array.isArray(str)) str = str.join(', '); if (typeof str !== 'string') str = String(str); return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
// Slugs transliterate accented letters (Švankmajer → svankmajer) instead of
// dropping them (site audit #17). Every slug that differs from the old
// letter-dropping form is recorded so build() can emit 301 redirects.
const legacySlug = str => (str || 'untitled').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
const translit = str => String(str || 'untitled').normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/ß/g, 'ss').replace(/[æÆ]/g, 'ae').replace(/[œŒ]/g, 'oe').replace(/[øØ]/g, 'o').replace(/[łŁ]/g, 'l').replace(/[đĐ]/g, 'd').replace(/[þÞ]/g, 'th');
const slugChanges = new Map();
function slugify(str) {
  const s = legacySlug(translit(str));
  const old = legacySlug(str);
  if (old !== s && old) slugChanges.set(old, s);
  return s;
}
// Facet links only when the facet page exists: countries and techniques get pages only when a film has them,
// so a director's nationality or a studio's notable technique can name one with no page (that was a 404).
const NATION_ALIASES = { Japanese: 'Japan', American: 'USA', British: 'UK', French: 'France', Russian: 'Russia', Chinese: 'China', Canadian: 'Canada' };
const normCountry = c => NATION_ALIASES[c] || c;
const COUNTRY_PAGES = new Set(films.map(f => f.country).filter(Boolean));
const TECHNIQUE_PAGES = new Set(films.flatMap(f => f.technique || []));
function countryLink(c, cls = 'entity-meta-link', base = '../') {
  const n = normCountry(c);
  return COUNTRY_PAGES.has(n) ? `<a href="${base}countries/${slugify(n)}.html" class="${cls}">${escapeHtml(n)}</a>` : `<span class="${cls} is-static">${escapeHtml(n)}</span>`;
}
function techniqueLink(t, cls = 'meta-tag', base = '../') {
  return TECHNIQUE_PAGES.has(t) ? `<a href="${base}techniques/${slugify(t)}.html" class="${cls}">${escapeHtml(t)}</a>` : `<span class="${cls} is-static">${escapeHtml(t)}</span>`;
}
// Helper to filter out N/A values from URLs
function getValidUrl(url) { return (url && url !== 'N/A' && url.toLowerCase() !== 'n/a' && url.startsWith('http')) ? url : null; }
function getFilmUrl(film, basePath = '') { return `${basePath}films/${slugify(film.titleEnglish)}-${film.id.slice(0,8)}.html`; }

// ---- Poster cards (see scripts/lib/poster-card.js, fetch-notion.js) ----
// Every film's artwork is pre-rendered into a standard 2:3 WebP card
// (480x720; non-poster art is fitted over a blurred copy of itself), so
// pages only ever lay out one shape.
const POSTER_CARD_W = 480;
const POSTER_CARD_H = 720;
const POSTER_SHOWCASE_LIMIT = 24;
const POSTER_CREDIT = { tmdb: 'Poster: TMDB', wikipedia: 'Image: Wikipedia' };

// The card <img>, inside a frame painted with the image's dominant colour so
// the layout is stable and tinted while the image loads.
function posterFrame(film, basePath = '', { lazy = true } = {}) {
  const p = film.poster;
  return `<span class="poster-frame" style="background-color:${p.color || '#2b2a28'}"><img src="${basePath}posters/${p.file}" alt="${escapeHtml(film.titleEnglish || 'Untitled')} poster" width="${POSTER_CARD_W}" height="${POSTER_CARD_H}"${lazy ? ' loading="lazy"' : ''} decoding="async"></span>`;
}

// Small 2:3 poster for lists, grids and cards. Uses the 240px thumbnail
// (generated at build time, see buildPosterThumbs) with the full card as the
// 2x source. Films without art get a lettered placeholder of the same shape,
// so every list keeps one rhythm. alt is empty because the title is always
// rendered next to it; the image would only repeat it to screen readers.
const POSTER_THUMB_W = 240;
const POSTER_THUMB_H = 360;
function posterThumb(film, basePath = '', { sizes = '48px', label = 'initial' } = {}) {
  const p = film.poster;
  if (!p || !p.file) {
    const title = film.titleEnglish || 'Untitled';
    const text = label === 'title' ? title : (title.replace(/^(the|a|an)\s+/i, '').trim()[0] || '?');
    return `<span class="poster-frame poster-empty poster-empty--${label}" aria-hidden="true"><span>${escapeHtml(text)}</span></span>`;
  }
  return `<span class="poster-frame" style="background-color:${p.color || '#2b2a28'}"><img src="${basePath}posters/thumbs/${p.file}" srcset="${basePath}posters/thumbs/${p.file} ${POSTER_THUMB_W}w, ${basePath}posters/${p.file} ${POSTER_CARD_W}w" sizes="${sizes}" alt="" width="${POSTER_THUMB_W}" height="${POSTER_THUMB_H}" loading="lazy" decoding="async"></span>`;
}

// Catalog grid card (homepage grid view). Mirrors renderCard() in generateJS.
function renderCatalogCard(film, basePath = '') {
  const link = getBestWatchLink(film);
  const badge = link && isWatchable(link) ? '<span class="poster-badge" aria-label="Watchable">▶</span>' : '';
  return `<a class="poster-card catalog-card" href="${getFilmUrl(film, basePath)}">${posterThumb(film, basePath, { sizes: '(max-width:768px) 30vw, 170px', label: 'title' })}${badge}<span class="poster-title">${escapeHtml(film.titleEnglish || 'Untitled')}</span><span class="poster-year">${film.year || '—'} · ${getCountryCode(film.country)}</span></a>`;
}

// A row of up to `limit` posters for facet and entity heroes: highest
// confidence first, then newest. Returns '' when fewer than 3 films have art.
// Titles the default view hides (K1: unreleased, mainstream US/JP TV) rank last, so they
// only fill the strip on pages that have little else (a US TV studio, say).
function posterStrip(entityFilms, basePath = '../', limit = 8) {
  const conf = f => (f.confidence || '').length;
  const outside = f => (f.country !== 'USA' && f.country !== 'Japan' ? 1 : 0);   // as recommendScore()
  const ranked = entityFilms.filter(f => f.poster && f.poster.file)
    .sort((a, b) => (isHiddenByDefault(a) - isHiddenByDefault(b)) || conf(b) - conf(a) || (outside(b) - outside(a)) || (b.year || 0) - (a.year || 0));
  if (ranked.length < 3) return '';
  // Round-robin across decades so a long history isn't all recent titles:
  // the best film of each decade first, then the next best, and so on.
  // Within a single decade (a decade page, a short-lived studio) spread across years instead.
  const oneDecade = new Set(ranked.map(f => f.year ? Math.floor(f.year / 10) : -1)).size === 1;
  const byDecade = new Map();
  for (const f of ranked) {
    const d = f.year ? (oneDecade ? f.year : Math.floor(f.year / 10)) : -1;
    if (!byDecade.has(d)) byDecade.set(d, []);
    byDecade.get(d).push(f);
  }
  let buckets = [...byDecade.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list);
  // More periods than slots: take evenly spaced ones so the strip runs from the earliest to the latest.
  if (buckets.length > limit) buckets = Array.from({ length: limit }, (_, i) => buckets[Math.round(i * (buckets.length - 1) / (limit - 1))]);
  const picked = [];
  for (let round = 0; picked.length < limit && buckets.some(b => b.length > round); round++) {
    for (const b of buckets) if (b[round] && picked.length < limit) picked.push(b[round]);
  }
  const withArt = picked.sort((a, b) => (a.year || 0) - (b.year || 0));
  return `<div class="poster-strip" aria-label="Featured posters">${withArt.map(f => `<a class="poster-strip-item" href="${getFilmUrl(f, basePath)}" title="${escapeHtml(`${f.titleEnglish || 'Untitled'}${f.year ? ` (${f.year})` : ''}`)}">${posterThumb(f, basePath, { sizes: '110px' })}<span class="visually-hidden">${escapeHtml(f.titleEnglish || 'Untitled')}</span></a>`).join('')}</div>`;
}

// K1 (site audit, decided 2026-11-27): unreleased titles and mainstream
// US/Japanese TV stay in the catalog but are hidden from the default
// homepage view, the counts it shows, and the default sort. A "Show
// everything" filter brings them back; search always covers everything.
const THIS_YEAR = new Date().getFullYear();
// Table cells and the credits line show the runtime without its research memo ("~22 min/ep (13 episodes S1…)",
// "Unknown (no running time recorded…)"); the film page's data panel keeps the full value.
function shortRuntime(r){var s=String(r||'').trim();if(!s)return '';if(/^unknown/i.test(s))return /lost/i.test(s)?'Lost':'';if(/^(tba|tbd)/i.test(s))return 'TBA';var i=s.search(/ ?[(;]/);return i>0?s.slice(0,i).trim():s;}
function isUnreleased(f) { return (f.year || 0) > THIS_YEAR || /\b(TBA|unreleased|upcoming|in production)\b/i.test(f.runtime || ''); }
function isMainstreamTV(f) { return f.format === 'Series' && (f.country === 'USA' || f.country === 'Japan'); }
function isHiddenByDefault(f) { return isUnreleased(f) || isMainstreamTV(f); }
// Default "Recommended" order: verified-watchable first, then confidence,
// then work from outside the two dominant industries. Mirrors recScore() in generateJS.
function recommendScore(f) {
  const link = getBestWatchLink(f);
  return (link ? (isWatchable(link) ? 3 : 1) : 0) + String(f.confidence || '').length + (f.country !== 'USA' && f.country !== 'Japan' ? 1 : 0);
}

// Homepage: the most recently added films that have artwork.
function generatePosterShowcase(list) {
  const withArt = list.filter(f => f.poster && f.poster.file && !isHiddenByDefault(f));
  if (withArt.length === 0) return '';
  const items = [...withArt]
    .sort((a, b) => (b.dateAdded || '').localeCompare(a.dateAdded || '') || (b.year || 0) - (a.year || 0))
    .slice(0, POSTER_SHOWCASE_LIMIT);
  const cards = items.map(f => `<a class="poster-card" href="${getFilmUrl(f)}">${posterFrame(f)}<span class="poster-title">${escapeHtml(f.titleEnglish || 'Untitled')}</span><span class="poster-year">${f.year || ''}</span></a>`).join('');
  return `
    <section class="poster-showcase" aria-labelledby="poster-showcase-h">
      <div class="content-header"><div><h2 class="content-title" id="poster-showcase-h">Recently Added</h2><span class="content-meta">${withArt.length.toLocaleString()} films with artwork</span></div></div>
      <div class="poster-grid">${cards}</div>
    </section>`;
}
// K2 (site audit): the Recently Added wall is replaced by three rows built
// from the archive's own data, in the top section's voice. All rows skip
// entries hidden by default (K1) and need poster art. Rows 2–3 rotate
// weekly (seeded by ISO week) so the homepage changes without curation.
const REGIONS = [
  { name: 'Eastern Europe', countries: ['USSR', 'Russia', 'Czechoslovakia', 'Czech Republic', 'Poland', 'Hungary', 'Yugoslavia', 'Croatia', 'Serbia', 'Montenegro', 'Bulgaria', 'Romania', 'Estonia', 'Latvia', 'East Germany'] },
  { name: 'Latin America', countries: ['Argentina', 'Brazil', 'Chile', 'Colombia', 'Cuba', 'Mexico'] },
  { name: 'Africa & the Middle East', countries: ['Egypt', 'Kenya', 'Nigeria', 'South Africa', 'Zambia', 'Iran', 'Israel', 'Saudi Arabia', 'Turkey', 'UAE'] },
  { name: 'South & Southeast Asia', countries: ['India', 'Indonesia', 'Malaysia', 'Philippines', 'Singapore', 'Thailand', 'Vietnam'] },
];
function isoWeekSeed() { const d = new Date(); const onejan = new Date(d.getFullYear(), 0, 1); return d.getFullYear() * 100 + Math.ceil(((d - onejan) / 86400000 + onejan.getDay() + 1) / 7); }
function weeklyShuffle(list, salt) { return seededShuffle(list, hashString(`${isoWeekSeed()}:${salt}`)); }
const conf = f => String(f.confidence || '').length;
function posterRow(id, title, dek, items, moreHref, moreLabel) {
  if (items.length < 3) return '';
  const cards = items.map(f => `<a class="poster-card" href="${getFilmUrl(f)}">${posterThumb(f, '', { sizes: '(max-width:768px) 30vw, 160px' })}<span class="poster-title">${escapeHtml(f.titleEnglish || 'Untitled')}</span><span class="poster-year">${f.year || ''} · ${getCountryCode(f.country)}</span></a>`).join('');
  return `<div class="home-row" aria-labelledby="${id}"><div class="home-row-head"><h3 class="home-row-title" id="${id}">${title}</h3><p class="home-row-dek">${dek}</p>${moreHref ? `<a class="home-row-more" href="${moreHref}">${moreLabel} →</a>` : ''}</div><div class="poster-grid home-row-grid">${cards}</div></div>`;
}
function generateHomeRows(list) {
  const pool = list.filter(f => f.poster && f.poster.file && !isHiddenByDefault(f));
  const used = new Set();
  // 1. Free to watch now, from everywhere: verified free links, round-robin by country.
  const free = pool.filter(f => (f.watchLinks || []).some(l => l && l.url && isWatchable(l) && (l.accessType === 'FREE' || l.accessType === 'ADS')));
  const byCountry = new Map();
  for (const f of weeklyShuffle(free, 'free').sort((a, b) => conf(b) - conf(a))) byCountry.set(f.country, [...(byCountry.get(f.country) || []), f]);
  const freeRow = []; const queues = [...byCountry.values()];
  for (let r = 0; freeRow.length < 12 && queues.some(q => q.length > r); r++) for (const q of queues) if (q[r] && freeRow.length < 12) freeRow.push(q[r]);
  freeRow.forEach(f => used.add(f.id));
  // 2. Underseen: well-documented work from outside the US and Japan.
  const under = weeklyShuffle(pool.filter(f => !used.has(f.id) && f.country !== 'USA' && f.country !== 'Japan' && conf(f) >= 4), 'under').slice(0, 12);
  under.forEach(f => used.add(f.id));
  // 3. By region.
  const regionRows = REGIONS.map((r, i) => {
    const items = weeklyShuffle(pool.filter(f => !used.has(f.id) && r.countries.includes(f.country)), r.name).sort((a, b) => conf(b) - conf(a)).slice(0, 6);
    items.forEach(f => used.add(f.id));
    return posterRow(`home-region-${i}`, r.name, `${pool.filter(f => r.countries.includes(f.country)).length} films from ${r.countries.filter(c => pool.some(f => f.country === c)).length} countries`, items, 'countries/', 'All countries');
  }).join('');
  return `
    <section class="poster-showcase home-rows" aria-label="Featured from the collection">
      ${posterRow('home-free', 'Free to watch now, from everywhere', 'Verified free links, one country at a time.', freeRow, null, '')}
      ${posterRow('home-under', 'Underseen', 'Well-documented work from beyond the two biggest industries. Changes weekly.', under, null, '')}
      <h2 class="home-rows-region-title">By region</h2>
      ${regionRows}
    </section>`;
}

function getFilmFilename(film) { return `${slugify(film.titleEnglish)}-${film.id.slice(0,8)}.html`; }
function getStudioUrl(studio, basePath = '') { return `${basePath}studios/${slugify(studio.name)}-${studio.id.slice(0,8)}.html`; }
function getDirectorUrl(director, basePath = '') { return `${basePath}directors/${slugify(director.name)}-${director.id.slice(0,8)}.html`; }
function getSeriesUrl(series, basePath = '') { return `${basePath}series/${slugify(series.name)}-${series.id.slice(0,8)}.html`; }

// Format watch order text into proper HTML list
function formatWatchOrder(text) {
  if (!text) return '';
  const lines = text.split('\n').filter(l => l.trim());
  const items = [];
  let isNumbered = false;
  let hasBullets = false;

  for (const line of lines) {
    const trimmed = line.trim();
    // Check for numbered items (1. or 1) format)
    if (/^\d+[\.\)]\s/.test(trimmed)) {
      isNumbered = true;
      items.push({ type: 'item', text: trimmed.replace(/^\d+[\.\)]\s*/, '') });
    }
    // Check for bullet items (- or • format)
    else if (/^[-•]\s/.test(trimmed)) {
      hasBullets = true;
      items.push({ type: 'item', text: trimmed.replace(/^[-•]\s*/, '') });
    }
    // Otherwise it's a header/note
    else if (items.length === 0 || trimmed.endsWith(':')) {
      items.push({ type: 'header', text: trimmed });
    } else {
      items.push({ type: 'text', text: trimmed });
    }
  }

  // Build HTML
  let html = '';
  let inList = false;
  const listTag = isNumbered ? 'ol' : 'ul';

  for (const item of items) {
    if (item.type === 'item') {
      if (!inList) { html += `<${listTag} class="watch-order-list">`; inList = true; }
      html += `<li>${escapeHtml(item.text)}</li>`;
    } else {
      if (inList) { html += `</${listTag}>`; inList = false; }
      if (item.type === 'header') {
        html += `<p class="watch-order-header">${escapeHtml(item.text)}</p>`;
      } else {
        html += `<p>${escapeHtml(item.text)}</p>`;
      }
    }
  }
  if (inList) html += `</${listTag}>`;

  return html || escapeHtml(text).replace(/\n/g, '<br>');
}

// Breadcrumb generator
function generateBreadcrumb(items, basePath = '../') {
  // items: [{label, url}, {label, url}, {label}] - last item has no url (current page)
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    "itemListElement": items.map((item, i) => ({
      "@type": "ListItem",
      "position": i + 1,
      "name": item.label,
      ...(item.url ? { "item": `${SITE_URL}/${item.url}` } : {})
    }))
  };

  return `<nav class="breadcrumb" aria-label="Breadcrumb">
    <ol class="breadcrumb-list">
      ${items.map((item, i) => `<li class="breadcrumb-item">${item.url ? `<a href="${basePath}${item.url}">${escapeHtml(item.label)}</a>` : `<span aria-current="page">${escapeHtml(item.label)}</span>`}${i < items.length - 1 ? '<span class="breadcrumb-sep">›</span>' : ''}</li>`).join('')}
    </ol>
  </nav>
  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`;
}

// Create lookup maps by name for fallback matching
const studiosByName = new Map();
studios.forEach(s => {
  if (s.name) studiosByName.set(s.name.toLowerCase().trim(), s);
});
const directorsByName = new Map();
directorsData.forEach(d => {
  if (d.name) directorsByName.set(d.name.toLowerCase().trim(), d);
});

// Director credits: the free-text Director field mixes names with notes ("Jean Chalopin (creator)",
// "A; B", "Brothers Quay (Stephen Quay, Timothy Quay)"). Split only outside brackets, drop the notes,
// and match names to Directors pages ignoring accents, ō/ou spellings and name order.
// These are plain functions so the client script can reuse their source verbatim.
function splitCredits(s) {
  const out = []; let depth = 0, cur = '';
  for (const ch of String(s || '').replace(/&amp;/g, '&')) {
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    if (depth === 0 && (ch === ',' || ch === ';')) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  const names = [];
  for (const part of out) {
    const clean = part.replace(/\s*[(\[][^)\]]*([)\]]|$)/g, '').replace(/[)\]]+/g, '').replace(/\s+/g, ' ').trim();
    for (const n of clean.split(/\s+(?:&|and)\s+/)) {
      const t = n.trim();
      if (t.length > 1 && !/^(various\b.*|unknown|uncredited|anonymous|n\/?a|none|tba|tbd)$/i.test(t)) names.push(t);
    }
  }
  return names;
}
function nameKey(s) {
  return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[’'`.]/g, '').replace(/-/g, ' ').replace(/ou/g, 'o').replace(/oo/g, 'o').replace(/uu/g, 'u')
    .split(/\s+/).filter(Boolean).sort().join(' ');
}
const directorsByKey = new Map();
directorsData.forEach(d => { const k = nameKey(d.name); if (k && !directorsByKey.has(k)) directorsByKey.set(k, d); });
// Does a film credit this director (relation or text credit), ignoring spelling variants?
const directorKeyCache = new WeakMap();
function filmDirectorKeys(f) {
  let ks = directorKeyCache.get(f);
  if (!ks) {
    ks = new Set([...(f.directorEntities || []).map(d => nameKey(d.name)), ...splitCredits(f.director).map(nameKey)]);
    directorKeyCache.set(f, ks);
  }
  return ks;
}
const textDirectorIds = new WeakMap();
function filmTextDirectorIds(f) {
  let ids = textDirectorIds.get(f);
  if (!ids) { ids = new Set(splitCredits(f.director).map(resolveDirector).filter(Boolean).map(d => d.id)); textDirectorIds.set(f, ids); }
  return ids;
}
const nameKeyMemo = new Map();
function nameKeyCached(n) { let k = nameKeyMemo.get(n); if (k === undefined) { k = nameKey(n); nameKeyMemo.set(n, k); } return k; }
function filmHasDirector(f, name) {
  return filmDirectorKeys(f).has(nameKeyCached(name));
}
function resolveDirector(name) {
  return directorsByName.get(String(name).toLowerCase().trim()) || directorsByKey.get(nameKey(name)) || null;
}
// Studio credits: same idea, but studio names keep "and" and unspaced "/" (Halas and Batchelor,
// Rankin/Bass). Splits on , ; and spaced " / "; drops " — description" tails and bracketed notes
// such as "(Indo-French-German co-production)" for display and matching.
function splitStudioCredits(s) {
  const out = []; let depth = 0, cur = '';
  const src = String(s || '').replace(/&amp;/g, '&').replace(/\s+\/\s+/g, ';');
  for (const ch of src) {
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    if (depth === 0 && (ch === ',' || ch === ';')) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map(x => x.replace(/\s+[—–]\s.*$/, '').replace(/\s*[(\[][^)\]]*([)\]]|$)/g, '').replace(/[)\]]+/g, '').replace(/\s+/g, ' ').trim())
    .filter(t => t.length > 1 && !/^(various|unknown|independent|self-produced|n\/?a|none|tba|tbd)$/i.test(t));
}
const studiosByKey = new Map();
studios.forEach(st => { const k = nameKey(st.name); if (k && !studiosByKey.has(k)) studiosByKey.set(k, st); });
function resolveStudio(name) {
  return studiosByName.get(String(name).toLowerCase().trim()) || studiosByKey.get(nameKey(name)) || null;
}
// [{ name, studio }] for a film: relations first, else the parsed text field.
function studioCredits(film) {
  if (film.studioEntities && film.studioEntities.length) return film.studioEntities.map(e => ({ name: e.name, studio: studioMap.get(e.id) || null }));
  const raw = String(film.studio || '');
  const whole = studiosByName.get(raw.toLowerCase().trim());
  if (whole) return [{ name: raw.trim(), studio: whole }];
  return splitStudioCredits(raw).map(n => { const st = resolveStudio(n); return { name: st ? st.name : n, studio: st }; });
}
// Studio ids each film credits in its text field (parsed once per film).
const textStudioIds = new WeakMap();
function filmTextStudioIds(f) {
  let ids = textStudioIds.get(f);
  if (!ids) {
    ids = new Set(f.studio ? studioCredits(Object.assign({}, f, { studioEntities: null })).filter(c => c.studio).map(c => c.studio.id) : []);
    textStudioIds.set(f, ids);
  }
  return ids;
}
function filmMatchesStudio(f, studio) {
  if (f.studioEntities && f.studioEntities.some(e => e.id === studio.id)) return true;
  return filmTextStudioIds(f).has(studio.id);
}

// Helper to get linked studio HTML (uses entities, falls back to name matching, then plain text)
function getStudioLink(film, basePath = '') {
  // First try entity relations
  if (film.studioEntities && film.studioEntities.length > 0) {
    return film.studioEntities.map(s => {
      const studio = studioMap.get(s.id);
      if (studio) {
        return `<a href="${basePath}${getStudioUrl(studio)}">${escapeHtml(s.name)}</a>`;
      }
      return escapeHtml(s.name);
    }).join(', ');
  }
  // Fall back to text field with name matching
  if (film.studio) {
    return studioCredits(film).map(c => c.studio
      ? `<a href="${basePath}${getStudioUrl(c.studio)}">${escapeHtml(c.name)}</a>`
      : escapeHtml(c.name)).join(', ');
  }
  return '';
}

// Helper to get linked director HTML (uses entities, falls back to name matching, then plain text)
function getDirectorLink(film, basePath = '') {
  // First try entity relations
  if (film.directorEntities && film.directorEntities.length > 0) {
    return film.directorEntities.map(d => {
      const director = directorMap.get(d.id);
      if (director) {
        return `<a href="${basePath}${getDirectorUrl(director)}">${escapeHtml(d.name)}</a>`;
      }
      return escapeHtml(d.name);
    }).join(', ');
  }
  // Fall back to text field with name matching (handle comma-separated directors)
  if (film.director) {
    const directorNames = splitCredits(film.director);
    return directorNames.map(name => {
      const matchedDirector = resolveDirector(name);
      if (matchedDirector) {
        return `<a href="${basePath}${getDirectorUrl(matchedDirector)}">${escapeHtml(name)}</a>`;
      }
      return escapeHtml(name);
    }).join(', ');
  }
  return '';
}

// Generate sortable table headers and script for entity pages
function generateEntityTableSort() {
  return `<script>
(function(){
  const table=document.querySelector('.film-table');
  if(!table)return;
  const tbody=table.querySelector('tbody');
  const headers=table.querySelectorAll('th.sortable');
  let sortCol='year',sortDir='asc';

  function getVal(row,col){
    if(col==='year'){const t=row.querySelector('.table-year');return t?parseInt(t.textContent)||0:0;}
    if(col==='title'){const t=row.querySelector('.table-title');return t?t.textContent.toLowerCase():'';}
    return '';
  }

  function sortTable(){
    const rows=[...tbody.querySelectorAll('tr')];
    rows.sort((a,b)=>{
      const av=getVal(a,sortCol),bv=getVal(b,sortCol);
      let cmp=typeof av==='number'?av-bv:av.localeCompare(bv);
      return sortDir==='desc'?-cmp:cmp;
    });
    rows.forEach(r=>tbody.appendChild(r));
    headers.forEach(h=>{
      const ind=h.querySelector('.sort-indicator');
      if(h.dataset.col===sortCol){
        h.classList.add('active');
        if(ind)ind.textContent=sortDir==='asc'?'▲':'▼';
        h.setAttribute('aria-sort',sortDir==='asc'?'ascending':'descending');
      }else{
        h.classList.remove('active');
        if(ind)ind.textContent='⇅';
        h.setAttribute('aria-sort','none');
      }
    });
  }

  headers.forEach(h=>{
    const handle=()=>{
      const col=h.dataset.col;
      if(sortCol===col){sortDir=sortDir==='asc'?'desc':'asc';}
      else{sortCol=col;sortDir=col==='year'?'asc':'asc';}
      sortTable();
    };
    h.addEventListener('click',handle);
    h.addEventListener('keydown',(e)=>{
      if(e.key==='Enter'||e.key===' '){e.preventDefault();handle();}
    });
  });
  sortTable();
})();
</script>`;
}

// Watch Links — uses structured arrays from fetch-watch-links.js via Watch Links (Linked) relation

/**
 * Notion 'Link Status' vocabulary, partitioned by what the UI should do.
 * Source of truth: collection://081a1b55-8709-423d-8320-fb977b9819e0
 * (confirmed live 2026-04-25). See scripts/lib/platform-trust.js.
 *
 *   WATCHABLE_STATUSES — render the primary "▶ WATCH" CTA. The link is
 *     verified live and (we believe) playable for any user clicking through.
 *
 *   GATED_STATUSES     — render a secondary "🔒 OPEN" CTA. URL resolves but
 *     requires login, region, or paid subscription. Still useful to users
 *     who have an account; honest about the gating.
 *
 *   HIDDEN_STATUSES    — never surface. Either confirmed broken or
 *     confirmed-not-in-catalog.
 *
 * Legacy 'Unverified' is treated as gated (not watchable) so the validator
 * has no incentive to leave entries in that intermediate state.
 */
const WATCHABLE_STATUSES = new Set(['Verified']);
const GATED_STATUSES     = new Set(['Restricted', 'Unverified']);
const HIDDEN_STATUSES    = new Set(['Broken', 'Unavailable', 'Dead', 'Redirect']);

function isWatchable(link) {
  return Boolean(link && link.url && WATCHABLE_STATUSES.has(link.status));
}
function isGated(link) {
  return Boolean(link && link.url && GATED_STATUSES.has(link.status));
}

/**
 * Notion 'Access Type' vocabulary, mapped onto user-facing payment tiers.
 *   FREE / ADS               → 'free'   — no payment to watch
 *   SUB / RENT / BUY / DISC  → 'paid'   — subscription or per-title fee
 *   REGION                   → 'region' — geo-locked, can't tell free/paid
 *
 * Per-link tier; the per-film aggregate (paymentTierForFilm) prefers
 * 'free' when any visible link is free — the "you can watch this without
 * paying anything" claim is the most useful filter for users browsing.
 */
const FREE_ACCESS_TYPES = new Set(['FREE', 'ADS']);
const PAID_ACCESS_TYPES = new Set(['SUB', 'RENT', 'BUY', 'DISC']);

function paymentTierForLink(link) {
  if (!link || !link.accessType) return null;
  if (FREE_ACCESS_TYPES.has(link.accessType)) return 'free';
  if (PAID_ACCESS_TYPES.has(link.accessType)) return 'paid';
  if (link.accessType === 'REGION') return 'region';
  return null;
}

/**
 * Aggregate payment tier for a film. Considers only visible (Watchable
 * or Gated) links. Returns 'free' if ANY visible link is free, 'paid' if
 * the only visible options require payment, 'region' if all are region-
 * locked, or null if the film has no visible links / no tier signal.
 */
function paymentTierForFilm(film) {
  if (!Array.isArray(film.watchLinks)) return null;
  const visible = film.watchLinks.filter(l => l && l.url && (isWatchable(l) || isGated(l)));
  if (visible.length === 0) return null;
  const tiers = new Set(visible.map(paymentTierForLink).filter(Boolean));
  if (tiers.has('free')) return 'free';
  if (tiers.has('paid')) return 'paid';
  if (tiers.has('region')) return 'region';
  return null;
}

function isVisible(link) {
  return isWatchable(link) || isGated(link);
}

/**
 * Check if a film has any visible (watchable OR gated) watch links.
 */
function hasWatchLinks(film) {
  if (!Array.isArray(film.watchLinks) || film.watchLinks.length === 0) return false;
  return film.watchLinks.some(isVisible);
}

/**
 * Pick the best watch link for a film. Preference order:
 *   1. First Watchable link (verified live).
 *   2. First Gated link (works if user has access).
 *   3. null.
 *
 * Returns the full link object — callers decide which fields to read.
 */
function getBestWatchLink(film) {
  if (!Array.isArray(film.watchLinks) || film.watchLinks.length === 0) return null;
  return film.watchLinks.find(isWatchable)
      || film.watchLinks.find(isGated)
      || null;
}

/**
 * Backwards-compat: most callers just want a URL string.
 * New callers that need to know whether the link is gated (to render a
 * lock icon / "Sign In" CTA) should use getBestWatchLink() directly.
 */
function getWatchUrl(film) {
  const link = getBestWatchLink(film);
  return link ? link.url : null;
}

/**
 * Watchable status semantics — disambiguating "playable" vs "surfacable".
 *
 *   isPlayable(film)   — at least one Watchable (Verified) link.
 *                        Use for stat counters that count "films a user
 *                        can stream right now without auth/region/sub".
 *
 *   isAccessible(film) — at least one Watchable OR Gated link.
 *                        Use for stat counters and filters that count
 *                        "films we can surface a button for at all".
 *
 * Until 2026-04-25 these were conflated in `hasWatchLinks(film)`, which
 * returned the Accessible-set semantic but was named ambiguously and
 * called from contexts that meant either thing. New code should pick
 * one explicitly. `hasWatchLinks` retained as alias for `isAccessible`
 * since most call sites mean "should we render a button at all".
 */
function isPlayable(film) {
  if (!Array.isArray(film.watchLinks) || film.watchLinks.length === 0) return false;
  return film.watchLinks.some(isWatchable);
}
function isAccessible(film) {
  return hasWatchLinks(film);  // alias — same semantics
}

/**
 * Single source of truth for the watch-cell rendering used in every
 * film table (homepage + country / decade / studio / director / series
 * pages). Centralizing this killed a class of drift bugs where each
 * page template had its own hand-typed copy of the watch-cell HTML
 * and only some of them were updated when the gated-status partition
 * shipped (2026-04-25 cross-page consistency audit).
 *
 * Variants:
 *   compact: false (default) — full "▶ WATCH" / "🔒 PLATFORM" with
 *            optional EN-subs badge. Used in main collection table.
 *   compact: true            — tight cell with only "▶" or lock icon.
 *            Used in entity-page tables (Studio / Director / Series)
 *            where width is tighter and the page context already tells
 *            the user what they're browsing.
 *
 * Returns the inner HTML for the <td class="watch-cell"> contents.
 * Callers wrap it in the <td> themselves.
 */
/**
 * Standalone Watchlist + library-button hydration script for any page
 * that surfaces row-library buttons (detail pages, country pages,
 * platform pages, etc). Self-contained — uses localStorage directly,
 * no dependency on the homepage's Watchlist module.
 *
 * Inject into pages by wrapping in <script> tags. The button HTML is
 * produced server-side by renderLibraryButtons; this script just wires
 * state from localStorage and toggle behavior.
 */
/**
 * Detect the BCP47 language code for a non-English title based on the
 * Unicode script of its first non-ASCII character, with the film's
 * country as a tie-breaker for CJK (which is shared across Japanese
 * kanji, Chinese hanzi, Korean hanja).
 *
 * Returns null when the string is plain ASCII (already English or
 * romanized) — caller should skip the lang attribute in that case.
 *
 * Used by renderOriginalTitle below; emit `<span lang="${code}">`
 * around the original-script title so screen readers in non-English
 * contexts pronounce it correctly.
 */
function detectLangCode(text, country) {
  if (!text) return null;
  // Find the first non-ASCII char; if everything is ASCII, no need.
  let firstNonAscii = null;
  for (const ch of text) {
    if (ch.charCodeAt(0) > 127) { firstNonAscii = ch; break; }
  }
  if (!firstNonAscii) return null;
  const cp = firstNonAscii.codePointAt(0);
  // Per-script ranges. Country is consulted only for CJK ambiguity.
  if (cp >= 0x3040 && cp <= 0x30FF) return 'ja';                          // Hiragana + Katakana → Japanese
  if (cp >= 0x4E00 && cp <= 0x9FFF) {                                     // CJK Unified — disambiguate by country
    if (country === 'Japan') return 'ja';
    if (country === 'Korea' || country === 'South Korea') return 'ko';
    return 'zh';                                                          // default Chinese
  }
  if (cp >= 0xAC00 && cp <= 0xD7AF) return 'ko';                          // Hangul
  if (cp >= 0x0400 && cp <= 0x04FF) {                                     // Cyrillic
    if (country === 'Ukraine') return 'uk';
    if (country === 'Belarus') return 'be';
    if (country === 'Bulgaria') return 'bg';
    if (country === 'Serbia') return 'sr';
    return 'ru';
  }
  if (cp >= 0x0600 && cp <= 0x06FF) return 'ar';                          // Arabic
  if (cp >= 0x0900 && cp <= 0x097F) return 'hi';                          // Devanagari
  if (cp >= 0x0E00 && cp <= 0x0E7F) return 'th';                          // Thai
  if (cp >= 0x0980 && cp <= 0x09FF) return 'bn';                          // Bengali
  if (cp >= 0x0590 && cp <= 0x05FF) return 'he';                          // Hebrew
  if (cp >= 0x0370 && cp <= 0x03FF) return 'el';                          // Greek
  if (cp >= 0x0530 && cp <= 0x058F) return 'hy';                          // Armenian
  if (cp >= 0x10A0 && cp <= 0x10FF) return 'ka';                          // Georgian
  // Latin extended (diacritics) — likely European; can't infer specific code, skip
  return null;
}

/**
 * Render an original-script title wrapped in a lang-attributed span when
 * the script is non-Latin. ASCII / Latin-extended titles render plainly.
 * Caller is responsible for the surrounding markup (the inner span is
 * inert HTML — no further escaping needed beyond what's done internally).
 */
function renderOriginalTitle(text, country) {
  if (!text) return '';
  const lang = detectLangCode(text, country);
  const escaped = escapeHtml(text);
  return lang ? `<span lang="${lang}">${escaped}</span>` : escaped;
}

function generateLibraryButtonScript() {
  return `<script>(function(){
var KEY='gaa-watchlist';
var saved=new Set(),watched=new Set();
try{var raw=localStorage.getItem(KEY);if(raw){var j=JSON.parse(raw);saved=new Set(j.saved||[]);watched=new Set(j.watched||[]);}}catch(e){}
function persist(){try{localStorage.setItem(KEY,JSON.stringify({saved:Array.from(saved),watched:Array.from(watched),v:1}));}catch(e){}}
document.querySelectorAll('.row-library').forEach(function(grp){
  var id=grp.dataset.filmId;if(!id)return;
  var sb=grp.querySelector('.row-lib-save'),wb=grp.querySelector('.row-lib-watched');
  function paint(){
    if(sb){var s=saved.has(id);sb.setAttribute('aria-pressed',s?'true':'false');sb.classList.toggle('is-active',s);}
    if(wb){var w=watched.has(id);wb.setAttribute('aria-pressed',w?'true':'false');wb.classList.toggle('is-active',w);}
  }
  paint();
  grp.addEventListener('click',function(e){
    var b=e.target.closest('button');if(!b)return;e.stopPropagation();e.preventDefault();
    if(b.classList.contains('row-lib-save')){if(saved.has(id))saved.delete(id);else saved.add(id);}
    else if(b.classList.contains('row-lib-watched')){if(watched.has(id))watched.delete(id);else watched.add(id);}
    persist();paint();
  });
});
})();</script>`;
}

function renderLibraryButtons(film) {
  // Server-side rendered as inert (aria-pressed="false"). The client-side
  // WatchlistManager hydrates state from localStorage on page load and
  // wires click handlers. Rendering server-side keeps the layout stable
  // even before JS executes (no layout shift on hydration).
  const title = escapeHtml(film.titleEnglish || film.title || 'this film');
  return `<div class="row-library" data-film-id="${escapeHtml(film.id)}">
    <button type="button" class="row-lib-btn row-lib-save" aria-label="Save ${title} to library" aria-pressed="false" title="Save"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 1.5h8v11l-4-2.5-4 2.5z"/></svg></button>
    <button type="button" class="row-lib-btn row-lib-watched" aria-label="Mark ${title} as watched" aria-pressed="false" title="Mark watched"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M2.5 7.5l3 3 6-7"/></svg></button>
  </div>`;
}

function renderWatchCell(film, { compact = false } = {}) {
  const link = getBestWatchLink(film);
  const lib = renderLibraryButtons(film);
  if (!link) {
    // Rec #2 (2026-05-03): replace lonely em-dash with a "Suggest" mailto
    // pill. Same column width, but the affordance now invites users to
    // contribute corrections rather than reading as a broken/empty state.
    // Compact variant (used by film detail page sidebar) keeps the dash
    // since space is tighter and the pill would crowd the data list.
    if (compact) return `<span class="no-link" aria-label="No watch link yet">—</span>${lib}`;
    const subject = encodeURIComponent(`Animation Archive — Suggest a watch link for "${film.titleEnglish || 'film'}"`);
    const body = encodeURIComponent(
      `Film: ${film.titleEnglish || ''}${film.year ? ` (${film.year})` : ''}\n` +
      `Suggested URL: \n\nNotes:\n`
    );
    return `<a href="mailto:${CORRECTIONS_EMAIL}?subject=${subject}&body=${body}" class="suggest-link-pill" aria-label="No watch link yet for ${escapeHtml(film.titleEnglish || 'this film')} — suggest one by email">+ Suggest</a>${lib}`;
  }
  const gated = isGated(link);
  const lockSvg = gated
    ? '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" class="lock-icon"><rect x="2.5" y="6" width="7" height="5" rx="0.5"/><path d="M4 6V4a2 2 0 014 0v2"/></svg>'
    : '';
  const cls = gated ? 'watch-btn watch-btn-gated' : 'watch-btn';
  let label;
  if (compact) {
    label = gated ? lockSvg : '▶';
  } else {
    // Rec #3 casing reconciliation (2026-05-03): drop forced uppercase on
    // the gated platform name; preserve source casing (Crunchyroll, NFB,
    // YouTube). The non-gated label switches from "▶ WATCH" to "▶ Watch"
    // so the table doesn't shout at the reader from every row.
    label = gated
      ? `${lockSvg}<span class="watch-btn-platform">${escapeHtml(explainLink(link).name)}</span>`
      : '▶ Watch';
  }
  const x = explainLink(link);
  const aria = `${gated ? 'Open' : 'Watch'} ${escapeHtml(film.titleEnglish || 'this film')} on ${escapeHtml(x.title)}${gated ? ' Sign-in or subscription may be required.' : ''}`;
  const subs = (!compact && !gated && film.hasSubtitles) ? '<span class="subs-badge">EN subs</span>' : '';
  return `<a href="${escapeHtml(link.url)}" class="${cls}" target="_blank" rel="noopener" aria-label="${aria}" title="${escapeHtml(x.title)}">${label}</a>${lib}${subs}`;
}

/**
 * Generate the watch links section for a film detail page.
 */
/**
 * Decide whether to render the body Watch section. When the film has
 * only ONE visible (Watchable or Gated) link, the header detail-watch-btn
 * already exposes it — rendering the same destination as a card below
 * is duplicative. With 2+ links, the body section earns its keep as
 * "Other ways to watch."
 */
function generateWatchLinksSection(film) {
  const links = Array.isArray(film.watchLinks) ? film.watchLinks : [];
  const visible = links.filter(l => isWatchable(l) || isGated(l));
  if (visible.length <= 1) return '';
  return generateWatchLinksHTML(film.watchLinks);
}

// Keyword categories for grouping in sidebar
const KEYWORD_CATEGORIES = {
  'Entities': ['Robots', 'AI', 'Aliens', 'Cyborgs', 'Androids', 'Monsters', 'Ghosts', 'Vampires', 'Zombies', 'Dragons'],
  'Settings': ['Space', 'Megacity', 'Dystopia', 'Utopia', 'Post-Apocalyptic', 'Underwater', 'Virtual Reality', 'Fantasy World'],
  'Concepts': ['Time Travel', 'Memory', 'Dreams', 'Identity', 'Consciousness', 'Evolution', 'Immortality', 'Parallel Worlds'],
  'Conflicts': ['War', 'Survival', 'Revolution', 'Invasion', 'Disaster', 'Pandemic', 'Class Struggle'],
  'Themes': ['Surveillance', 'Freedom', 'Love', 'Death', 'Nature', 'Technology', 'Religion', 'Politics', 'Family'],
  'Tone': ['Wordless', 'Surreal', 'Absurdist', 'Dark', 'Comedic', 'Philosophical', 'Experimental', 'Psychedelic'],
};

// Generate genre and keyword tags for film pages
function generateFilmTags(film) {
  const genres = film.genres || [];
  const keywords = film.keywords || [];

  if (genres.length === 0 && keywords.length === 0) return '';

  return `<div class="film-tags">
    ${genres.length > 0 ? `<div class="tag-section">
      <span class="tag-label">Genres</span>
      <div class="tag-list">
        ${genres.map(g => `<a href="../genres/${slugify(g)}.html" class="tag genre-tag">${escapeHtml(g)}</a>`).join('')}
      </div>
    </div>` : ''}
    ${keywords.length > 0 ? `<div class="tag-section">
      <span class="tag-label">Keywords</span>
      <div class="tag-list">
        ${keywords.map(k => `<a href="../keywords/${slugify(k)}.html" class="tag keyword-tag">${escapeHtml(k)}</a>`).join('')}
      </div>
    </div>` : ''}
  </div>`;
}

// Generate linked entities section for film pages (Studio, Director, Series)
function generateLinkedEntities(film) {
  const parts = [];

  // Studio link (from relation or text field)
  if (film.studioEntities && film.studioEntities.length > 0) {
    const studioLinks = film.studioEntities.map(s => {
      const studio = studioMap.get(s.id);
      if (studio) {
        return `<a href="../${getStudioUrl(studio)}">${escapeHtml(s.name)}</a>`;
      }
      return escapeHtml(s.name);
    }).join(', ');
    parts.push(`<div class="meta-row"><span class="label">Studio:</span> ${studioLinks}</div>`);
  } else if (film.studio) {
    parts.push(`<div class="meta-row"><span class="label">Studio:</span> ${studioCredits(film).map(c => c.studio ? `<a href="../${getStudioUrl(c.studio)}">${escapeHtml(c.name)}</a>` : escapeHtml(c.name)).join(', ')}</div>`);
  }

  // Director link (from relation or text field)
  if (film.directorEntities && film.directorEntities.length > 0) {
    const directorLinks = film.directorEntities.map(d => {
      const director = directorMap.get(d.id);
      if (director) {
        return `<a href="../${getDirectorUrl(director)}">${escapeHtml(d.name)}</a>`;
      }
      return escapeHtml(d.name);
    }).join(', ');
    parts.push(`<div class="meta-row"><span class="label">Director:</span> ${directorLinks}</div>`);
  }

  // Series link
  if (film.seriesEntities && film.seriesEntities.length > 0) {
    const seriesLinks = film.seriesEntities.map(s => {
      const series = seriesMap.get(s.id);
      if (series) {
        return `<a href="../${getSeriesUrl(series)}">${escapeHtml(s.name)}</a> <span class="series-type">(${escapeHtml(s.type || 'Series')})</span>`;
      }
      return escapeHtml(s.name);
    }).join(', ');
    parts.push(`<div class="meta-row"><span class="label">Part of:</span> ${seriesLinks}</div>`);
  }

  return parts.join('\n      ');
}

/// Generate footer with random film link
// pathPrefix: '' for root, '../' for sub-pages
// Credit for auto-sourced artwork, built from the sources actually in use.
const POSTER_ATTRIBUTION = (() => {
  const sources = new Set(films.filter(f => f.poster).map(f => f.poster.source));
  const parts = [];
  if (sources.has('tmdb')) parts.push('Some poster images via <a href="https://www.themoviedb.org/" target="_blank" rel="noopener">TMDB</a>; this product uses the TMDB API but is not endorsed or certified by TMDB.');
  if (sources.has('wikipedia')) parts.push('Some images via <a href="https://www.wikipedia.org/" target="_blank" rel="noopener">Wikipedia</a>.');
  return parts.length ? ' ' + parts.join(' ') : '';
})();

function generateFooter(pathPrefix = '') {
  // For static pages, pick a random film at build time (changes daily with rebuilds)
  const randomFilm = films[Math.floor(Math.random() * films.length)];
  const randomUrl = pathPrefix + getFilmUrl(randomFilm);
  // Round 9 #6: was href="#report-form" pointing to a non-existent anchor
  // (dead-link bug on every page). Now opens user's mail client with a
  // pre-filled subject. mailto: works without JavaScript and without an
  // external form provider — appropriate for a personal research archive.
  const reportSubject = encodeURIComponent('Animation Archive: broken/missing watch link');
  return `<footer class="footer"><div class="footer-inner"><div class="footer-logo">Global Animation Archive</div><div class="footer-links"><a href="${pathPrefix}about.html" class="footer-report">About &amp; methodology</a><a href="${randomUrl}" class="footer-random">🎲 Random Film</a><a href="mailto:${CORRECTIONS_EMAIL}?subject=${reportSubject}" class="footer-report">📝 Report broken link</a><a href="${pathPrefix}feed.xml" class="footer-rss" aria-label="Subscribe to RSS feed of new additions">📡 RSS</a></div><div class="footer-timestamp">BUILD: ${BUILD_TIMESTAMP}</div></div><div class="footer-license"><p>Catalog data is licensed <a href="${LICENSE.url}" target="_blank" rel="noopener">${LICENSE.shortName}</a> &mdash; cite as &ldquo;${LICENSE.attribution}&rdquo;. Films and poster images are &copy; their respective rights-holders.${POSTER_ATTRIBUTION} <a href="${pathPrefix}license.html">Full terms</a>.</p></div></footer><button class="back-to-top" aria-label="Back to top">↑</button>`;
}

// Film of the Day: deterministic selection by calendar date.
//
// Selection runs both server-side (SSR pick at build time, for SEO and
// no-JS users) and client-side (rotates daily without a rebuild — see
// the FotD bootstrap block in generateJS()). Both sides use the same
// seed algorithm so the picks agree when the user's local date equals
// the build date.
//
// IMPORTANT: this seed depends on the *order* of `films` (or
// ALL_FILMS_DATA on the client). build-site.js sorts films by year-desc
// before passing to both the SSR call here and to buildFilmsIndexJs,
// which keeps the two arrays aligned. If you ever change one sort,
// change the other or the server/client picks will diverge on rebuild
// day. See test in scripts/lib/film-of-day-seed.test (TODO).
function dateSeed(date) {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}
function getFilmOfTheDay(filmList) {
  return filmList[dateSeed(new Date()) % filmList.length];
}
function todayLocalISO() {
  const t = new Date();
  return t.getFullYear() + '-' +
    String(t.getMonth() + 1).padStart(2, '0') + '-' +
    String(t.getDate()).padStart(2, '0');
}

function generateFilmOfTheDayCard(film) {
  const synopsis = film.synopsis ? (film.synopsis.length > 120 ? film.synopsis.substring(0, 117) + '...' : film.synopsis) : '';
  const techniques = film.technique?.join(', ') || 'Unknown';
  const buildDateISO = todayLocalISO();
  // Mount wrapper carries the SSR build date so the client bootstrap can
  // detect "today != build day" and swap in a fresh pick without a rebuild.
  // See generateJS() → "Film of the Day client rotation" block.
  return `
    <div id="film-of-day-mount" data-build-date="${buildDateISO}">
    <div class="film-of-day">
      <div class="film-of-day-header">
        <span class="film-of-day-label">Film of the Day</span>
        <span class="film-of-day-date">${buildDateISO}</span>
      </div>
      <div class="film-of-day-content">
        <a href="${getFilmUrl(film)}" class="film-of-day-poster" tabindex="-1" aria-hidden="true">${posterThumb(film, '', { sizes: '72px' })}</a>
        <div class="film-of-day-info">
          <a href="${getFilmUrl(film)}" class="film-of-day-title">${escapeHtml(film.titleEnglish) || 'Untitled'}</a>
          <div class="film-of-day-meta">
            <span class="film-of-day-year">${film.year || '?'}</span>
            <span class="film-of-day-country">${getCountryCode(film.country)}</span>
            <span class="film-of-day-technique">${escapeHtml(techniques)}</span>
          </div>
          ${synopsis ? `<p class="film-of-day-synopsis">${escapeHtml(synopsis)}</p>` : ''}
        </div>
        <div class="film-of-day-actions">
          ${(() => {
            // Mirror the gated-aware logic the client-side rotation already
            // uses (rotateFilmOfDay in generateJS) so the SSR card on build
            // day doesn't lie about Restricted/Plex/Disney+ links.
            const link = getBestWatchLink(film);
            if (!link) return '';
            const lockSvg = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" class="lock-icon"><rect x="2.5" y="6" width="7" height="5" rx="0.5"/><path d="M4 6V4a2 2 0 014 0v2"/></svg>`;
            const gated = isGated(link);
            const cls = gated ? 'film-of-day-watch-btn film-of-day-watch-btn-gated' : 'film-of-day-watch-btn';
            const label = gated
              ? `${lockSvg}Open on ${escapeHtml(link.platform || 'platform')}`
              : `▶ Watch`;
            const aria = gated
              ? `Open ${escapeHtml(film.titleEnglish || 'Film of the Day')} on ${escapeHtml(link.platform || 'platform')} — sign-in or subscription may be required (opens in new tab)`
              : `Watch ${escapeHtml(film.titleEnglish || 'Film of the Day')} (opens in new tab)`;
            return `<a href="${escapeHtml(link.url)}" class="${cls}" target="_blank" rel="noopener" aria-label="${aria}">${label}</a>`;
          })()}
        </div>
      </div>
    </div>
    </div>`;
}

/**
 * Render the email-signup section that lives between About and the footer
 * on the homepage. Buttondown form action requires the username constant
 * above to be set — until then we render a placeholder pointing at a
 * mailto: as a graceful fallback, with a clear hint that the form isn't
 * wired up yet.
 */
function generateEmailSignupSection() {
  if (EMAIL_SIGNUP_ENABLED) {
    return `
<section class="email-signup-section" aria-labelledby="email-signup-title">
  <div class="email-signup-inner">
    <div class="email-signup-prose">
      <h2 id="email-signup-title" class="email-signup-title">New films, <em>by month</em></h2>
      <p class="email-signup-tagline">A monthly note when films are added &mdash; usually 4&ndash;8 lines, no spam, unsubscribe anytime.</p>
    </div>
    <form action="https://buttondown.email/api/emails/embed-subscribe/${escapeHtml(BUTTONDOWN_USERNAME)}" method="post" target="popupwindow" onsubmit="window.open('https://buttondown.email/${escapeHtml(BUTTONDOWN_USERNAME)}','popupwindow')" class="email-signup-form">
      <label for="email-signup-input" class="visually-hidden">Email address</label>
      <input type="email" name="email" id="email-signup-input" placeholder="you@email.com" required autocomplete="email">
      <button type="submit" class="email-signup-submit">Subscribe</button>
      <input type="hidden" value="1" name="embed">
    </form>
  </div>
</section>`;
  }
  // Placeholder state — pre-Buttondown. Reads as an intentional "email
  // me to subscribe" rather than a broken form. No disabled input, no
  // fake submit button. When BUTTONDOWN_USERNAME is set the upper branch
  // takes over and renders the real signup form.
  return `
<section class="email-signup-section email-signup-section--placeholder" aria-labelledby="email-signup-title">
  <div class="email-signup-inner">
    <div class="email-signup-prose">
      <h2 id="email-signup-title" class="email-signup-title">New films, <em>by month</em></h2>
      <p class="email-signup-tagline">A monthly note when films are added &mdash; usually 4&ndash;8 lines, no spam, unsubscribe anytime.</p>
    </div>
    <div class="email-signup-cta-block">
      <p class="email-signup-cta-prose">No signup form yet &mdash; email me to be added manually.</p>
      <a href="mailto:${CORRECTIONS_EMAIL}?subject=${encodeURIComponent('Animation Archive — add me to monthly updates')}" class="email-signup-cta-link">${CORRECTIONS_EMAIL} &rarr;</a>
    </div>
  </div>
</section>`;
}

/**
 * Render the homepage "Watch right now, free" panel.
 *
 * Curated picks live in data/featured-picks.json — each entry pairs a
 * filmId with a one-line blurb. The build looks up each film's canonical
 * Verified+FREE link and skips entries where that's no longer true (with
 * a warning). The panel renders nothing if there are no valid picks.
 *
 * The whole card is the watch CTA: clicking anywhere outside the title
 * opens the watch URL in a new tab (single conversion path). The title
 * goes to the film detail page for users who want context first.
 */
function generateFeaturedPicksPanel(filmsByIdMap) {
  // Rec #3 (2026-05-03): cap homepage picks at 6 — 10 picks at 280px min-
  // width produced awkward orphan rows on most viewports. 6 fits as 3×2 on
  // desktop and 2×3 on tablet. The full featured-picks.json roster stays
  // on disk; the trim is purely a homepage-rendering decision so the panel
  // pairs cleanly with a "Browse all" CTA at the bottom.
  const HOMEPAGE_PICK_CAP = 6;
  const picks = (featuredPicks.picks || [])
    .map(p => {
      const f = filmsByIdMap.get(p.filmId);
      if (!f) {
        console.warn(`  ⚠ featured-picks: film not found id=${p.filmId}`);
        return null;
      }
      const link = (f.watchLinks || []).find(l =>
        l && l.url && l.status === 'Verified' && l.accessType === 'FREE'
      );
      if (!link) {
        console.warn(`  ⚠ featured-picks: no Verified+FREE link for "${f.titleEnglish || f.title}" (${p.filmId})`);
        return null;
      }
      return { film: f, link, blurb: p.blurb };
    })
    .filter(Boolean)
    .slice(0, HOMEPAGE_PICK_CAP);

  if (picks.length === 0) return '';

  const cards = picks.map(({ film, link, blurb }) => {
    const title = escapeHtml(film.titleEnglish || film.title || 'Untitled');
    const country = escapeHtml(film.country || '');
    const year = film.year || '';
    const cc = getCountryCode(film.country);
    const director = film.director ? escapeHtml(splitCredits(film.director)[0] || '') : '';
    const platform = escapeHtml(link.platform || 'a free archive');
    return `
    <article class="pick-card pick-card--poster">
      <a href="${getFilmUrl(film)}" class="pick-poster" tabindex="-1" aria-hidden="true">${posterThumb(film, '', { sizes: '96px' })}</a>
      <div class="pick-body">
      <div class="pick-meta"><span class="pick-year">${year}</span><span class="pick-divider">·</span><span class="pick-country">${cc}</span><span class="pick-divider">·</span><span class="pick-platform">${platform}</span></div>
      <h3 class="pick-title"><a href="${getFilmUrl(film)}">${title}</a></h3>
      ${director ? `<div class="pick-credit">${director}</div>` : ''}
      <p class="pick-blurb">${escapeHtml(blurb)}</p>
      <a href="${escapeHtml(link.url)}" class="pick-watch-btn" target="_blank" rel="noopener" aria-label="Watch ${title} on ${platform} (opens in new tab)">▶ Watch on ${platform}</a>
      </div>
    </article>`;
  }).join('');

  // Rec #3 (2026-05-03) cont.: soft scroll-down CTA links the picks panel
  // to the full catalog below. Anchor target is #main-content (existing
  // skip-link target) so the footer affordance reuses the same scroll
  // anchor the keyboard users already have.
  const verifiedTotal = stats.watchable.toLocaleString();
  return `
<section class="featured-picks" aria-labelledby="featured-picks-title">
  <div class="featured-picks-header">
    <h2 id="featured-picks-title" class="featured-picks-title">Watch right now, <em>free</em></h2>
    <p class="featured-picks-subtitle">${picks.length} hand-picked films from across the catalog &mdash; no subscription, no rental, no account.</p>
  </div>
  <div class="featured-picks-grid">${cards}
  </div>
  <div class="featured-picks-foot">
    <a href="#main-content" class="featured-picks-cta" data-browse-verified>Browse all ${verifiedTotal} verified-watchable films <span aria-hidden="true">↓</span></a>
  </div>
</section>`;
}

// Hash string to number for deterministic shuffling
function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash);
}

// Seeded shuffle for deterministic results
function seededShuffle(array, seed) {
  const result = [...array];
  let currentSeed = seed;
  for (let i = result.length - 1; i > 0; i--) {
    currentSeed = (currentSeed * 1103515245 + 12345) & 0x7fffffff;
    const j = currentSeed % (i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// Get related films by category
function getRelatedFilms(currentFilm, allFilms, category, value, count = 5) {
  if (!value) return [];

  let matches;
  if (category === 'country') {
    matches = allFilms.filter(f => f.id !== currentFilm.id && f.country === value);
  } else if (category === 'decade') {
    matches = allFilms.filter(f => f.id !== currentFilm.id && f.year && Math.floor(f.year / 10) * 10 === value);
  } else if (category === 'technique') {
    matches = allFilms.filter(f => f.id !== currentFilm.id && f.technique?.[0] === value);
  } else if (category === 'director') {
    // value is the director name (string)
    const directorName = value.toLowerCase().trim();
    matches = allFilms.filter(f => {
      if (f.id === currentFilm.id) return false;
      return filmHasDirector(f, value);
    });
  } else {
    return [];
  }

  // Skip if fewer than 2 matches
  if (matches.length < 2) return [];

  // Deterministic shuffle based on current film ID
  const seed = hashString(currentFilm.id);
  return seededShuffle(matches, seed).slice(0, count);
}

// Generate related films section for a film detail page
function generateRelatedFilmsSection(film) {
  const sections = [];

  // More from Country
  if (film.country) {
    const countryFilms = getRelatedFilms(film, films, 'country', film.country, 5);
    if (countryFilms.length >= 2) {
      const totalCountry = films.filter(f => f.country === film.country).length;
      sections.push({
        title: `More from ${film.country}`,
        link: `../countries/${slugify(film.country)}.html`,
        count: totalCountry,
        films: countryFilms
      });
    }
  }

  // More from Decade
  if (film.year) {
    const decade = Math.floor(film.year / 10) * 10;
    const decadeFilms = getRelatedFilms(film, films, 'decade', decade, 5);
    if (decadeFilms.length >= 2) {
      const totalDecade = films.filter(f => f.year && Math.floor(f.year / 10) * 10 === decade).length;
      sections.push({
        title: `More from the ${decade}s`,
        link: `../decades/${decade}s.html`,
        count: totalDecade,
        films: decadeFilms
      });
    }
  }

  // More Technique
  const primaryTechnique = film.technique?.[0];
  if (primaryTechnique) {
    const techniqueFilms = getRelatedFilms(film, films, 'technique', primaryTechnique, 5);
    if (techniqueFilms.length >= 2) {
      const totalTechnique = films.filter(f => f.technique?.[0] === primaryTechnique).length;
      sections.push({
        title: `More ${primaryTechnique}`,
        link: `../techniques/${slugify(primaryTechnique)}.html`,
        count: totalTechnique,
        films: techniqueFilms
      });
    }
  }

  // More from Series/Universe (if film is part of one)
  if (film.seriesEntities && film.seriesEntities.length > 0) {
    const seriesEntity = film.seriesEntities[0];
    const series = seriesMap.get(seriesEntity.id);
    if (series) {
      const seriesFilms = films.filter(f =>
        f.id !== film.id &&
        f.seriesEntities?.some(s => s.id === seriesEntity.id)
      ).slice(0, 5);
      if (seriesFilms.length >= 1) {
        const totalSeries = films.filter(f => f.seriesEntities?.some(s => s.id === seriesEntity.id)).length;
        sections.unshift({ // Add at beginning since it's most relevant
          title: `More from ${seriesEntity.name}`,
          link: `../${getSeriesUrl(series)}`,
          count: totalSeries,
          films: seriesFilms
        });
      }
    }
  }

  // More by Director
  const primaryDirector = film.directorEntities?.[0]?.name || splitCredits(film.director)[0] || null;
  if (primaryDirector) {
    const directorFilms = getRelatedFilms(film, films, 'director', primaryDirector, 5);
    if (directorFilms.length >= 2) {
      // Get total films by this director
      const directorNameLower = primaryDirector.toLowerCase();
      const totalDirector = films.filter(f => filmHasDirector(f, primaryDirector)).length;

      // Try to get director entity for linking
      const directorEntity = film.directorEntities?.[0] ? directorMap.get(film.directorEntities[0].id) : resolveDirector(primaryDirector);
      const directorLink = directorEntity ? `../${getDirectorUrl(directorEntity)}` : `../directors/index.html`;

      sections.unshift({ // Add near beginning since it's highly relevant
        title: `More by ${primaryDirector}`,
        link: directorLink,
        count: totalDirector,
        films: directorFilms
      });
    }
  }

  if (sections.length === 0) return '';

  // Render up to N sections inline; fold the rest into a <details>
  // expander. The unshift() calls above already prioritized Director and
  // Series at positions 0-1; the natural order is then Country → Decade
  // → Technique. Decade + Technique are the most generic ("more films
  // from the 1980s"), so they're the right candidates to fold.
  const PRIMARY_LIMIT = 3;
  const primary = sections.slice(0, PRIMARY_LIMIT);
  const extra = sections.slice(PRIMARY_LIMIT);

  const renderSection = (section) => `
    <div class="related-section">
      <h3 class="related-header">
        <a href="${section.link}">${escapeHtml(section.title)}</a>
        <span class="related-count">${section.count} films →</span>
      </h3>
      <div class="related-grid">
        ${section.films.map(f => {
          const link = getBestWatchLink(f);
          // Indicator honesty: only show ▶ for verified-watchable films;
          // gated films get a small lock so users aren't lured into
          // expecting playback. Hidden links get nothing.
          const indicator = link
            ? (isGated(link)
              ? '<svg class="related-watch related-watch-gated" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2.5" y="6" width="7" height="5" rx="0.5"/><path d="M4 6V4a2 2 0 014 0v2"/></svg>'
              : '<span class="related-watch" aria-hidden="true">▶</span>')
            : '';
          return `
        <a href="${getFilmFilename(f)}" class="related-card">
          ${posterThumb(f, '../', { sizes: '(max-width:768px) 30vw, 150px', label: 'title' })}
          <span class="related-title">${escapeHtml(f.titleEnglish) || 'Untitled'}</span>
          <span class="related-meta">${f.year || '?'}${f.director ? ` · ${escapeHtml(splitCredits(f.director)[0] || '')}` : ''}</span>
          ${indicator}
        </a>`;
        }).join('')}
      </div>
    </div>`;

  const extraHtml = extra.length > 0
    ? `<details class="related-extra">
        <summary class="related-extra-summary">+ More like this (${extra.length} more way${extra.length > 1 ? 's' : ''} to browse)</summary>
        ${extra.map(renderSection).join('')}
      </details>`
    : '';

  return `
  <section class="related-films">
    ${primary.map(renderSection).join('')}
    ${extraHtml}
  </section>`;
}

// Backwards-compat: legacy signature was `generateTableRows(films, basePath)`
// where basePath was a string. New signature accepts an options object too:
//   generateTableRows(films, '../')                                    // legacy
//   generateTableRows(films, { basePath: '../' })                      // new
//   generateTableRows(films, { basePath: '../', omitMeta: 'studio' })  // new
//
// `omitMeta` filters one of director/studio out of the meta cell — used
// by entity pages so a director's filmography doesn't repeat the
// Round 10 #1: shared sortable thead for entity pages — country, technique,
// decade, studio, director, series, genre, keyword, platform. Mirrors the
// homepage table's class="sortable" + aria-sort pattern so entityTableEnhanceScript
// below can wire up keyboard-accessible click-to-sort. Default sort is year-desc
// (newest first), matching the homepage convention.
function entityTableThead() {
  // Rec #5 (2026-05-03): every column except Watch is now sortable, with the
  // Director/Studio and Confidence columns added to the existing Year/Title/
  // Technique set. Confidence in particular is the most useful sort dimension
  // on a research tool — letting users surface the highest-quality entries
  // first is a real feature.
  return `<thead>
        <tr>
          <th scope="col" class="col-year sortable active" data-sort="year" tabindex="0" aria-sort="descending">Year <span class="sort-indicator" aria-hidden="true">▼</span></th>
          <th scope="col" class="sortable" data-sort="title" tabindex="0" aria-sort="none">Title <span class="sort-indicator" aria-hidden="true"></span></th>
          <th scope="col" class="sortable" data-sort="director" tabindex="0" aria-sort="none">Director / Studio <span class="sort-indicator" aria-hidden="true"></span></th>
          <th scope="col" class="col-technique sortable hide-mobile" data-sort="technique" tabindex="0" aria-sort="none">Technique <span class="sort-indicator" aria-hidden="true"></span></th>
          <th scope="col" class="col-runtime hide-mobile">Runtime</th>
          <th scope="col" class="col-confidence sortable hide-mobile" data-sort="confidence" tabindex="0" aria-sort="none">Confidence <span class="sort-indicator" aria-hidden="true"></span></th>
          <th scope="col" class="col-watch"><span class="visually-hidden">Watch</span></th>
        </tr>
      </thead>`;
}

// Round 10 #1: search box + watchable/subs filter pills + result counter.
// Renders ABOVE the entity table inside .entity-films-section. Self-contained;
// no dependency on the homepage app.js or the lazy-loaded catalog. Operates
// purely on the inline <tr data-watchable data-subs ...> rows that
// generateTableRows() already emits.
function entityTableControls(filmCount) {
  const noun = filmCount === 1 ? 'film' : 'films';
  return `<div class="entity-controls" role="search" aria-label="Filter and search films">
        <input type="search" id="entity-search" class="entity-search-input" placeholder="Search ${filmCount.toLocaleString()} ${noun}…" autocomplete="off" />
        <label class="entity-filter-pill"><input type="checkbox" id="entity-filter-watchable"><span>Watchable only</span></label>
        <label class="entity-filter-pill"><input type="checkbox" id="entity-filter-subs"><span>EN subs</span></label>
        <span class="entity-result-count" id="entity-result-count" aria-live="polite">${filmCount.toLocaleString()} ${noun}</span>
      </div>`;
}

// Round 10 #1: inline JS that wires the controls + sortable headers above
// to the static <tbody> rows. Hides non-matching rows via display:none;
// updates the count badge; reorders rows for sort. ~80 lines of JS, runs
// once per page on DOMContentLoaded. No external dependencies.
function entityTableEnhanceScript(filmCount) {
  return `<script>
(function(){
  const search = document.getElementById('entity-search');
  const watchableT = document.getElementById('entity-filter-watchable');
  const subsT = document.getElementById('entity-filter-subs');
  const countEl = document.getElementById('entity-result-count');
  const tbody = document.querySelector('.entity-films-section tbody');
  if (!tbody) return;
  const rows = Array.from(tbody.querySelectorAll('tr'));
  const total = ${filmCount};
  const noun = total === 1 ? 'film' : 'films';
  // Same matching as the homepage: accents ignored, every word must appear (any order).
  const fold = t => String(t||'').normalize('NFKD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase();
  const rowText = new Map(rows.map(r => [r, fold(r.textContent)]));
  function applyFilters(){
    const words = fold(search && search.value).split(/\\s+/).filter(Boolean);
    const q = words.length > 0;
    const wantW = !!(watchableT && watchableT.checked);
    const wantS = !!(subsT && subsT.checked);
    let visible = 0;
    for (const row of rows){
      let show = true;
      if (q){
        const text = rowText.get(row);
        if (!words.every(w => text.includes(w))) show = false;
      }
      if (show && wantW && row.dataset.watchable !== 'true') show = false;
      if (show && wantS && row.dataset.subs !== 'true') show = false;
      row.style.display = show ? '' : 'none';
      if (show) visible++;
    }
    if (countEl){
      countEl.textContent = visible === total
        ? total.toLocaleString() + ' ' + noun
        : visible.toLocaleString() + ' of ' + total.toLocaleString() + ' ' + noun;
    }
  }
  if (search) search.addEventListener('input', applyFilters);
  if (watchableT) watchableT.addEventListener('change', applyFilters);
  if (subsT) subsT.addEventListener('change', applyFilters);
  // Sortable column headers
  const ths = document.querySelectorAll('.entity-films-section th.sortable');
  let cur = { col: 'year', dir: 'desc' };
  function sortRows(col, dir){
    // Rec #5 (2026-05-03): added director, country, confidence sort
    // dimensions. Confidence sorts numerically via data-confidence (0-5);
    // director/country sort lexically via the data-* attributes that
    // generateTableRows / generateDecadeTableRows now emit.
    const cmp = (a, b) => {
      let av, bv;
      if (col === 'year'){
        av = parseInt(a.dataset.year || (a.querySelector('.table-year') && a.querySelector('.table-year').textContent) || '0', 10) || 0;
        bv = parseInt(b.dataset.year || (b.querySelector('.table-year') && b.querySelector('.table-year').textContent) || '0', 10) || 0;
      } else if (col === 'title'){
        av = ((a.querySelector('.table-title') && a.querySelector('.table-title').textContent) || '').toLowerCase();
        bv = ((b.querySelector('.table-title') && b.querySelector('.table-title').textContent) || '').toLowerCase();
      } else if (col === 'technique'){
        av = (a.dataset.technique || '').toLowerCase();
        bv = (b.dataset.technique || '').toLowerCase();
      } else if (col === 'director'){
        av = (a.dataset.director || '').toLowerCase();
        bv = (b.dataset.director || '').toLowerCase();
      } else if (col === 'country'){
        av = (a.dataset.country || '').toLowerCase();
        bv = (b.dataset.country || '').toLowerCase();
      } else if (col === 'confidence'){
        av = parseInt(a.dataset.confidence || '0', 10) || 0;
        bv = parseInt(b.dataset.confidence || '0', 10) || 0;
      } else return 0;
      if (av < bv) return dir === 'asc' ? -1 : 1;
      if (av > bv) return dir === 'asc' ? 1 : -1;
      return 0;
    };
    rows.sort(cmp);
    const frag = document.createDocumentFragment();
    for (const r of rows) frag.appendChild(r);
    tbody.appendChild(frag);
  }
  ths.forEach(th => {
    const handler = () => {
      const col = th.dataset.sort;
      let dir = 'asc';
      if (cur.col === col) dir = cur.dir === 'asc' ? 'desc' : 'asc';
      cur = { col: col, dir: dir };
      ths.forEach(t => {
        const isActive = t === th;
        t.classList.toggle('active', isActive);
        t.setAttribute('aria-sort', isActive ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
        const ind = t.querySelector('.sort-indicator');
        if (ind) ind.textContent = isActive ? (dir === 'asc' ? '▲' : '▼') : '';
      });
      sortRows(col, dir);
    };
    th.addEventListener('click', handler);
    th.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' '){ e.preventDefault(); handler(); }});
  });
})();
</script>`;
}

// Round 12 #3: "Most prolific" chip strip rendered above the alphabet nav
// on directors / studios / countries indexes. Surfaces the top-N entities
// so the user lands on a discovery surface, not just a lookup tool. Build-
// time computation; entities passed in pre-sorted by film count desc.
function entityIndexTopChips(items, hrefFor, countFor, opts = {}) {
  const { limit = 10, label = 'Most prolific' } = opts;
  const top = items.slice(0, limit).filter(it => countFor(it) > 0);
  if (top.length === 0) return '';
  return `<div class="entity-index-top" aria-label="${escapeHtml(label)}">
    <span class="entity-index-top-label">${escapeHtml(label)}</span>
    <div class="entity-index-top-chips">
      ${top.map(it => `<a href="${hrefFor(it)}" class="entity-index-top-chip">${escapeHtml(it.name)} <span class="entity-index-top-chip-count">${countFor(it)}</span></a>`).join('')}
    </div>
  </div>`;
}

// Round 12 #1: search box + result counter for entity index pages
// (directors, studios, countries). Same .entity-controls styling as the
// table version (Round 10 #1) but scoped to filter cards in a CSS grid
// instead of rows in a tbody. Empty letter sections collapse when their
// last visible card is filtered out.
function entityIndexControls(totalEntities, entityNoun = 'entries') {
  return `<div class="entity-controls" role="search" aria-label="Filter ${entityNoun}">
    <input type="search" id="entity-index-search" class="entity-search-input" placeholder="Search ${totalEntities.toLocaleString()} ${entityNoun}…" autocomplete="off" />
    <span class="entity-result-count" id="entity-index-result-count" aria-live="polite">${totalEntities.toLocaleString()} ${entityNoun}</span>
  </div>`;
}

// Round 12 #1: inline JS that wires the search box to the card grid.
// Hides non-matching cards via display:none. Letter-section headings
// collapse when all their cards are hidden, so the alphabetical
// structure reflects the active filter. Self-contained per page.
function entityIndexEnhanceScript(totalEntities, entityNoun = 'entries') {
  return `<script>
(function(){
  const search = document.getElementById('entity-index-search');
  const countEl = document.getElementById('entity-index-result-count');
  // Rec #2 (2026-05-03): include .tag-cloud-item so the platforms index
  // (and any future tag-cloud entity-index) is searchable through the
  // same affordance that filters card-grid indexes.
  const cards = Array.from(document.querySelectorAll('.director-card, .country-card, .entity-card, .tag-cloud-item'));
  const sections = Array.from(document.querySelectorAll('.directors-letter-section, .entity-index-letter-section'));
  if (!search || cards.length === 0) return;
  const total = ${totalEntities};
  const noun = '${entityNoun}';
  // Same folding as the collection search: accents and the shteyn/stein transliteration variants.
  const fold = s => String(s || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/sh?t(?:ey|ei|ej)n/g, 'stein').trim();
  function applyFilter(){
    const q = fold(search.value);
    let visible = 0;
    for (const card of cards) {
      const name = fold((card.querySelector('.director-name, .country-card-name, .entity-card-name, .tag-name') || card).textContent);
      const show = !q || name.includes(q);
      card.style.display = show ? '' : 'none';
      if (show) visible++;
    }
    for (const section of sections) {
      const anyVisible = Array.from(section.querySelectorAll('.director-card, .entity-card')).some(c => c.style.display !== 'none');
      section.style.display = anyVisible ? '' : 'none';
    }
    if (countEl) {
      countEl.textContent = visible === total
        ? total.toLocaleString() + ' ' + noun
        : visible.toLocaleString() + ' of ' + total.toLocaleString() + ' ' + noun;
    }
  }
  search.addEventListener('input', applyFilter);
})();
</script>`;
}

// director's name in every row, and a studio's filmography doesn't
// repeat the studio's name. Producing the OTHER party only.
function generateTableRows(filmList, opts = '') {
  // Normalize legacy string-arg call
  const { basePath = '', omitMeta = null } = (typeof opts === 'string') ? { basePath: opts } : opts;
  return filmList.map(film => {
    const directorHtml = (omitMeta !== 'director') ? getDirectorLink(film, basePath) : '';
    const studioHtml   = (omitMeta !== 'studio')   ? getStudioLink(film, basePath)   : '';
    let metaCell;
    if (directorHtml && studioHtml) {
      metaCell = `<td class="table-meta"><strong>${directorHtml}</strong><br>${studioHtml}</td>`;
    } else if (directorHtml || studioHtml) {
      metaCell = `<td class="table-meta">${directorHtml || studioHtml}</td>`;
    } else {
      metaCell = `<td class="table-meta">—</td>`;
    }
    // Rec #5 (2026-05-03): data-confidence numeric (0-5) added so the new
    // sortable Confidence column header can rank rows. Existing data-director
    // already supported sortable Director/Studio.
    const confLevelMap = { '★': 1, '★★': 2, '★★★': 3, '★★★★': 4, '★★★★★': 5 };
    const confNum = confLevelMap[film.confidence] || 0;
    return `
    <tr data-film-id="${escapeHtml(film.id)}" data-country="${escapeHtml(film.country || '')}" data-decade="${film.year ? Math.floor(film.year / 10) * 10 : ''}" data-technique="${escapeHtml(film.technique?.join(',') || '')}" data-watchable="${isAccessible(film) ? 'true' : 'false'}" data-verified="${isPlayable(film) ? 'true' : 'false'}" data-payment-tier="${paymentTierForFilm(film) || ''}" data-subs="${film.hasSubtitles ? 'true' : 'false'}" data-director="${escapeHtml(film.director || '')}" data-confidence="${confNum}">
      <td><div class="table-year">${film.year || '—'}</div><div class="table-country">${getCountryCode(film.country)}</div></td>
      <td><div class="title-cell"><a href="${getFilmUrl(film, basePath)}" class="row-thumb" tabindex="-1" aria-hidden="true">${posterThumb(film, basePath)}</a><div><a href="${getFilmUrl(film, basePath)}" class="table-title">${escapeHtml(film.titleEnglish) || 'Untitled'}</a>${film.originalTitle ? `<div class="table-original">${renderOriginalTitle(film.originalTitle, film.country)}</div>` : ''}</div></div></td>
      ${metaCell}
      <td class="table-technique hide-mobile">${escapeHtml(film.technique?.[0]) || '—'}</td>
      <td class="table-runtime hide-mobile">${escapeHtml(shortRuntime(film.runtime)) || '—'}</td>
      <td class="hide-mobile"><span class="confidence-pips">${confidenceToPips(film.confidence)}</span></td>
      <td class="watch-cell">${renderWatchCell(film)}</td>
    </tr>`;
  }).join('\n');
}

// The sidebar's server-rendered counts must match what a click shows before the catalogue loads
// (it loads after 2 s, then updateFacetCounts takes over). The default view hides unreleased titles and
// mainstream US/Japanese TV (K1), so count only the films visible by default, by the client's rules.
function applyDefaultFacetCounts(html) {
  const shown = films.filter(f => !isHiddenByDefault(f));
  const values = {
    format: f => [f.format], country: f => [f.country], technique: f => f.technique || [], genre: f => f.genres || [],
    decade: f => [String(f.year ? Math.floor(f.year / 10) * 10 : 0)], keyword: f => f.keywords || [],
    platform: f => [...new Set((f.watchLinks || []).filter(l => l && l.platform && isVisible(l)).map(l => l.platform))],
    'payment-tier': f => [paymentTierForFilm(f)], watchable: f => hasWatchLinks(f) ? ['true'] : [],
    verified: f => (f.watchLinks || []).some(l => l && l.url && isWatchable(l)) ? ['true'] : [],
    subtitles: f => f.hasSubtitles ? ['true'] : [],
  };
  const counts = {};
  for (const [t, fn] of Object.entries(values)) { const c = counts[t] = {}; for (const f of shown) for (const v of fn(f)) if (v != null) c[v] = (c[v] || 0) + 1; }
  counts.everything = { true: films.length - shown.length };
  return html.replace(/(<div class="filter-item[^"]*" data-filter-type="([a-z-]+)" data-filter-value="([^"]*)"[^>]*>[\s\S]*?<span class="count">)([^<]*)(<\/span>)/g,
    (m, pre, type, value, old, post) => {
      const c = counts[type]; if (!c) return m;
      const v = type === 'decade' ? String(parseInt(value)) : value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      const n = c[v] || 0;
      return pre + (type === 'everything' ? '+' : '') + n.toLocaleString('en-US') + post;
    });
}

function generateFilterItems(items, type) {
  // Every value is listed (the header shows the full count); long lists collapse behind "+ N more".
  return items.map(item => {
    const value = escapeHtml(item.name || item.decade?.toString());
    const displayName = escapeHtml(item.name || `${item.decade}s`);
    return `
    <div class="filter-item" data-filter-type="${type}" data-filter-value="${value}" role="option">
      <span class="name">${displayName}</span><span class="count">${item.count}</span>
    </div>`;
  }).join('\n');
}

// JSON-LD structured data for the collection
function generateCollectionJsonLd() {
  const countryCount = Object.keys(stats.countries).length;
  const platformCount = stats.platformsSorted ? stats.platformsSorted.length : 0;
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": "Global Animation Archive",
    "description": `${stats.watchable.toLocaleString()} animated films you can watch right now, from ${countryCount} countries — verified watch links across ${platformCount} platforms, including free archives and streaming services.`,
    "url": SITE_URL,
    "numberOfItems": stats.total,
    "publisher": {
      "@type": "Organization",
      "name": "Global Animation Archive"
    },
    "dateModified": BUILD_TIMESTAMP
  });
}

// JSON-LD structured data for individual films
function generateFilmJsonLd(film) {
  const data = {
    "@context": "https://schema.org",
    "@type": "Movie",
    "name": film.titleEnglish || 'Untitled',
    "url": `${SITE_URL}/${getFilmUrl(film)}`,
    "datePublished": film.year ? `${film.year}` : undefined,
    "countryOfOrigin": film.country ? { "@type": "Country", "name": film.country } : undefined,
    "description": film.synopsis || `${film.titleEnglish || 'Animated film'} (${film.year || 'Year unknown'}) from ${film.country || 'Unknown country'}`,
    "genre": "Animation"
  };
  const ldDirectors = film.directorEntities && film.directorEntities.length ? film.directorEntities.map(d => d.name) : splitCredits(film.director);
  if (ldDirectors.length) data.director = ldDirectors.map(name => ({ "@type": "Person", "name": name }));
  const ldStudios = studioCredits(film).map(c => c.name);
  if (ldStudios.length) data.productionCompany = ldStudios.map(name => ({ "@type": "Organization", "name": name }));
  if (film.runtime) data.duration = film.runtime;
  if (film.originalTitle) data.alternateName = film.originalTitle;
  if (film.poster && film.poster.file) data.image = `${SITE_URL}/posters/${film.poster.file}`;
  // Clean undefined values
  Object.keys(data).forEach(key => data[key] === undefined && delete data[key]);
  return JSON.stringify(data);
}

// About section, shared by the homepage and the standalone /about page (site audit #19).
function aboutSectionHtml() {
  return `<section class="about-section" id="about">
  <div class="about-inner">
    <div class="about-text">
      <h2>World animation,<br><em>made accessible</em></h2>
      <p class="about-lede">A discovery surface for animated films you can actually watch &mdash; not just read about &mdash; built one entry at a time around a single working belief: that world animation deserves a catalog that isn't filtered through any one national tradition.</p>

      <h3>Who</h3>
      <p>Built and maintained by Kyle Barrett, an independent worldbuilder and researcher. This is a personal project &mdash; not a publication, not a company. Entries are catalogued in evenings and weekends.</p>

      <h3>Why this exists</h3>
      <p>Most film databases are Western-centric. Letterboxd, IMDb, and even academic indices privilege the canon of three or four national traditions. The other 60 are scattered across regional sites in languages most readers can't search, behind paywalls, or simply not catalogued anywhere indexable. This archive is one attempt to put them on the same surface.</p>

      <h3>Methodology</h3>
      <p>Each entry is cross-referenced across independent sources &mdash; national film databases, studio sites, festival programmes, archives, scholarship and reference sites &mdash; with native-language sources preferred; fan wikis are used only to support other sources. Watch links are checked against schema-stable URL patterns or live HTTP responses before being labelled <strong>Verified</strong>. Entries with platform pages we haven't fully checked yet are labelled <strong>With Watch Leads</strong>. The gradient is explicit because reliability is the point: a database that quietly inflates "watchable" is worse than one that tells you the real number.</p>

      <h3>Confidence ratings</h3>
      <p>The <span class="confidence-pips" aria-hidden="true"><span class="filled">■■■</span><span class="empty">□□</span></span> pips on each entry are a five-point scale of how well the entry is sourced (not a rating of the film): <span class="confidence-pips" aria-hidden="true"><span class="filled">■</span><span class="empty">□□□□</span></span> One source, basic details only &middot; <span class="confidence-pips" aria-hidden="true"><span class="filled">■■</span><span class="empty">□□□</span></span> two sources; some details unconfirmed &middot; <span class="confidence-pips" aria-hidden="true"><span class="filled">■■■</span><span class="empty">□□</span></span> three or more sources; title, year and director verified &middot; <span class="confidence-pips" aria-hidden="true"><span class="filled">■■■■</span><span class="empty">□</span></span> multiple sources; well documented &middot; <span class="confidence-pips" aria-hidden="true"><span class="filled">■■■■■</span><span class="empty"></span></span> comprehensive; backed by scholarly or archival sources. Most entries sit at four pips; three is the working floor for a full entry.</p>

      <h3>License &amp; reuse</h3>
      <p>Catalog data &mdash; descriptions, classifications, watch-link compilations, methodology &mdash; is licensed <a href="${LICENSE.url}" target="_blank" rel="noopener"><strong>${LICENSE.shortName}</strong></a>. Cite as &ldquo;${LICENSE.attribution}&rdquo; with a link back. Free to use commercially or non-commercially, with or without modification. Films themselves remain the property of their respective rights-holders &mdash; this license covers only the metadata around them. <a href="license.html">Full terms.</a></p>

      <div class="about-contact">
        <h3>Corrections welcome</h3>
        <p>Spotted a broken link, a missing film, a misattributed director? The catalog improves with corrections.</p>
        <p class="about-contact-cta"><a href="mailto:${CORRECTIONS_EMAIL}?subject=Animation%20Archive%20%E2%80%94%20correction%2Fcontribution">${CORRECTIONS_EMAIL}</a></p>
        <p class="about-contact-hint">Most useful: regional knowledge (films and platforms underrepresented here), watch-link drift (entries that moved between platforms), and director/studio attribution disputes.</p>
      </div>
    </div>
    <div class="about-data"><div class="about-data-title">Archive Statistics</div>
      <div class="about-stat-row"><span class="about-stat-label">Films Catalogued</span><span class="about-stat-value">${stats.total.toLocaleString()}</span></div>
      <div class="about-stat-row"><span class="about-stat-label">Countries</span><span class="about-stat-value">${Object.keys(stats.countries).length}</span></div>
      <div class="about-stat-row" title="Films with at least one verified watch link"><span class="about-stat-label">Verified Watchable</span><span class="about-stat-value">${stats.watchable.toLocaleString()}</span></div>
      <div class="about-stat-row" title="Films with a watch link surfaced — verified or auth-gated / pending verification"><span class="about-stat-label">With Watch Leads</span><span class="about-stat-value">${stats.accessible.toLocaleString()}</span></div>
      <div class="about-stat-row"><span class="about-stat-label">Platforms</span><span class="about-stat-value">${stats.platformsSorted.length}</span></div>
      <div class="about-stat-row"><span class="about-stat-label">EN Subtitles</span><span class="about-stat-value">${stats.withSubtitles.toLocaleString()}</span></div>
      <div class="about-data-footnote">Updated ${BUILD_DATE}</div>
    </div>
  </div>
</section>`;
}

function generateIndexPage() {
  // Sort so current/past films come first (year desc), future films go to end
  const currentYear = new Date().getFullYear();
  const sortedFilms = [...films].sort((a, b) => {
    const aFuture = (a.year || 0) > currentYear ? 1 : 0;
    const bFuture = (b.year || 0) > currentYear ? 1 : 0;
    if (aFuture !== bFuture) return aFuture - bFuture;
    return (b.year || 0) - (a.year || 0);
  });
  const defaultFilms = films.filter(f => !isHiddenByDefault(f))
    .sort((a, b) => recommendScore(b) - recommendScore(a) || (b.year || 0) - (a.year || 0));
  const hiddenCount = films.length - defaultFilms.length;
  const initialFilms = defaultFilms.slice(0, FILMS_PER_PAGE);
  const hasMore = defaultFilms.length > FILMS_PER_PAGE;
  
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Global Animation Archive — Where to Watch World Animation</title>
<meta name="description" content="${stats.watchable.toLocaleString()} animated films you can watch right now &mdash; from ${Object.keys(stats.countries).length} countries, across ${stats.platformsSorted.length} platforms. Verified watch links from free archives to streaming services you already have.">
<meta name="keywords" content="watch animated films, world animation streaming, international animation database, free animated films, where to watch anime, animation archive, world cinema">
<link rel="canonical" href="${SITE_URL}/">
<link rel="alternate" type="application/rss+xml" title="Global Animation Archive — New Additions" href="${SITE_URL}/feed.xml">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:title" content="Global Animation Archive — Watch World Animation">
<meta property="og:description" content="${stats.watchable.toLocaleString()} animated films you can watch right now, from ${Object.keys(stats.countries).length} countries &mdash; verified watch links across ${stats.platformsSorted.length} platforms. Free archives like Internet Archive and NFB plus streaming services you already have.">
<meta property="og:url" content="${SITE_URL}/">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:locale" content="en_US">
<script>try{if(localStorage.getItem('gaa-view')==='list')document.documentElement.dataset.view='list'}catch(e){}</script>
<meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive &mdash; ${stats.watchable.toLocaleString()} films you can watch, from ${Object.keys(stats.countries).length} countries">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Global Animation Archive — Watch World Animation">
<meta name="twitter:description" content="${stats.watchable.toLocaleString()} animated films you can watch right now &mdash; ${Object.keys(stats.countries).length} countries, ${stats.platformsSorted.length} platforms, every entry verified.">
<meta name="twitter:image" content="${OG_IMAGE}">
<meta name="twitter:image:alt" content="Global Animation Archive &mdash; ${stats.watchable.toLocaleString()} films you can watch, from ${Object.keys(stats.countries).length} countries">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${generateCollectionJsonLd()}</script>

${FONT_HEAD}
<link rel="stylesheet" href="${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><h1 class="masthead-title">Global Animation Archive</h1><p class="masthead-subtitle"><strong>${stats.watchable.toLocaleString()} animated films you can watch right now.</strong></p></div>
</header>
${siteNav('', '')}
${/* Rec #2 (2026-05-03): featured-picks panel moved here from inside main-
     content. The picks deliver on the masthead's "watch right now" promise
     more directly than the stats summary does, so they sit immediately
     under the masthead and ahead of the stats bar. The .featured-picks--
     above-fold modifier lets us tighten the surrounding spacing for this
     placement without affecting the original (now unused on the homepage)
     in-table positioning. */ ''}
<div class="featured-picks-above-fold-wrapper">
  ${generateFeaturedPicksPanel(new Map(films.map(f => [f.id, f])))}
</div>
<div class="stats-bar" role="region" aria-label="Archive statistics">
  <div class="stat-block stat-block--headline"><span class="stat-label">Watchable Now</span><span class="stat-value">${stats.watchable.toLocaleString()}</span></div>
  <div class="stat-block"><span class="stat-label">Catalogued</span><span class="stat-value">${stats.total.toLocaleString()}</span></div>
  <div class="stat-block"><span class="stat-label">Countries</span><span class="stat-value">${Object.keys(stats.countries).length}</span></div>
  <div class="stat-block"><span class="stat-label">Platforms</span><span class="stat-value">${stats.platformsSorted.length}</span></div>
</div>
<div class="main-layout">
  <aside class="sidebar" role="complementary" aria-label="Browse and filter">
    <button class="drawer-close-bar" id="drawer-close" aria-label="Close filters">Apply Filters</button>
    ${/* Rec #4 (2026-05-03): single-noun group labels with distinct meanings.
         Was "Browse" / "Watch" / "Browse Catalog" / "Tags" — two of four
         had a "Browse" prefix that didn't distinguish them. New scheme:
         Sections (links to taxonomy hubs) / Access (cost / status / library)
         / Catalog (format / country / technique / era) / Tags (genre / kw). */ ''}
    ${/* Sections list removed (site audit #12): it repeated the top navigation. */ ''}
    ${/* Sidebar restructure (post-design-critique): 10 flat filter sections
         collapsed into 3 super-groups so first-time users see WATCH /
         BROWSE / TAGS rather than a wall of options. Each group still
         contains the existing sidebar-section blocks with their counts
         and click handlers — same data, less density. */ ''}
    <div class="sidebar-group">
      <div class="sidebar-group-header">Access</div>
      <div class="sidebar-section"><div class="sidebar-header">Cost</div><div class="filter-list" role="listbox" aria-multiselectable="true" aria-label="Filter by cost to watch">
        <div class="filter-item" data-filter-type="payment-tier" data-filter-value="free" role="option" title="At least one watch link is free (no subscription, no rental)"><span class="name">Free to watch</span><span class="count">${stats.byPaymentTier.free}</span></div>
        <div class="filter-item" data-filter-type="payment-tier" data-filter-value="paid" role="option" title="Available only via subscription, rental, or purchase"><span class="name">Paid only</span><span class="count">${stats.byPaymentTier.paid}</span></div>
        ${stats.byPaymentTier.region > 0 ? `<div class="filter-item" data-filter-type="payment-tier" data-filter-value="region" role="option" title="Region-locked — availability depends on where you watch from"><span class="name">Region-locked</span><span class="count">${stats.byPaymentTier.region}</span></div>` : ''}
      </div></div>
      <div class="sidebar-section"><div class="sidebar-header">Status</div><div class="filter-list" role="listbox" aria-multiselectable="true" aria-label="Filter by watch status">
        <div class="filter-item" data-filter-type="watchable" data-filter-value="true" role="option" title="Films where we surface a watch button — verified or auth-gated"><span class="name">Has Watch Link</span><span class="count">${stats.accessible}</span></div>
        <div class="filter-item" data-filter-type="everything" data-filter-value="true" role="option" title="Also show unreleased titles and mainstream US/Japanese TV series, hidden by default"><span class="name">Show everything</span><span class="count">+${hiddenCount}</span></div>
        <div class="filter-item" data-filter-type="verified" data-filter-value="true" role="option" title="Films with at least one verified, streamable link"><span class="name">Verified Watchable</span><span class="count">${stats.watchable}</span></div>
        <div class="filter-item" data-filter-type="subtitles" data-filter-value="true" role="option"><span class="name">EN Subtitles</span><span class="count">${stats.withSubtitles}</span></div>
      </div></div>
      <div class="sidebar-section"><div class="sidebar-header">Your Library</div><div class="filter-list" role="listbox" aria-multiselectable="true" aria-label="Filter by your saved or watched films">
        <div class="filter-item" data-filter-type="library" data-filter-value="saved" role="option" title="Films you've saved to your library (stored in this browser)"><span class="name">★ Saved</span><span class="count">0</span></div>
        <div class="filter-item" data-filter-type="library" data-filter-value="watched" role="option" title="Films you've marked as watched (stored in this browser)"><span class="name">✓ Watched</span><span class="count">0</span></div>
      </div></div>
      ${stats.platformsSorted && stats.platformsSorted.length > 0 ? `<div class="sidebar-section collapsible"><div class="sidebar-header collapsible-header" data-collapsed="false" role="button" tabindex="0" aria-expanded="true" aria-controls="filter-platform-list">Platform <span class="count">${stats.platformsSorted.length}</span> <span class="collapse-icon" aria-hidden="true">▼</span></div><div id="filter-platform-list" class="filter-list collapsible-content" role="listbox" aria-multiselectable="true" aria-label="Filter by streaming platform">${generateFilterItems(stats.platformsSorted, 'platform')}</div></div>` : ''}
    </div>
    <div class="sidebar-group">
      <div class="sidebar-group-header">Catalog</div>
      <div class="sidebar-section"><div class="sidebar-header">Format</div><div class="filter-list" role="listbox" aria-multiselectable="true" aria-label="Filter by format">
        <div class="filter-item" data-filter-type="format" data-filter-value="Feature" role="option"><span class="name">Feature</span><span class="count">${stats.formats.Feature || 0}</span></div>
        <div class="filter-item" data-filter-type="format" data-filter-value="Short" role="option"><span class="name">Short</span><span class="count">${stats.formats.Short || 0}</span></div>
        <div class="filter-item" data-filter-type="format" data-filter-value="Series" role="option"><span class="name">Series</span><span class="count">${stats.formats.Series || 0}</span></div>
      </div></div>
      <div class="sidebar-section"><div class="sidebar-header">Country <span class="count">${Object.keys(stats.countries).length}</span></div><div class="filter-list" role="listbox" aria-multiselectable="true" aria-label="Filter by country">${generateFilterItems(stats.countriesSorted, 'country')}</div></div>
      <div class="sidebar-section"><div class="sidebar-header">Technique <span class="count">${Object.keys(stats.techniques).length}</span></div><div class="filter-list" role="listbox" aria-multiselectable="true" aria-label="Filter by technique">${generateFilterItems(stats.techniquesSorted, 'technique')}</div></div>
      <div class="sidebar-section"><div class="sidebar-header">Era</div><div class="filter-list" role="listbox" aria-multiselectable="true" aria-label="Filter by decade">${generateFilterItems(stats.decadesSorted.map(d => ({ name: `${d.decade}–${d.decade + 9}`, count: d.count, decade: d.decade })), 'decade')}</div></div>
    </div>
    ${(stats.genresSorted?.length > 0 || stats.keywordsSorted?.length > 0) ? `<div class="sidebar-group">
      <div class="sidebar-group-header">Tags</div>
      ${stats.genresSorted && stats.genresSorted.length > 0 ? `<div class="sidebar-section collapsible"><div class="sidebar-header collapsible-header" data-collapsed="false" role="button" tabindex="0" aria-expanded="true" aria-controls="filter-genre-list">Genre <span class="count">${stats.genresSorted.length}</span> <span class="collapse-icon" aria-hidden="true">▼</span></div><div id="filter-genre-list" class="filter-list collapsible-content" role="listbox" aria-multiselectable="true" aria-label="Filter by genre">${generateFilterItems(stats.genresSorted, 'genre')}</div></div>` : ''}
      ${stats.keywordsSorted && stats.keywordsSorted.length > 0 ? `<div class="sidebar-section collapsible"><div class="sidebar-header collapsible-header" data-collapsed="true" role="button" tabindex="0" aria-expanded="false" aria-controls="filter-keyword-list">Keywords <span class="count">${stats.keywordsSorted.length}</span> <span class="collapse-icon" aria-hidden="true">▶</span></div><div id="filter-keyword-list" class="filter-list collapsible-content collapsed" role="listbox" aria-multiselectable="true" aria-label="Filter by keyword">${generateFilterItems(stats.keywordsSorted, 'keyword')}</div></div>` : ''}
    </div>` : ''}
  </aside>
  <div class="sidebar-overlay" id="sidebar-overlay"></div>
  <main class="content" id="main-content">
    <div class="content-header"><div><h2 class="content-title">From the Collection</h2><span class="content-meta" id="results-count">${defaultFilms.length.toLocaleString()} films</span></div><div class="search-actions"><div class="search-box"><label for="search-input" class="visually-hidden">Search films</label><input type="text" id="search-input" placeholder="Search titles, directors..." aria-describedby="results-count" /></div><button class="mobile-filter-toggle" id="mobile-filter-toggle" aria-label="Open filters">FILTERS</button><button id="random-film-btn" class="random-btn" aria-label="Go to random film">🎲 Random</button></div><div class="keyboard-hints"><kbd>/</kbd> search <kbd>r</kbd> random <kbd>esc</kbd> clear</div></div>
    ${/* Picks panel relocated above the stats bar (rec #2, 2026-05-03). */ ''}
    <div class="active-filters-bar" id="active-filters-bar"><span class="active-filters-label">Filtered:</span></div>
    ${/* First-visit library hint. Hidden by default; library-hint-bootstrap.js
        in the inline script reveals it once per browser via localStorage flag.
        Dismissable via the × — clicking it sets the flag and never shows again. */ ''}
    <div class="library-hint" id="library-hint" hidden>
      <span class="library-hint-text">Click <span class="library-hint-icon" aria-hidden="true">★</span> to save films &middot; <span class="library-hint-icon library-hint-icon--ink" aria-hidden="true">✓</span> to mark watched. Find them later in <strong>Your Library</strong> in the sidebar.</span>
      <button type="button" class="library-hint-dismiss" id="library-hint-dismiss" aria-label="Dismiss hint">&times;</button>
    </div>
    ${generateFilmOfTheDayCard(getFilmOfTheDay(sortedFilms))}
    ${generateHomeRows(films)}
    ${/* Round 9 #5: aria-live="polite" on the wrapper so screen readers
        announce row updates when the user changes filters/search. Polite
        (not assertive) — table changes shouldn't preempt other speech.
        aria-atomic="false" so only the changed rows are announced, not
        the entire table on every keystroke. */ ''}
    <div class="catalog-bar"><h2 class="catalog-bar-title">All films</h2><div class="catalog-bar-controls"><label class="grid-sort"><span class="visually-hidden">Sort films</span><select id="grid-sort"><option value="recommended:desc">Recommended</option><option value="verified:desc">Recently verified</option><option value="confidence:desc">Confidence</option><option value="year:desc">Newest first</option><option value="year:asc">Oldest first</option><option value="title:asc">Title A–Z</option></select></label><div class="view-toggle" role="group" aria-label="Catalog view"><button type="button" class="view-toggle-btn" data-view="grid" aria-pressed="true">Posters</button><button type="button" class="view-toggle-btn" data-view="list" aria-pressed="false">List</button></div></div></div>
    <div id="film-grid" class="poster-grid catalog-grid" aria-live="polite" aria-atomic="false">${initialFilms.map(f => renderCatalogCard(f)).join('')}</div>
    <div class="table-wrapper catalog-table" aria-live="polite" aria-atomic="false"><table class="film-table"><thead><tr><th scope="col" class="col-year sortable active" data-sort="year" tabindex="0" aria-sort="descending">Year <span class="sort-indicator" aria-hidden="true">▼</span></th><th scope="col" class="sortable" data-sort="title" tabindex="0" aria-sort="none">Title <span class="sort-indicator" aria-hidden="true"></span></th><th scope="col">Director / Studio</th><th scope="col" class="col-technique sortable hide-mobile" data-sort="technique" tabindex="0" aria-sort="none">Technique <span class="sort-indicator" aria-hidden="true"></span></th><th scope="col" class="col-runtime hide-mobile">Runtime</th><th scope="col" class="col-confidence hide-mobile">Confidence</th><th scope="col" class="col-watch"><span class="visually-hidden">Watch</span></th></tr></thead><tbody id="film-tbody">${generateTableRows(initialFilms)}</tbody></table></div>
    <div id="no-results" class="no-results" hidden><h3 class="no-results-title">No films match your criteria</h3><p class="no-results-message" id="no-results-detail">Try adjusting your search or filters.</p><button id="clear-all-btn" class="clear-all-btn" hidden>Clear All Filters</button></div>
    ${hasMore ? `<div class="load-more-container"><button id="load-more-btn" class="load-more-btn" data-loaded="${FILMS_PER_PAGE}" data-total="${defaultFilms.length}">Load More <span class="load-more-count">(${defaultFilms.length - FILMS_PER_PAGE} remaining)</span></button></div>` : ''}
  </main>
</div>
${aboutSectionHtml()}
${generateEmailSignupSection()}
<footer class="footer"><div class="footer-inner"><div class="footer-logo">Global Animation Archive</div><div class="footer-links"><a href="#" class="footer-random" id="footer-random-link">🎲 Random</a><a href="mailto:${CORRECTIONS_EMAIL}?subject=${encodeURIComponent('Animation Archive — broken link report')}" class="footer-report">📝 Report broken link</a><a href="feed.xml" class="footer-rss" aria-label="Subscribe to RSS feed of new additions">📡 RSS</a></div><div class="footer-timestamp">BUILD: ${BUILD_TIMESTAMP}</div></div><div class="footer-license"><p>Catalog data is licensed <a href="${LICENSE.url}" target="_blank" rel="noopener">${LICENSE.shortName}</a> &mdash; cite as &ldquo;${LICENSE.attribution}&rdquo;. Films and poster images are &copy; their respective rights-holders.${POSTER_ATTRIBUTION} <a href="license.html">Full terms</a>.</p></div></footer>
<button class="back-to-top" aria-label="Back to top">↑</button>
<!-- Round 9 #4: relative path (no leading /) so the catalog loads regardless of how the site is served — file://, Live Server with project-root, npx serve dist, Netlify. Only injected on the homepage; sub-pages don't filter. -->
<script>window.__CATALOG_URL=${JSON.stringify(ASSET_URLS.filmsIndex)}</script>
<script src="${ASSET_URLS.app}" defer></script>
<!-- Catalog (films-index.js, ~280KB gz) is now lazy-loaded by app.js on
     first interaction or after 2s of idle — see ensureCatalog() in
     generateJS(). Most homepage visitors browse the SSR'd 50 rows and
     click into a film without needing the catalog at all. -->
</body></html>`;
}

/**
 * Batch D: Performance split.
 *
 * The film catalog used to ride inline inside index.html (~2.1MB of JSON
 * bloating every HTML response with max-age=0). We now emit it as a
 * standalone films-index.js that:
 *
 *   1. Is served with its own cache policy (1h must-revalidate), so repeat
 *      visits revalidate fast without re-downloading the catalog on every
 *      HTML response.
 *   2. Ships a trimmed watchLinks schema (only url / platform / status —
 *      the three fields app.js actually reads), cutting the payload ~31%.
 *   3. Loads with `defer`, so the initial 50 server-rendered rows paint
 *      before the script even parses.
 *
 * Kept as window globals so app.js needs no compat shim.
 */
function buildFilmsIndexJs(sortedFilms, studios, directorsData) {
  const studioIndex = new Map(studios.map((st, i) => [st.id, i]));
  const slimFilms = sortedFilms.map(f => ({
    // Full page id. It was truncated to 8 chars (2026-04-26 perf trim), but Notion ids created in one
    // batch share their first 8 chars (484 films across 10 prefixes), and the library stores the full id
    // from server-rendered pages: saving a film marked dozens of others, and the Saved filter missed
    // films saved on their own page. URLs still use the first 8 chars (filmHref slices).
    id: f.id,
    title: f.titleEnglish,
    original: f.originalTitle,
    year: f.year,
    country: f.country,
    director: f.director,
    // Clean studio credits: a plain name, or the studio's index in STUDIOS_DATA when it has a page
    // ([name, index] when the credit is spelled differently from the page).
    studios: studioCredits(f).map(c => !c.studio ? c.name : c.name === c.studio.name ? studioIndex.get(c.studio.id) : [c.name, studioIndex.get(c.studio.id)]),
    technique: f.technique,
    format: f.format,
    runtime: f.runtime,
    confidence: f.confidence,
    // Trim watchLinks to just the fields app.js reads. Preserves the
    // {url, platform, status} shape so renderRow / platform filter /
    // watchable filter / watch button all keep working unchanged.
    watchLinks: Array.isArray(f.watchLinks)
      ? f.watchLinks.map(l => ({ url: l.url, platform: l.platform, status: l.status, accessType: l.accessType || undefined }))   // accessType drives the Free / Paid / Region filter
      : [],
    hasSubtitles: f.hasSubtitles,
    // Poster file stem + dominant colour, only for films with art
    // (file stem is the full page id, so it can't be derived from id8).
    px: f.poster && f.poster.file ? f.poster.file.replace(/\.webp$/, '') : undefined,
    pc: f.poster && f.poster.file ? f.poster.color : undefined,
    // K1 default-hidden flags and latest verification date (sort: Recently verified)
    u: isUnreleased(f) ? 1 : undefined,
    m: isMainstreamTV(f) ? 1 : undefined,
    lv: (f.watchLinks || []).filter(l => l && l.status === 'Verified' && l.lastVerified).map(l => l.lastVerified).sort().pop() || undefined,
    genres: f.genres || []
    // keywords lazy-loaded 2026-04-26 (perf trim): pulled out of the slim
    // catalog (~111 KB raw / ~30 KB gz off the critical path) and emitted
    // as ./dist/keywords-index.json. Client fetches it on first need
    // (search keystroke or keyword-filter activation) — see loadKeywords()
    // in generateJS. ~80% of users never trigger that path.
    // studioEntities / directorEntities dropped 2026-04-26 (perf trim):
    // ~339 KB raw / ~85 KB gz saved. Client-side getDirectorLinks /
    // getStudioLinks already have a name-lookup fallback against
    // STUDIOS_DATA / DIRECTORS_DATA, which handles every director/studio
    // with a unique name (~99% of the catalog). Risk: same-named
    // directors (~5-10 in audit-report.json) get the wrong entity link.
    // Server-side templates (renderRow, related films, entity pages)
    // continue using the full film object via the `films` module-level
    // variable and are unaffected.
  }));

  const slimStudios = studios.map(s => ({
    id: s.id,
    name: s.name,
    slug: slugify(s.name) + '-' + s.id.slice(0, 8)
  }));

  const slimDirectors = directorsData.map(d => ({
    id: d.id,
    name: d.name,
    slug: slugify(d.name) + '-' + d.id.slice(0, 8)
  }));

  return `/* Global Animation Archive — client catalog. Generated ${BUILD_DATE}. */
window.ALL_FILMS_DATA=${JSON.stringify(slimFilms)};
window.STUDIOS_DATA=${JSON.stringify(slimStudios)};
window.DIRECTORS_DATA=${JSON.stringify(slimDirectors)};
`;
}

/**
 * Map of recognized research-source names → homepage URL.
 * researchSources is curator-authored free text; this dictionary catches
 * the common publications and turns each chip into a clickable citation,
 * which materially improves credibility for academic / journalistic
 * readers. Unknown source names stay as plain-text spans.
 *
 * Match is case-insensitive and substring-based ("Reddit r/animation"
 * matches "Reddit"; "Wikipedia (English)" matches "Wikipedia").
 */
const SOURCE_URL_MAP = [
  // Animation industry press
  ['Animation Magazine',     'https://www.animationmagazine.net'],
  ['Cartoon Brew',           'https://www.cartoonbrew.com'],
  ['Animation World Network','https://www.awn.com'],
  ['Animation Obsessive',    'https://animationobsessive.substack.com'],
  // Anime/manga press
  ['Anime News Network',     'https://www.animenewsnetwork.com'],
  ['Crunchyroll News',       'https://www.crunchyroll.com/news'],
  ['MyAnimeList',            'https://myanimelist.net'],
  // General film press
  ['Variety',                'https://variety.com'],
  ['Hollywood Reporter',     'https://www.hollywoodreporter.com'],
  ['Deadline',               'https://deadline.com'],
  ['Indiewire',              'https://www.indiewire.com'],
  ['Screen Daily',           'https://www.screendaily.com'],
  ['Screen Rant',            'https://screenrant.com'],
  // Reference databases
  ['Wikipedia',              'https://en.wikipedia.org'],
  ['IMDb',                   'https://www.imdb.com'],
  ['IMDB',                   'https://www.imdb.com'],
  ['Letterboxd',             'https://letterboxd.com'],
  // Video / community
  ['YouTube',                'https://www.youtube.com'],
  ['Vimeo',                  'https://vimeo.com'],
  ['BiliBili',               'https://www.bilibili.com'],
  ['Bilibili',               'https://www.bilibili.com'],
  ['Reddit',                 'https://www.reddit.com'],
  ['Facebook',               'https://www.facebook.com'],
  ['X/Twitter',              'https://twitter.com'],
  ['Twitter',                'https://twitter.com'],
  // Studio / national archives
  ['NFB',                    'https://www.nfb.ca'],
  ['Internet Archive',       'https://archive.org'],
  ['Animatsiya.net',         'https://www.animatsiya.net'],
];

function linkifySource(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  for (const [name, url] of SOURCE_URL_MAP) {
    // Case-insensitive substring match — "Reddit r/animation" → Reddit URL
    if (trimmed.toLowerCase().includes(name.toLowerCase())) {
      return `<a href="${url}" class="source-chip" target="_blank" rel="noopener">${escapeHtml(trimmed)}</a>`;
    }
  }
  return `<span class="source-chip source-chip--plain">${escapeHtml(trimmed)}</span>`;
}


// ---------- Search titles & descriptions ----------
// What people type: "<title> <year> animated film", "where to watch <title>",
// "<country> animation". Titles put those words first and stay near 60
// characters (Google cuts longer ones and shows the site name itself);
// descriptions lead with the facts and where to watch, then the synopsis,
// cut at a word boundary.
const THE_COUNTRIES = new Set(['Netherlands', 'USA', 'United States', 'UK', 'United Kingdom', 'UAE', 'Philippines', 'Czech Republic', 'Soviet Union', 'Dominican Republic', 'Democratic Republic of the Congo', 'Central African Republic', 'Ivory Coast', 'Bahamas', 'Gambia', 'Maldives']);
const fromCountry = c => c ? `${THE_COUNTRIES.has(c) ? 'the ' : ''}${c}` : '';
function cutWords(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6)).replace(/[\s,;:–—-]+$/, '') + '…';
}
function filmKind(film) {
  const f = film.format === 'Series' ? 'animated series' : film.format === 'Short' ? 'animated short' : film.format === 'Feature' ? 'animated feature' : 'animated film';
  return f;
}
function filmSearchTitle(film) {
  const name = `${film.titleEnglish || 'Untitled'}${film.year ? ` (${film.year})` : ''}`;
  const kind = filmKind(film);
  const options = [
    `${name} — ${kind} from ${fromCountry(film.country)}`,
    `${name} — ${kind}`,
    name,
  ].filter(o => !o.endsWith('from '));
  return options.find(o => o.length <= 66) || options[options.length - 1];
}
function filmSearchDescription(film) {
  const techs = (film.technique || []).filter(t => t && !/unknown|other/i.test(t));
  const orig = film.originalTitle && film.originalTitle !== 'N/A' && film.originalTitle !== film.titleEnglish ? `${film.originalTitle} (${film.titleEnglish})` : (film.titleEnglish || 'Untitled');
  const by = film.director && !/^(unknown|n\/a)$/i.test(film.director) ? ` by ${film.director.split(',').slice(0, 2).join(' and ').trim()}` : '';
  let lead = `${orig}${film.year ? `, ${film.year}` : ''}: ${techs.length ? techs.slice(0, 2).join(' / ') + ' ' : ''}${filmKind(film).replace('animated ', 'animated ')}${film.country ? ` from ${fromCountry(film.country)}` : ''}${by}.`;
  const links = (film.watchLinks || []).filter(isVisible);
  const free = links.filter(l => /free/i.test(l.accessType || '')).map(l => l.platform);
  const where = links.length
    ? (free.length ? ` Watch free on ${[...new Set(free)].slice(0, 2).join(' and ')}.` : ` Where to watch: ${[...new Set(links.map(l => l.platform))].slice(0, 2).join(', ')}.`)
    : '';
  return cutWords(`${lead}${where} ${film.synopsis || ''}`, 158);
}

const UX_FIXES_CSS = `.main-nav a{padding:10px 12px;letter-spacing:.12em}.main-nav-links{gap:0}.main-nav-links{gap:0}@media(min-width:901px){.nav-search input{width:190px}}@media(max-width:600px){.masthead-top .masthead-back{display:none}.detail-hero-flex{flex-direction:row;flex-wrap:nowrap;gap:16px;align-items:flex-start}.detail-poster{flex:0 0 108px;max-width:108px;margin:0}.detail-poster figcaption{font-size:10px}.detail-hero-flex .detail-header{flex:1;min-width:0;gap:12px}.detail-header .detail-title-section{order:-1}.detail-year-block{padding:8px 12px;gap:8px;justify-content:flex-start}.detail-year{font-size:24px}.detail-title{font-size:26px;line-height:1.15}}`;

function generateFilmPage(film) {
  const techniques = film.technique?.join(', ') || 'Unknown';
  const specs = [film.format, film.color, film.sound].filter(Boolean).join(' · ');
  const description = film.synopsis || `${film.titleEnglish || 'Animated film'} (${film.year || 'Year unknown'}) - ${techniques} animation from ${film.country || 'Unknown country'}`;

  // Artwork: every film with a poster gets the same 2:3 card beside its
  // header, with a source credit for auto-sourced images.
  const poster = film.poster;
  const posterHeroOpen = poster
    ? `<div class="detail-hero-flex">
    <figure class="detail-poster">${posterFrame(film, '../', { lazy: false })}${POSTER_CREDIT[poster.source] ? `<figcaption>${POSTER_CREDIT[poster.source]}</figcaption>` : ''}</figure>`
    : '';
  const posterHeroClose = poster ? `</div>` : '';
  
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(filmSearchTitle(film))}</title>
<meta name="description" content="${escapeHtml(filmSearchDescription(film))}">
<link rel="canonical" href="${SITE_URL}/${getFilmUrl(film)}">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="video.movie">
<meta property="og:title" content="${escapeHtml(film.titleEnglish || 'Untitled')} (${film.year || '?'})">
<meta property="og:description" content="${escapeHtml(filmSearchDescription(film))}">
<meta property="og:url" content="${SITE_URL}/${getFilmUrl(film)}">
<meta property="og:site_name" content="Global Animation Archive">
${film.poster && film.poster.file
  ? `<meta property="og:image" content="${SITE_URL}/posters/${film.poster.file}">
<meta property="og:image:type" content="image/webp">
<meta property="og:image:width" content="${POSTER_CARD_W}">
<meta property="og:image:height" content="${POSTER_CARD_H}">
<meta property="og:image:alt" content="${escapeHtml(film.titleEnglish || 'Untitled')} poster">`
  : `<meta property="og:image" content="${OG_IMAGE}">\n<meta property="og:image:alt" content="Global Animation Archive">`}
${film.year ? `<meta property="video:release_date" content="${film.year}">` : ''}

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(film.titleEnglish || 'Untitled')} (${film.year || '?'})">
<meta name="twitter:description" content="${escapeHtml(description.substring(0, 200))}">
<meta name="twitter:image" content="${film.poster && film.poster.file ? `${SITE_URL}/posters/${film.poster.file}` : OG_IMAGE}">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${generateFilmJsonLd(film)}</script>

${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', null)}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Films', url: 'index.html' },
  { label: film.titleEnglish || 'Untitled' }
], '../')}
<main class="detail-page" id="main-content">
  <article>
  ${posterHeroOpen}<div class="detail-header">
    <div class="detail-year-block"><div class="detail-year">${film.year || '?'}</div><div class="detail-country">${getCountryCode(film.country)}</div></div>
    <div class="detail-title-section">
      <div class="detail-technique">${escapeHtml(techniques.toUpperCase())}</div>
      <h1 class="detail-title">${escapeHtml(film.titleEnglish) || 'Untitled'}</h1>
      ${film.originalTitle ? `<div class="detail-original">${renderOriginalTitle(film.originalTitle, film.country)}</div>` : ''}
      <div class="detail-credits">${getDirectorLink(film, '../') ? `Directed by <strong>${getDirectorLink(film, '../')}</strong><br>` : ''}${getStudioLink(film, '../') ? `Produced by <strong>${getStudioLink(film, '../')}</strong>` : ''}${shortRuntime(film.runtime) ? ` · ${escapeHtml(shortRuntime(film.runtime))}` : ''}</div>
    </div>
    <div class="detail-actions">${(() => {
      // Gated-aware CTA: same partitioning as renderRow (build-site.js
      // WATCHABLE_STATUSES / GATED_STATUSES) so a Restricted Plex link
      // doesn't render as a verified-playback "▶ WATCH NOW" promise.
      // Inline lock SVG to dodge cross-OS emoji rendering inconsistency.
      const link = getBestWatchLink(film);
      if (!link) {
        // Round 9 #6: real mailto: with film title pre-filled. Was a dead
        // #report-form anchor that scrolled nowhere. The body parameter
        // gives the user a starting message so they don't face a blank email.
        const subj = encodeURIComponent(`Watch link for ${film.titleEnglish || 'this film'}`);
        const body = encodeURIComponent(`Hi — I have a watch link suggestion for ${film.titleEnglish || 'this film'} (${film.year || ''}):\n\nURL: \nPlatform: \nNotes: \n\nThanks!`);
        return `<a href="mailto:${CORRECTIONS_EMAIL}?subject=${subj}&body=${body}" class="detail-suggest-link" aria-label="Help us find a watch link for ${escapeHtml(film.titleEnglish || 'this film')}">Help us find a watch link →</a>`;
      }
      const lockSvg = `<svg width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" class="lock-icon"><rect x="2.5" y="6" width="7" height="5" rx="0.5"/><path d="M4 6V4a2 2 0 014 0v2"/></svg>`;
      const gated = isGated(link);
      const cls = gated ? 'detail-watch-btn detail-watch-btn-gated' : 'detail-watch-btn';
      // Round 9 #2: platform name wrapped in .detail-watch-platform so the
      // truncation point at narrow widths is the platform (replaceable
      // with a tap-to-open) rather than the verb. Round 8 #5 had the
      // ellipsis on the button itself, which clipped "OPEN ON ARCH…"
      // and lost where the user was going.
      // Rec #3 (2026-05-03): drop forced uppercase; preserve source casing
      // of platform names. "Watch on Crunchyroll" / "Open on Internet Archive"
      // reads as a sentence; the previous "WATCH ON CRUNCHYROLL" shouted.
      // Link clarity (Dec 2026): the platform's real name (never "Other"), and one plain line under the
      // button: cost · where it plays · subtitles · which site opens.
      const x = explainLink(link);
      const label = gated
        ? `${lockSvg}<span class="detail-watch-prefix">Open on</span> <span class="detail-watch-platform">${escapeHtml(x.name)}</span>`
        : `<span class="detail-watch-prefix">▶ Watch on</span> <span class="detail-watch-platform">${escapeHtml(x.name)}</span>`;
      const aria = `${gated ? 'Open' : 'Watch'} ${escapeHtml(film.titleEnglish || 'this film')} on ${escapeHtml(x.title)}${gated ? ' Sign-in or subscription may be required.' : ''}`;
      const facts = [x.summary, `opens ${x.host || 'an external site'}`].filter(Boolean).join(' · ');
      return `<a href="${escapeHtml(link.url)}" class="${cls}" target="_blank" rel="noopener" aria-label="${aria}">${label}</a><span class="detail-watch-facts">${escapeHtml(facts)}</span>`;
    })()}${renderLibraryButtons(film)}</div>
  </div>${posterHeroClose}
  <div class="detail-body">
    <div class="detail-content">
      ${/* Watch links lifted above the prose 2026-04-25 — primary user
            intent on a film page is "where can I watch this", not
            "tell me about it". The card has its own visual treatment
            (cream box, crimson left border) so it doesn't disrupt the
            editorial rhythm of the prose sections below. */ ''}
      ${/* Section order is editorial, not alphabetical:
          1. Watch (only if 2+ links — a multi-link film earns the body card)
          2. Synopsis     — the hook
          3. Background   — the scholarship (renamed from "Historical Context"
                            for less academic stiffness; reads better as a section header)
          4. Production   — structured-but-prose credits (renamed from "Key Credits")
          5. Curator's Notes — explicit attribution of the curator's voice;
                            reads as commentary rather than encyclopedic fact
          6. Research Sources — citations + methodology link
          7. Tags         — genre / keyword chips
        Each section uses <h2> for a flat hierarchy under the page <h1>;
        the optional dek (italic prose-font subtitle) gives a one-line frame
        without burdening every section with one when the prose is its own
        introduction. */ ''}
      ${generateWatchLinksSection(film)}
      ${film.synopsis ? `<section class="detail-section"><h2>Synopsis</h2><p>${escapeHtml(film.synopsis)}</p></section>` : ''}
      ${film.historicalContext ? `<section class="detail-section"><h2>Background</h2><p class="section-dek">Where this film sits in the moment that produced it.</p><p>${escapeHtml(film.historicalContext)}</p></section>` : ''}
      ${film.keyCredits ? `<section class="detail-section detail-section--credits"><h2>Production</h2><p>${escapeHtml(film.keyCredits)}</p></section>` : ''}
      ${film.notes ? `<section class="detail-section detail-section--curator"><h2>Curator's Notes</h2><p class="section-dek">Working notes from the catalog &mdash; corrections welcome.</p><p>${escapeHtml(film.notes)}</p></section>` : ''}
      ${film.researchSources ? (() => {
        const sources = splitTopLevel(film.researchSources);
        const chips = sources.map(linkifySource).join('');
        return `<section class="research-sources detail-section" id="film-sources"><h2>Research Sources</h2><p class="section-dek">${sources.length} ${sources.length === 1 ? 'source' : 'sources'} consulted; clickable where the publication has a stable home.</p><p class="sources-list">${chips}</p><p class="sources-disclaimer">Sources are curator-attested; click-through where verifiable. The catalog cross-references multiple sources where possible &mdash; see <a href="../about.html">methodology</a>.</p></section>`;
      })() : ''}
      ${!film.synopsis && !film.historicalContext && !film.keyCredits && !film.notes ? `<div class="empty-state"><p class="empty-state-message">No detailed information available yet.</p><a href="mailto:${CORRECTIONS_EMAIL}?subject=${encodeURIComponent('Details for ' + (film.titleEnglish || 'this film'))}&body=${encodeURIComponent('Hi — I have details to contribute for ' + (film.titleEnglish || 'this film') + ' (' + (film.year || '') + '):\n\nSynopsis:\nBackground:\nProduction:\nCurator notes:\nSources:\n\nThanks!')}" class="empty-state-cta">Help us add details for this film →</a></div>` : ''}
      ${generateFilmTags(film)}
    </div>
    <aside class="detail-data-panel" aria-label="Film metadata">
      <div class="data-panel-title">Film Data</div>
      <dl class="data-list">
      <div class="data-row"><dt class="data-label">Technique</dt><dd class="data-value">${escapeHtml(techniques)}</dd></div>
      <div class="data-row"><dt class="data-label">Format</dt><dd class="data-value">${escapeHtml(specs) || '—'}</dd></div>
      ${film.studioEntities && film.studioEntities.length > 0 ? `<div class="data-row"><dt class="data-label">Studio</dt><dd class="data-value">${film.studioEntities.map(s => { const studio = studioMap.get(s.id); return studio ? `<a href="../${getStudioUrl(studio)}">${escapeHtml(s.name)}</a>` : escapeHtml(s.name); }).join(', ')}</dd></div>` : film.studio ? `<div class="data-row"><dt class="data-label">Studio</dt><dd class="data-value">${escapeHtml(film.studio)}</dd></div>` : ''}
      ${film.directorEntities && film.directorEntities.length > 0 ? `<div class="data-row"><dt class="data-label">Director</dt><dd class="data-value">${film.directorEntities.map(d => { const director = directorMap.get(d.id); return director ? `<a href="../${getDirectorUrl(director)}">${escapeHtml(d.name)}</a>` : escapeHtml(d.name); }).join(', ')}</dd></div>` : ''}
      ${film.seriesEntities && film.seriesEntities.length > 0 ? `<div class="data-row"><dt class="data-label">Part of</dt><dd class="data-value">${film.seriesEntities.map(s => { const series = seriesMap.get(s.id); return series ? `<a href="../${getSeriesUrl(series)}">${escapeHtml(s.name)}</a>` : escapeHtml(s.name); }).join(', ')}</dd></div>` : ''}
      ${film.sourceMaterial ? (() => {
        // Round 9 #6: Source values can be 200+ chars (manga serialization
        // history, etc) — too long for a key/value row. Truncate at 60
        // chars in the panel; full string lives in the title attribute
        // for hover. Curators who want long-form provenance should add it
        // to the body Notes/Historical Context sections.
        const src = film.sourceMaterial;
        const truncated = src.length > 60 ? src.slice(0, 60).trimEnd() + '…' : src;
        const titleAttr = src.length > 60 ? ` title="${escapeHtml(src)}"` : '';
        return `<div class="data-row"><dt class="data-label">Adapted from</dt><dd class="data-value"${titleAttr}>${escapeHtml(truncated)}</dd></div>`;
      })() : ''}
      ${film.runtime ? `<div class="data-row"><dt class="data-label">Runtime</dt><dd class="data-value">${escapeHtml(film.runtime)}</dd></div>` : ''}
      <div class="data-row"><dt class="data-label">Confidence</dt><dd class="data-value confidence-pips">${confidenceToPips(film.confidence)}</dd></div>
      ${film.researchSources ? (() => {
        const count = splitTopLevel(film.researchSources).length;
        return `<div class="data-row"><dt class="data-label">Sources</dt><dd class="data-value"><a href="#film-sources" class="data-value-link">${count} cited &darr;</a></dd></div>`;
      })() : ''}
      <div class="data-row"><dt class="data-label">Updated</dt><dd class="data-value">${film.lastUpdated?.split('T')[0] || '—'}</dd></div>
      </dl>
      ${(() => { const imdb = getValidUrl(film.imdb); const letterboxd = getValidUrl(film.letterboxd); const wikipedia = getValidUrl(film.wikipedia); return (imdb || letterboxd || wikipedia) ? `<nav class="data-links" aria-label="External links">${imdb ? `<a href="${escapeHtml(imdb)}" class="data-link" target="_blank" rel="noopener">IMDb</a>` : ''}${letterboxd ? `<a href="${escapeHtml(letterboxd)}" class="data-link" target="_blank" rel="noopener">Letterboxd</a>` : ''}${wikipedia ? `<a href="${escapeHtml(wikipedia)}" class="data-link" target="_blank" rel="noopener">Wikipedia</a>` : ''}</nav>` : ''; })()}
    </aside>
  </div>
  </article>
  ${generateRelatedFilmsSection(film)}
</main>
${generateFooter('../')}
${generateLibraryButtonScript()}
</body></html>`;
}

// Round 16 #1: extracted shared design-token block. Was hand-mirrored in two
// places (generateCSS main styles + generate404Page inline styles). Round 15's
// --ink-faint deletion silently failed to propagate to the 404 because the
// inline copy was orphaned. Now both surfaces consume the same source — any
// token change here flows automatically. KEEP the comment markers in :root
// (they're useful for grep) but the actual values live in this single helper.
function coreDesignTokens() {
  return `:root{
/* Round 15 ancillary: --cream-dark powers .active-filters-bar background. --rule-dark powers .film-table th + .filter-item:hover. Both look stagnant in selector counts but are doing real work — keep. */
--cream:#f8f6f1;--cream-dark:#eae6dd;--paper:#fffef9;--ink:#1c1917;--ink-light:#44403c;--ink-muted:#6b655e;
/* Round 15 #1: --ink-faint was a perceptual twin of --ink-muted (Δ G+1 B+2). Deleted; 13 refs migrated. */
--rule:#d6d3d1;--rule-dark:#a8a29e;--accent:#9f1239;--accent-on-dark:#fb7185;--data-bg:#f3f1ec;--mono:'JetBrains Mono',monospace;
/* Round 15 #2: badge tokens — replace inline style="background:#hex" emitted in watch-link cards. */
--badge-free:#22c55e;--badge-ads:#eab308;--badge-sub:#3b82f6;--badge-rent:#f97316;--badge-buy:#ef4444;--badge-disc:#6b7280;--badge-region:#8b5cf6;
/* Round 14 #1/#2: type scale — page/section heroes + body/data tokens. */
--type-page-hero:42px;--type-section-hero:22px;
--type-body:16px;--type-body-sm:14px;--type-meta:13px;
--type-data:12px;--type-data-sm:12px;--type-data-xs:12px;
/* Audit-rec #2 (2026-05-03): display-tier scale — promoted to tokens after the system audit found the same 38px / 48px / 28px / 22px declarations duplicated 5+ times across hero/title elements with separate mobile media queries. Single source of truth. xl powers facet-hero stat values; lg powers H1 / facet-hero-name / detail-title; md powers .facet-section-title and .stats-bar headline value; sm powers entity-bio-title and other secondary section headings. */
--type-display-xl:48px;--type-display-lg:38px;--type-display-md:28px;--type-display-sm:22px;
/* Round 13 #1: spacing scale + outlined-button border width. */
--space-1:4px;--space-2:8px;--space-3:12px;--space-4:16px;--space-5:24px;--space-6:32px;--space-7:48px;
--border-emphasis:1.5px;
/* Round 14 ancillary: font-family tokens. Mirrors --mono. */
--font-display:'Playfair Display',serif;--font-prose:'Source Serif 4',serif;
}`;
}

function generateCSS() { return generateBaseCSS() + SITE_NAV_CSS + UX_FIXES_CSS; }
function generateBaseCSS() {
  return `*{margin:0;padding:0;box-sizing:border-box}${coreDesignTokens()}
html{scroll-behavior:smooth}body{font-family:var(--font-prose);background:var(--cream);color:var(--ink);font-size:var(--type-body-sm);line-height:1.6;-webkit-font-smoothing:antialiased}a{color:inherit}.skip-link{position:absolute;top:-40px;left:0;background:var(--ink);color:var(--cream);padding:var(--space-2) var(--space-4);z-index:1000;font-family:var(--mono);font-size:var(--type-data);text-decoration:none}.skip-link:focus{top:0}.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.masthead{background:var(--paper);border-bottom:1px solid var(--rule)}.masthead-top{display:flex;justify-content:space-between;align-items:center;padding:10px var(--space-6);border-bottom:1px solid var(--rule);font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}.masthead-main{text-align:center;padding:28px var(--space-6) var(--space-5)}.masthead-title{font-family:var(--font-display);font-size:36px;font-weight:400;letter-spacing:.02em;margin-bottom:var(--space-1)}.masthead-subtitle{font-family:var(--font-prose);font-size:var(--type-meta);font-style:italic;color:var(--ink-muted)}.stats-bar{background:var(--ink);color:var(--cream);font-family:var(--mono);font-size:var(--type-data-sm);display:flex}.stat-block{flex:1;padding:var(--space-2) 20px;border-right:1px solid rgba(255,255,255,.15);display:flex;justify-content:space-between;align-items:baseline;gap:var(--space-3)}.stat-block:last-child{border-right:none}.stat-label{opacity:.6;text-transform:uppercase;letter-spacing:.1em;font-size:var(--type-data-xs)}.stat-value{font-size:var(--type-meta);font-weight:600}.stat-block--headline{flex:1.6;background:linear-gradient(90deg,rgba(159,18,57,.18) 0%,rgba(159,18,57,.04) 100%);padding-top:var(--space-3);padding-bottom:var(--space-3);position:relative;border-left:3px solid var(--accent)}.stat-block--headline::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--accent)}.stat-block--headline .stat-label{opacity:1;color:var(--accent-on-dark);font-weight:700}.stat-block--headline .stat-value{font-size:28px;font-weight:700;color:var(--cream)}.main-nav{display:flex;justify-content:center;gap:var(--space-2);padding:0 var(--space-4);background:var(--cream);border-bottom:2px solid var(--ink);flex-wrap:wrap}.main-nav a{display:inline-flex;align-items:center;min-height:44px;padding:10px var(--space-4);font-size:var(--type-data-sm);letter-spacing:.15em;text-transform:uppercase;text-decoration:none;color:var(--ink-light);font-weight:500;transition:color .2s}.main-nav a:hover,.main-nav a.active{color:var(--accent)}.main-layout{display:grid;grid-template-columns:260px 1fr;min-height:calc(100vh - 200px)}.sidebar{background:var(--paper);border-right:1px solid var(--rule);font-family:var(--mono);font-size:var(--type-data)}.sidebar-group{border-bottom:1px solid var(--rule)}.sidebar-group-header{padding:var(--space-3) var(--space-4);background:var(--ink);color:var(--cream);font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.15em;text-transform:uppercase;font-weight:600}.browse-nav{display:flex;flex-direction:column}.browse-link{display:flex;align-items:center;padding:var(--space-3) var(--space-4);min-height:44px;box-sizing:border-box;font-family:var(--mono);font-size:var(--type-data);color:var(--ink-light);text-decoration:none;border-bottom:1px solid var(--rule);transition:background .15s,color .15s}.browse-link:last-child{border-bottom:none}.browse-link:hover{background:var(--cream);color:var(--accent)}.browse-link:focus{outline:2px solid var(--accent);outline-offset:-2px;color:var(--accent)}.browse-arrow{margin-right:var(--space-2);color:var(--ink-muted)}.browse-link:hover .browse-arrow{color:var(--accent)}.browse-link .count{margin-left:auto;color:var(--ink-muted);font-size:var(--type-data-sm)}.sidebar-section{border-bottom:1px solid var(--rule)}.sidebar-header{padding:var(--space-3) var(--space-4);background:var(--data-bg);font-size:var(--type-data-xs);letter-spacing:.15em;text-transform:uppercase;color:var(--ink-muted);display:flex;justify-content:space-between;border-bottom:1px solid var(--rule)}/* Round 9 #5: removed .query-display / .query-label / .query-tags / .query-tag rules. The sidebar block they styled is gone — single source of truth for active filters is the above-table .active-filters-bar. */.filter-list{max-height:none;overflow:visible}
.filter-list .filter-item.is-overflow{display:none}
.filter-list.is-expanded .filter-item.is-overflow{display:flex}.filter-item.is-overflow.active{display:flex}.filter-list.is-searching .filter-item{display:none}.filter-list.is-searching .filter-item.is-match{display:flex}.filter-find{display:block;width:calc(100% - 2*var(--space-4));margin:6px var(--space-4);padding:8px 10px;min-height:40px;font-family:var(--mono);font-size:var(--type-data-sm);border:1px solid var(--rule,#ccc);background:transparent;color:inherit;box-sizing:border-box}
.filter-more{display:block;width:100%;text-align:left;padding:6px var(--space-4);font-family:var(--mono);font-size:var(--type-data-sm);color:var(--accent);background:none;border:0;cursor:pointer}
.filter-more:hover{text-decoration:underline}.filter-item{display:flex;justify-content:space-between;align-items:center;min-height:44px;padding:10px var(--space-4);cursor:pointer;transition:background .15s;border-left:3px solid transparent}.filter-item:hover{background:var(--cream);border-left-color:var(--rule-dark)}.filter-item:focus{outline:2px solid var(--accent);outline-offset:-2px}.filter-item.active{background:var(--cream);border-left-color:var(--accent)}.filter-item .name{color:var(--ink-light)}.filter-item.active .name{color:var(--ink);font-weight:500}.filter-item.is-zero{opacity:.45}.filter-item .count{color:var(--ink-muted)}.content{background:var(--cream)}.content-header{display:flex;justify-content:space-between;align-items:center;padding:var(--space-4) var(--space-6);border-bottom:1px solid var(--rule);background:var(--paper)}.content-title{font-family:var(--font-display);font-size:20px;font-weight:400}.content-meta{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}.search-box input{padding:10px var(--space-4);border:1px solid var(--rule);background:var(--cream);font-family:var(--mono);font-size:var(--type-data);width:280px}.search-box input:focus{outline:2px solid var(--accent);outline-offset:-2px;border-color:var(--ink)}.table-wrapper{overflow-x:auto}.film-table{width:100%;border-collapse:collapse;font-size:var(--type-meta)}.film-table thead{position:sticky;top:0;z-index:10;transition:box-shadow .2s}.film-table thead.is-sticky{box-shadow:0 2px 8px rgba(0,0,0,.1)}.film-table th{background:var(--data-bg);padding:var(--space-3) var(--space-4);text-align:left;font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.1em;text-transform:uppercase;color:var(--ink-muted);border-bottom:2px solid var(--rule-dark);font-weight:600}.col-year{width:90px}.col-country{width:100px}.col-technique{width:100px}.col-runtime{width:70px}.col-confidence{width:90px}.col-watch{width:110px}.masthead-back{color:inherit;text-decoration:none}.masthead-back:hover,.masthead-back:focus{color:var(--accent);outline:none}.lock-icon{flex-shrink:0}[hidden]{display:none!important}.film-table td{padding:var(--space-4);border-bottom:1px solid var(--rule);vertical-align:top;background:var(--paper)}.film-table tr:hover td{background:var(--cream)}.film-table tr.hidden{display:none}.table-year{font-family:var(--font-display);font-size:24px;font-weight:500;color:var(--ink);line-height:1}.table-country{font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);margin-top:var(--space-1);letter-spacing:.05em}.table-title{font-family:var(--font-display);font-size:18px;font-weight:500;margin-bottom:var(--space-1);line-height:1.3;text-decoration:none;display:block}.table-title:hover{color:var(--accent)}.table-title:focus{outline:2px solid var(--accent);outline-offset:2px}.table-original{font-family:var(--font-prose);font-size:var(--type-meta);font-style:italic;color:var(--ink-muted)}.table-meta{font-size:var(--type-data);color:var(--ink-light);line-height:1.7}.table-meta strong{font-weight:500;color:var(--ink)}.table-technique{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--accent);font-weight:500}.table-runtime{font-family:var(--mono);font-size:var(--type-data);color:var(--ink-light)}.confidence-pips{font-family:var(--mono);font-size:var(--type-body-sm);letter-spacing:2px}.confidence-pips .filled{color:var(--accent)}.confidence-pips .empty{color:var(--rule)}.watch-cell{text-align:right}.watch-btn{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-2);background:var(--ink);color:var(--cream);padding:var(--space-3) calc(var(--space-3) + var(--space-1));min-height:44px;box-sizing:border-box;font-family:var(--mono);font-size:var(--type-data-sm);font-weight:500;letter-spacing:.05em;text-decoration:none;transition:background .2s}.watch-btn:hover,.watch-btn:focus{background:var(--accent)}.subs-badge{display:block;margin-top:var(--space-2);font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted)}.no-link{font-family:var(--mono);font-size:var(--type-data);color:var(--ink-muted)}.load-more-container{padding:var(--space-6);text-align:center;background:var(--paper);border-top:1px solid var(--rule)}.load-more-btn{background:var(--ink);color:var(--cream);border:none;padding:var(--space-4) 40px;font-family:var(--mono);font-size:var(--type-data);font-weight:600;letter-spacing:.1em;cursor:pointer;transition:background .2s}.load-more-btn:hover,.load-more-btn:focus{background:var(--accent);outline:none}.load-more-btn:disabled{background:var(--ink-muted);cursor:not-allowed}.load-more-count{opacity:.6;font-weight:400}.detail-page{padding:var(--space-7) var(--space-6);max-width:1200px;margin:0 auto}.detail-header{display:grid;grid-template-columns:180px 1fr auto;gap:40px;padding-bottom:40px;border-bottom:2px solid var(--ink);margin-bottom:40px}.detail-year-block{background:var(--data-bg);padding:var(--space-6);text-align:center;border:1px solid var(--rule)}.detail-year{font-family:var(--font-display);font-size:56px;font-weight:400;line-height:1;color:var(--ink)}.detail-country{font-family:var(--mono);font-size:var(--type-data);letter-spacing:.15em;color:var(--ink-muted);margin-top:var(--space-3)}.detail-title-section{display:flex;flex-direction:column;justify-content:center}.detail-technique{font-family:var(--mono);font-size:var(--type-data-sm);letter-spacing:.15em;color:var(--accent);font-weight:600;margin-bottom:var(--space-3)}.detail-title{font-family:var(--font-display);font-size:var(--type-display-lg);font-weight:400;line-height:1.15;margin-bottom:var(--space-2)}.detail-original{font-family:var(--font-prose);font-size:20px;font-style:italic;color:var(--ink-muted);margin-bottom:20px}.detail-credits{font-size:15px;color:var(--ink-light);line-height:1.8}.detail-credits strong{font-weight:500;color:var(--ink)}.detail-actions{display:flex;flex-direction:column;justify-content:center;align-items:flex-end;gap:var(--space-3)}.detail-watch-btn{display:flex;align-items:center;justify-content:center;gap:var(--space-2);background:var(--ink);color:var(--cream);padding:18px var(--space-6);min-height:44px;box-sizing:border-box;font-family:var(--mono);font-size:var(--type-data);font-weight:600;letter-spacing:.1em;text-decoration:none;transition:background .2s;max-width:100%}.detail-watch-btn:hover,.detail-watch-btn:focus{background:var(--accent)}/* Round 9 #2: prefix is fixed-length, platform truncates. min-width:0 on the truncating flex child is required (flex children default to min-content, which defeats overflow:hidden). */.detail-watch-prefix{flex:0 0 auto;white-space:nowrap}.detail-watch-platform{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}/* Gated detail CTA — Restricted/Unverified status. Honest about the gating without making the page's primary button look broken. */.detail-watch-btn-gated{background:transparent;color:var(--ink);border:var(--border-emphasis) solid var(--ink);padding:calc(var(--space-4) + 2px - var(--border-emphasis)) calc(var(--space-6) - var(--border-emphasis))}.detail-watch-btn-gated:hover,.detail-watch-btn-gated:focus{background:var(--ink);color:var(--cream)}/* Round 9 #6: promoted .detail-suggest-link from a thin underlined link to a proper outlined button. Mirrors .detail-watch-btn-gated dimensions (transparent + 1.5px ink border, ~44px tall) so the no-watch-link state has the same visual weight as a real CTA — honest about the gap, but visually completes the header column instead of leaving it looking unfinished. */.detail-suggest-link{display:flex;align-items:center;justify-content:center;gap:var(--space-2);background:transparent;color:var(--ink);border:var(--border-emphasis) solid var(--ink);padding:calc(var(--space-4) + 2px - var(--border-emphasis)) calc(var(--space-5) + var(--space-1) - var(--border-emphasis));min-height:44px;box-sizing:border-box;font-family:var(--mono);font-size:var(--type-data);font-weight:600;letter-spacing:.1em;text-decoration:none;transition:background .2s,color .2s;text-transform:uppercase}.detail-suggest-link:hover,.detail-suggest-link:focus{background:var(--ink);color:var(--cream);outline:none}.detail-subs{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}.detail-watch-facts{display:block;margin-top:6px;max-width:340px;font-family:var(--mono);font-size:var(--type-data-sm);line-height:1.5;color:var(--ink-muted)}@media(min-width:769px){.detail-watch-facts{align-self:flex-end;text-align:right}}@media(min-width:1025px) and (max-width:1180px){.detail-header{grid-template-columns:150px 1fr;gap:24px}.detail-actions{grid-column:1/-1;align-items:flex-start}.detail-watch-facts{align-self:flex-start;text-align:left;max-width:none}}.detail-body{display:grid;grid-template-columns:1fr 280px;gap:60px}.detail-content h2{font-family:var(--font-display);font-size:var(--type-section-hero);font-weight:400;margin-bottom:var(--space-4);margin-top:36px}.detail-content h2:first-child{margin-top:0}.detail-content p{font-family:var(--font-prose);font-size:var(--type-body);line-height:1.9;color:var(--ink-light);margin-bottom:20px}.detail-content .no-content{font-style:italic;color:var(--ink-muted)}.detail-data-panel{background:var(--data-bg);border:1px solid var(--rule);padding:var(--space-5);font-family:var(--mono);font-size:var(--type-data);height:fit-content;position:sticky;top:16px;align-self:start;max-height:calc(100vh - 32px);overflow-y:auto}.data-panel-title{font-size:var(--type-data-xs);letter-spacing:.15em;text-transform:uppercase;color:var(--ink-muted);margin-bottom:20px;padding-bottom:var(--space-3);border-bottom:1px solid var(--rule)}.data-list{display:block}.data-row{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--rule)}.data-row:last-of-type{border-bottom:none}.data-label{color:var(--ink-muted);text-transform:uppercase;letter-spacing:.05em;font-size:var(--type-data-xs)}.data-value{color:var(--ink);text-align:right;font-weight:500}.data-links{margin-top:var(--space-5);padding-top:var(--space-5);border-top:1px solid var(--rule)}.data-link{display:flex;align-items:center;padding:var(--space-3) 0;min-height:44px;box-sizing:border-box;color:var(--ink-light);text-decoration:none;transition:color .15s;border-bottom:1px solid var(--rule)}.data-link:last-child{border-bottom:none}.data-link:hover{color:var(--accent)}.data-link:focus{outline:2px solid var(--accent);outline-offset:2px;color:var(--accent)}.data-link::before{content:'→';margin-right:var(--space-2);color:var(--ink-muted)}.footer-license{max-width:1400px;margin:var(--space-5) auto 0;padding:var(--space-4) 0 0;border-top:1px solid rgba(255,255,255,.12)}.footer-license p{font-family:var(--mono);font-size:var(--type-data-xs);line-height:1.7;color:rgba(255,255,255,.78);margin:0}.footer-license a{color:rgba(255,255,255,.85);text-decoration:underline;text-underline-offset:2px}.footer-license a:hover,.footer-license a:focus{color:var(--accent);outline:none}.static-page{padding:var(--space-7) var(--space-6);max-width:780px;margin:0 auto}.static-page-inner h2{font-family:var(--font-display);font-size:28px;font-weight:400;line-height:1.3;margin-bottom:20px;padding-bottom:var(--space-3);border-bottom:1px solid var(--rule)}.static-page-inner h3{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--accent);font-weight:600;margin-top:var(--space-6);margin-bottom:var(--space-3)}.static-page-inner p{font-family:var(--font-prose);font-size:16px;line-height:1.8;color:var(--ink-light);margin-bottom:14px}.static-page-inner ul{font-family:var(--font-prose);font-size:15px;line-height:1.8;color:var(--ink-light);padding-left:var(--space-5);margin-bottom:14px}.static-page-inner ul li{margin-bottom:6px}.static-page-inner blockquote{margin:14px 0 18px;padding:var(--space-4) 20px;background:var(--data-bg);border-left:3px solid var(--accent);font-family:var(--font-prose);font-size:15px;line-height:1.7;color:var(--ink-light)}.static-page-inner blockquote p{margin:0}.static-page-inner a{color:var(--accent);text-decoration:underline;text-underline-offset:2px}.static-page-inner a:hover,.static-page-inner a:focus{color:var(--ink)}.sources-list{display:flex;flex-wrap:wrap;gap:6px;font-family:var(--mono)}.source-chip{display:inline-flex;align-items:center;padding:var(--space-1) 10px;font-size:var(--type-data-sm);background:var(--paper);border:1px solid var(--rule);color:var(--ink-light);text-decoration:none;transition:background .15s,color .15s,border-color .15s}.source-chip:hover,.source-chip:focus{background:var(--ink);color:var(--cream);border-color:var(--ink);outline:none}.source-chip--plain{cursor:default;color:var(--ink-muted);font-style:italic}.source-chip--plain:hover{background:var(--paper);color:var(--ink-muted);border-color:var(--rule)}.sources-disclaimer{margin-top:14px;padding-top:var(--space-3);border-top:1px dashed var(--rule);font-family:var(--font-prose);font-size:13px;font-style:italic;color:var(--ink-muted);line-height:1.6}.sources-disclaimer a{color:var(--accent);text-decoration:underline;text-underline-offset:2px}.data-value-link{color:var(--accent);text-decoration:none;border-bottom:1px dotted var(--accent)}.data-value-link:hover,.data-value-link:focus{color:var(--ink);outline:none}.detail-section{margin-top:36px}.detail-section:first-child{margin-top:0}.detail-section h2{font-family:var(--font-display);font-size:var(--type-section-hero,24px);font-weight:400;line-height:1.25;margin-bottom:6px;padding-bottom:var(--space-2);border-bottom:1px solid var(--rule);position:relative;display:flex;align-items:baseline;gap:var(--space-3)}.detail-section h2::after{content:"";position:absolute;left:0;bottom:-1px;width:48px;height:2px;background:var(--accent)}.detail-section .section-dek{font-family:var(--font-prose);font-size:14px;font-style:italic;color:var(--ink-muted);margin-top:6px;margin-bottom:14px;line-height:1.5}.detail-section--curator{padding-left:14px;border-left:3px solid var(--rule-dark);background:var(--data-bg);padding:18px 20px;margin-top:36px}.detail-section--curator h2{border-bottom-color:var(--rule-dark)}.detail-section--curator h2::after{background:var(--ink-muted)}.detail-section--credits{}.watch-count{display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:24px;padding:0 var(--space-2);font-family:var(--mono);font-size:13px;font-weight:600;color:var(--cream);background:var(--accent);border-radius:12px;letter-spacing:0;text-transform:none}.row-library{display:inline-flex;gap:var(--space-1);margin-top:6px;align-items:center}.row-lib-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid var(--rule);background:var(--paper);color:var(--ink-muted);cursor:pointer;transition:background .15s,color .15s,border-color .15s}.row-lib-btn:hover,.row-lib-btn:focus{background:var(--cream);color:var(--accent);border-color:var(--accent);outline:none}.row-lib-btn.is-active{background:var(--accent);color:var(--cream);border-color:var(--accent)}.row-lib-btn.row-lib-watched.is-active{background:var(--ink);border-color:var(--ink)}.row-lib-btn svg{flex-shrink:0}.library-hint{display:flex;align-items:center;justify-content:space-between;gap:var(--space-4);padding:var(--space-3) 20px;background:var(--cream-dark);border-bottom:1px solid var(--rule);font-family:var(--mono);font-size:var(--type-data);color:var(--ink-light)}.library-hint[hidden]{display:none}.library-hint-text{flex:1}.library-hint-text strong{color:var(--accent);font-weight:700}.library-hint-icon{display:inline-block;width:20px;height:20px;line-height:20px;text-align:center;border:1px solid var(--accent);background:var(--paper);color:var(--accent);font-size:13px;vertical-align:middle;margin:0 2px}.library-hint-icon--ink{border-color:var(--ink);color:var(--ink)}.library-hint-dismiss{flex-shrink:0;width:32px;height:32px;background:transparent;border:1px solid transparent;color:var(--ink-muted);font-size:20px;line-height:1;cursor:pointer;transition:background .15s,color .15s,border-color .15s}.library-hint-dismiss:hover,.library-hint-dismiss:focus{background:var(--paper);color:var(--accent);border-color:var(--rule);outline:none}@media(max-width:600px){.library-hint{font-size:var(--type-data-sm);padding:10px 14px}}.email-signup-cta-block{display:flex;flex-direction:column;gap:var(--space-2);align-items:flex-start}.email-signup-cta-prose{font-family:var(--mono);font-size:var(--type-data-sm);color:rgba(255,255,255,.78);margin:0;font-style:italic}.email-signup-cta-link{display:inline-flex;align-items:center;min-height:44px;padding:var(--space-2) 0;font-family:var(--mono);font-size:var(--type-meta);font-weight:600;color:var(--cream);text-decoration:none;border-bottom:2px solid var(--accent);transition:color .15s,border-color .15s}.email-signup-cta-link:hover,.email-signup-cta-link:focus{color:var(--accent);border-bottom-color:var(--cream);outline:none}.email-signup-section{background:var(--ink);color:var(--cream);padding:var(--space-7) var(--space-6);border-top:2px solid var(--accent)}.email-signup-inner{max-width:1000px;margin:0 auto;display:grid;grid-template-columns:1.2fr 1fr;gap:var(--space-7);align-items:center}.email-signup-title{font-family:var(--font-display);font-size:30px;font-weight:400;line-height:1.2;color:var(--cream)}.email-signup-title em{font-style:italic;color:var(--accent)}.email-signup-tagline{font-family:var(--font-prose);font-size:15px;line-height:1.6;margin-top:var(--space-2);color:rgba(255,255,255,.75)}.email-signup-form{display:flex;gap:0;align-items:stretch;background:var(--cream);padding:0;border:1px solid var(--cream);max-width:480px}.email-signup-form input[type=email]{flex:1;min-width:0;border:none;outline:none;padding:14px var(--space-4);font-family:var(--mono);font-size:var(--type-data);background:var(--cream);color:var(--ink);min-height:44px;box-sizing:border-box}.email-signup-form input[type=email]:focus{outline:2px solid var(--accent);outline-offset:-2px}.email-signup-form input[type=email]::placeholder{color:var(--ink-muted)}.email-signup-form input[type=email]:disabled{font-style:italic;background:var(--data-bg)}.email-signup-submit{display:inline-flex;align-items:center;justify-content:center;background:var(--ink);color:var(--cream);border:none;padding:14px 22px;font-family:var(--mono);font-size:var(--type-data-sm);font-weight:600;letter-spacing:.1em;text-transform:uppercase;cursor:pointer;text-decoration:none;transition:background .2s;min-height:44px;box-sizing:border-box;white-space:nowrap}.email-signup-submit:hover,.email-signup-submit:focus{background:var(--accent);outline:none}.email-signup-section--placeholder .email-signup-tagline::after{content:" Form coming soon — email me directly to be added.";opacity:.6;font-style:italic}@media(max-width:780px){.email-signup-inner{grid-template-columns:1fr;gap:var(--space-5)}.email-signup-form{max-width:none}}.tag-badges{display:flex;gap:var(--space-2);justify-content:center;margin-top:var(--space-3);flex-wrap:wrap}.tag-badge{display:inline-flex;align-items:center;padding:var(--space-1) 10px;font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.1em;text-transform:uppercase;font-weight:600;border:1px solid var(--rule);background:var(--paper);color:var(--ink-light)}.tag-badge--tier-free{background:var(--accent);color:var(--cream);border-color:var(--accent)}.tag-badge--tier-paid{background:var(--ink);color:var(--cream);border-color:var(--ink)}.tag-badge--tier-mixed{background:var(--data-bg);color:var(--ink);border-color:var(--rule-dark)}.tag-badge--tier-library{background:var(--cream-dark);color:var(--ink);border-color:var(--rule-dark)}.tag-badge--region{background:transparent;color:var(--ink-light);border-color:var(--ink-light);border-style:dashed}.facet-hero-badges{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:var(--space-2)}.facet-hero-meta{margin-top:14px;padding-top:14px;border-top:1px solid var(--rule);font-family:var(--mono);font-size:var(--type-data-sm)}.facet-hero-link{color:var(--accent);text-decoration:none;border-bottom:1px solid transparent;transition:border-color .15s}.facet-hero-link:hover,.facet-hero-link:focus{border-bottom-color:var(--accent);outline:none}.platform-picks{margin-top:var(--space-5)}.platform-picks .featured-picks-header{padding-bottom:var(--space-3)}.entity-picks{margin-top:var(--space-5)}.entity-picks .featured-picks-header{padding-bottom:var(--space-3)}.facet-hero-native{font-family:var(--font-prose);font-size:18px;font-style:italic;color:var(--ink-muted);margin:0 0 var(--space-2);line-height:1.3}.entity-bio{max-width:1100px;margin:0 auto var(--space-6);padding:0 var(--space-6)}.entity-bio-title{font-family:var(--font-display);font-size:24px;font-weight:400;line-height:1.2;margin-bottom:var(--space-4);padding-bottom:var(--space-2);border-bottom:1px solid var(--rule);position:relative}.entity-bio-title::after{content:"";position:absolute;left:0;bottom:-1px;width:48px;height:2px;background:var(--accent)}.entity-bio-block{margin-bottom:20px}.entity-bio-block:last-child{margin-bottom:0}
.entity-sources{font-family:var(--mono);font-size:var(--type-data-sm);line-height:1.6;color:var(--ink-muted);margin:0}.entity-bio-label{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--accent);font-weight:600;margin-bottom:var(--space-2)}.entity-bio-block p{font-family:var(--font-prose);font-size:16px;line-height:1.7;color:var(--ink-light);margin:0}.entity-section-label{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--accent);font-weight:600;margin-bottom:var(--space-3);padding-bottom:6px;border-bottom:1px dashed var(--rule)}.entity-collaborators,.entity-techniques,.entity-awards,.entity-links{max-width:1100px;margin:0 auto var(--space-5);padding:0 var(--space-6)}.entity-awards p{font-family:var(--font-prose);font-size:15px;line-height:1.7;color:var(--ink-light);margin:0}.entity-links-row{display:flex;flex-wrap:wrap;gap:var(--space-2)}.entity-link-chip{display:inline-flex;align-items:center;padding:var(--space-2) 14px;font-family:var(--mono);font-size:var(--type-data-sm);font-weight:500;background:var(--paper);border:1px solid var(--rule);color:var(--ink-light);text-decoration:none;transition:background .15s,color .15s,border-color .15s}.entity-link-chip:hover,.entity-link-chip:focus{background:var(--ink);color:var(--cream);border-color:var(--ink);outline:none}@media(max-width:600px){.entity-bio,.entity-collaborators,.entity-techniques,.entity-awards,.entity-links{padding:0 var(--space-4)}}.stat-tag{padding:6px 10px;min-height:32px;display:inline-flex;align-items:center}.facet-hero{max-width:1100px;margin:0 auto var(--space-6);padding:var(--space-6) var(--space-6) var(--space-5);background:var(--paper);border:1px solid var(--rule);border-top:3px solid var(--accent)}.facet-hero-top{display:grid;grid-template-columns:1fr auto;gap:var(--space-6);align-items:start;padding-bottom:18px;border-bottom:1px solid var(--rule);margin-bottom:18px}.facet-hero-identity{min-width:0}.facet-hero-type{display:block;font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--ink-muted);margin-bottom:6px}.country-code-inline{font-family:var(--mono);color:var(--accent);text-decoration:none;border-bottom:1px dotted transparent;font-weight:700}.facet-hero-name{font-family:var(--font-display);font-size:var(--type-display-lg);font-weight:400;line-height:1.1;color:var(--ink);margin:0 0 var(--space-3)}.facet-hero-tagline{font-family:var(--font-prose);font-size:15px;font-style:italic;color:var(--ink-muted);margin:0 0 var(--space-1);line-height:1.5}.facet-hero-stat{flex-shrink:0;text-align:right;padding-left:var(--space-5);border-left:1px solid var(--rule);min-width:160px}.facet-hero-stat-value{display:block;font-family:var(--font-display);font-size:var(--type-display-xl);font-weight:500;line-height:1;color:var(--accent)}.facet-hero-stat-label{display:block;font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-muted);margin-top:6px}.facet-hero-lede{font-family:var(--font-prose);font-size:16px;line-height:1.7;color:var(--ink-light);margin:0 0 var(--space-2)}.facet-hero-era{font-family:var(--font-prose);font-size:14px;line-height:1.6;color:var(--ink-muted);font-style:italic;margin:var(--space-2) 0 0;padding-top:10px;border-top:1px dashed var(--rule)}@media(max-width:700px){.facet-hero{padding:var(--space-5) 20px;margin:0 var(--space-4) var(--space-5)}.facet-hero-top{grid-template-columns:1fr;gap:var(--space-4)}.facet-hero-stat{padding-left:0;border-left:none;border-top:1px solid var(--rule);padding-top:14px;text-align:left;min-width:0}.facet-hero-stat-value{font-size:36px}.facet-hero-name{font-size:30px}}.facet-stats-row{max-width:1100px;margin:0 auto var(--space-6);display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:1px;background:var(--rule)}.facet-stat-card{background:var(--paper);padding:18px 20px;display:flex;flex-direction:column;gap:6px}.facet-stat-card--headline{background:linear-gradient(135deg,rgba(159,18,57,.06) 0%,rgba(159,18,57,.01) 100%);border-left:3px solid var(--accent);padding-left:18px}.facet-stat-label{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-muted)}.facet-stat-card--headline .facet-stat-label{color:var(--accent);font-weight:700}.facet-stat-value{font-family:var(--font-display);font-size:32px;font-weight:500;line-height:1;color:var(--ink)}.facet-stat-value--text{font-size:20px;line-height:1.25}.facet-stat-value--text a{color:inherit}.facet-stat-card--headline .facet-stat-value{color:var(--accent);font-size:36px;font-weight:700}.facet-stat-detail{font-family:var(--font-prose);font-size:13px;font-style:italic;color:var(--ink-muted);margin-top:2px}.facet-stat-cloud{display:flex;flex-wrap:wrap;gap:6px;margin-top:var(--space-1)}.facet-stat-card--cloud .facet-stat-value{display:none}@media(max-width:700px){.facet-stats-row{margin:0 var(--space-4) var(--space-5);grid-template-columns:1fr 1fr}.facet-stat-card--cloud{grid-column:1/-1}}/* rec #1 mid-density (2026-05-03): 10–49 films get a 2-column grid that puts headline+watchable on row 1 and techniques+formats on row 2. Communicates "this is a smaller catalog" without the all-zeros wall of the thin variant. */.facet-stats-row--mid{grid-template-columns:repeat(2,minmax(0,1fr))}.facet-stats-row--mid .facet-stat-card--cloud{grid-column:auto}@media(max-width:700px){.facet-stats-row--mid{grid-template-columns:1fr 1fr}.facet-stats-row--mid .facet-stat-card--cloud{grid-column:1/-1}}/* rec #2 fluid hero stat (2026-05-03): step the value down when count is in the mid/thin tier. Updated 2026-05-03 (post-critique rec #3): stepped from 36px → 30px desktop, 30px → 26px mobile, so the small variant has visible distance from the 38px H1 (was nearly equal at 36px, defeating the purpose of the modifier). Applies to both .facet-hero-stat-value--small and .platform-hero-stat-value--small via shared CSS. */.facet-hero-stat-value--small{font-size:30px}@media(max-width:700px){.facet-hero-stat-value--small{font-size:26px}}.decade-histogram{max-width:1100px;margin:0 auto var(--space-6);padding:0 var(--space-6)}.facet-section-title{font-family:var(--font-display);font-size:24px;font-weight:400;line-height:1.2;margin-bottom:var(--space-4);padding-bottom:var(--space-2);border-bottom:1px solid var(--rule);position:relative}.facet-section-title::after{content:"";position:absolute;left:0;bottom:-1px;width:48px;height:2px;background:var(--accent)}.histogram-grid{display:flex;align-items:flex-end;gap:6px;height:140px;padding:var(--space-2) 0}.histogram-bar{flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;text-decoration:none;color:var(--ink-light);position:relative;height:100%;background:transparent;border:none;padding:0;cursor:pointer;transition:color .15s}.histogram-bar:hover,.histogram-bar:focus{color:var(--accent);outline:none}.histogram-bar.is-empty{cursor:default;pointer-events:none;opacity:.4}.histogram-fill{width:100%;background:var(--ink);transition:background .15s;min-height:2px;border-top:2px solid var(--accent)}.histogram-bar:hover .histogram-fill,.histogram-bar:focus .histogram-fill{background:var(--accent);border-top-color:var(--ink)}.histogram-bar.is-empty .histogram-fill{background:var(--rule);border-top-color:var(--rule)}.histogram-count{position:absolute;bottom:calc(100% + 4px);left:0;right:0;text-align:center;font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);pointer-events:none;opacity:0;transition:opacity .15s}.histogram-bar:hover .histogram-count,.histogram-bar:focus .histogram-count{opacity:1;color:var(--accent);font-weight:700}.histogram-label{position:absolute;top:calc(100% + 6px);font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);letter-spacing:.05em}@media(max-width:700px){.decade-histogram{padding:0 var(--space-4)}.histogram-grid{height:100px}}.facet-section-subtitle{font-family:var(--font-prose);font-size:14px;font-style:italic;color:var(--ink-muted);margin:-8px 0 var(--space-4);line-height:1.5}/* .facet-hero-movements* removed 2026-05-03 — chip cloud duplicated lede prose. keyMovements still live in decade-meta.json for a future "navigational chips that link to relevant tags" iteration. */.decade-context{max-width:1100px;margin:0 auto var(--space-6);padding:0 var(--space-6)}.decade-context-title{margin-bottom:var(--space-5)}/* rec #5 (2026-05-03): when both Highlights and Most-catalogued countries render, lay them side-by-side at ≥1024px. Reclaims ~400px of vertical space on desktop and reads as one cohesive "Decade context" panel rather than two stacked sections. Mobile/tablet keep the stacked layout — side-by-side at narrow widths would force the picks grid into a single column anyway. */.decade-context-grid{display:grid;grid-template-columns:1fr;gap:var(--space-6)}.decade-context--two-up .featured-picks--nested,.decade-context--two-up .country-distribution{margin-bottom:0}@media(min-width:1024px){.decade-context--two-up .decade-context-grid{grid-template-columns:1fr 1fr;gap:40px;align-items:start}.decade-context--two-up .featured-picks--nested .featured-picks-grid{grid-template-columns:1fr;gap:1px}}.facet-section-title--nested{font-size:20px;margin-bottom:var(--space-3);position:relative;padding-bottom:var(--space-2);border-bottom:1px solid var(--rule)}.facet-section-title--nested::after{content:"";position:absolute;left:0;bottom:-1px;width:32px;height:2px;background:var(--ink-muted)}.featured-picks--nested{padding:0;background:transparent;border-bottom:none;margin-bottom:var(--space-6)}.featured-picks--nested .featured-picks-header{max-width:none;padding-bottom:0;margin-bottom:14px;border-bottom:none}.featured-picks-title--nested{font-family:var(--font-display);font-size:20px;font-weight:500;line-height:1.2;color:var(--ink);margin:0 0 var(--space-3);padding:0 0 var(--space-2);position:relative;display:block;border-bottom:1px solid var(--rule)}/* rec #5 (2026-05-03): unify nested H3 underline treatment. Both .facet-section-title--nested and .featured-picks-title--nested now show the same muted 32px accent below a 1px rule, signaling "subordinate section heading." */.featured-picks-title--nested::after{content:"";position:absolute;left:0;bottom:-1px;width:32px;height:2px;background:var(--ink-muted);display:block}.featured-picks--nested .featured-picks-grid{max-width:none}.featured-picks--nested .pick-card{padding:var(--space-4)}/* rec #1 (2026-05-03): single-line quick-stats fallback for thin decades. Replaces the four-card row when fewer than 10 films OR no watch links exist. Saves vertical space and avoids the all-zeros wall. Border-left uses --accent (rec #4 unification 2026-05-03) to match .facet-stat-card--headline — both are "canonical summary affordance" surfaces, regardless of density. */.decade-quickstats{max-width:1100px;margin:0 auto var(--space-6);padding:14px var(--space-5);background:var(--paper);border:1px solid var(--rule);border-left:3px solid var(--accent);font-family:var(--mono);font-size:var(--type-data);color:var(--ink-light);display:flex;align-items:baseline;flex-wrap:wrap;gap:var(--space-2)}.decade-quickstats strong{color:var(--ink);font-weight:700}.decade-quickstats-sep{color:var(--ink-muted);opacity:.6;margin:0 2px}@media(max-width:700px){.decade-quickstats{margin:0 var(--space-4) var(--space-5);padding:var(--space-3) var(--space-4);font-size:var(--type-data-sm)}}/* rec #3 (2026-05-03): films-section-header — H2 title + jump strip inline. Anchoring the jump strip to the films-section disambiguates its purpose: it prefaces the table it serves, not floating utility chrome. */.films-section-header{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:var(--space-4);max-width:1100px;margin:0 auto var(--space-4);padding:0 var(--space-6)}.films-section-header .section-title{margin-bottom:0}.films-section-header .decade-jump{margin:0;padding:0;flex:0 0 auto}.decade-jump{display:flex;justify-content:space-between;align-items:center;gap:var(--space-4);font-family:var(--mono);font-size:var(--type-data-sm)}.decade-jump-link{display:inline-flex;align-items:center;gap:var(--space-2);min-height:44px;padding:var(--space-2) var(--space-3);color:var(--ink-light);text-decoration:none;border:1px solid transparent;transition:background .15s,border-color .15s,color .15s}.decade-jump-link:hover,.decade-jump-link:focus{background:var(--paper);border-color:var(--rule);color:var(--accent);outline:none}.decade-jump-eyebrow{color:var(--ink-muted);text-transform:uppercase;letter-spacing:.12em;font-size:var(--type-data-xs)}.decade-jump-label{font-weight:600;color:var(--ink);font-size:var(--type-data)}.decade-jump-link:hover .decade-jump-label,.decade-jump-link:focus .decade-jump-label{color:var(--accent)}.decade-jump-spacer{flex:0 0 auto;width:1px}@media(max-width:700px){.decade-context{padding:0 var(--space-4)}.films-section-header{padding:0 var(--space-4);flex-direction:column;align-items:flex-start;gap:var(--space-2)}.films-section-header .decade-jump{align-self:stretch;justify-content:space-between}.decade-jump{font-size:var(--type-data-xs)}.decade-jump-link{padding:6px 10px;gap:6px}}.country-distribution{max-width:1100px;margin:0 auto var(--space-6);padding:0 var(--space-6)}.country-bars{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:1px;background:var(--rule);border:1px solid var(--rule)}.country-bar-row{background:var(--paper);transition:background .15s}.country-bar-row:hover{background:var(--cream)}.country-bar-link{display:grid;grid-template-columns:28px 36px 1fr 2fr 56px;align-items:center;gap:var(--space-3);padding:var(--space-3) var(--space-4);min-height:44px;text-decoration:none;color:var(--ink)}.country-bar-link:focus{outline:2px solid var(--accent);outline-offset:-2px}.country-bar-rank{font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);text-align:right;font-weight:600}.country-bar-cc{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--accent);font-weight:700;letter-spacing:.05em}.country-bar-name{font-family:var(--font-display);font-size:17px;font-weight:500;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.country-bar-row:hover .country-bar-name,.country-bar-link:focus .country-bar-name{color:var(--accent)}.country-bar-track{display:block;height:10px;background:var(--data-bg);border:1px solid var(--rule);position:relative;overflow:hidden}.country-bar-fill{display:block;height:100%;background:linear-gradient(90deg,var(--accent) 0%,rgba(159,18,57,.6) 100%);transition:width .2s}.country-bar-row:hover .country-bar-fill{background:var(--ink)}.country-bar-count{font-family:var(--mono);font-size:var(--type-data);color:var(--ink-light);text-align:right;font-weight:600}.country-distribution-foot{font-family:var(--font-prose);font-size:13px;font-style:italic;color:var(--ink-muted);margin-top:10px;text-align:right}@media(max-width:700px){.country-distribution{padding:0 var(--space-4)}.country-bar-link{grid-template-columns:24px 32px 1fr 50px;gap:var(--space-2);padding:10px var(--space-3)}.country-bar-track{display:none}.country-bar-name{font-size:15px}}/* .decade-prevnext* removed 2026-05-03 — bottom card-style nav was redundant with the compact .decade-jump strip in the films-section header AND the /decades/ index page. Removing the CSS along with the HTML keeps the file lean. */.platform-intro{max-width:780px;margin:var(--space-5) auto var(--space-6);padding:var(--space-5) var(--space-6);background:var(--paper);border:1px solid var(--rule);border-left:3px solid var(--accent)}.platform-intro-text{font-family:var(--font-prose);font-size:16px;line-height:1.7;color:var(--ink-light);margin:0}.platform-intro-meta{margin-top:14px;padding-top:14px;border-top:1px solid var(--rule);font-family:var(--mono);font-size:var(--type-data-sm)}.platform-intro-link{color:var(--accent);text-decoration:none;border-bottom:1px solid transparent;transition:border-color .15s}.platform-intro-link:hover,.platform-intro-link:focus{border-bottom-color:var(--accent);outline:none}@media(max-width:600px){.platform-intro{margin:var(--space-4) var(--space-4) var(--space-5);padding:18px 20px}}.featured-picks{background:var(--paper);border-bottom:1px solid var(--rule);padding:var(--space-6) var(--space-6) 40px}.featured-picks.is-hidden{display:none}.featured-picks-header{max-width:1400px;margin:0 auto var(--space-5);border-bottom:2px solid var(--ink);padding-bottom:var(--space-4)}.featured-picks-title{font-family:var(--font-display);font-size:var(--type-display-md);font-weight:400;line-height:1.2;letter-spacing:.01em;color:var(--ink)}.featured-picks-title em{font-style:italic;color:var(--accent)}.featured-picks-subtitle{font-family:var(--font-prose);font-size:14px;color:var(--ink-muted);margin-top:6px;font-style:italic}.featured-picks-grid{max-width:1400px;margin:0 auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:1px;background:var(--rule)}.pick-card{background:var(--paper);padding:20px;display:flex;flex-direction:column;gap:var(--space-2);transition:background .15s}.pick-card:hover{background:var(--cream)}.pick-meta{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.1em;text-transform:uppercase;color:var(--ink-muted);display:flex;gap:var(--space-2);align-items:center}.pick-divider{opacity:.5}.pick-platform{color:var(--accent);font-weight:600}.pick-title{font-family:var(--font-display);font-size:20px;font-weight:500;line-height:1.25;margin:2px 0}.pick-title a{color:var(--ink);text-decoration:none}.pick-title a:hover,.pick-title a:focus{color:var(--accent);outline:none}.pick-credit{font-family:var(--font-prose);font-size:13px;font-style:italic;color:var(--ink-muted)}.pick-blurb{font-family:var(--font-prose);font-size:14px;line-height:1.55;color:var(--ink-light);margin:6px 0 var(--space-3);flex:1}.pick-watch-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;background:var(--ink);color:var(--cream);padding:var(--space-3) 18px;min-height:44px;box-sizing:border-box;font-family:var(--mono);font-size:var(--type-data-sm);font-weight:600;letter-spacing:.05em;text-decoration:none;transition:background .2s;align-self:flex-start;text-transform:none}.pick-watch-btn:hover,.pick-watch-btn:focus{background:var(--accent);outline:none}@media(max-width:600px){.featured-picks{padding:var(--space-5) var(--space-4)}.featured-picks-grid{grid-template-columns:1fr;gap:1px}}/* rec #2 + #3 (2026-05-03): picks panel relocated above the stats bar on the homepage. The above-fold wrapper tightens vertical padding and the foot CTA gives users a pathway from "6 picks" to "browse all 661." */.featured-picks-above-fold-wrapper .featured-picks{padding:var(--space-6) var(--space-6) 28px;border-bottom:1px solid var(--rule);border-top:1px solid var(--rule);background:var(--paper)}.featured-picks-above-fold-wrapper .featured-picks-header{margin-bottom:20px}.featured-picks-foot{max-width:1400px;margin:var(--space-5) auto 0;padding-top:18px;border-top:1px solid var(--rule);text-align:center}.featured-picks-cta{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-2);min-height:44px;padding:10px var(--space-5);font-family:var(--mono);font-size:var(--type-data);font-weight:600;letter-spacing:.05em;color:var(--ink);text-decoration:none;border-bottom:2px solid var(--accent);transition:color .15s,border-color .15s}.featured-picks-cta:hover,.featured-picks-cta:focus{color:var(--accent);border-bottom-color:var(--ink);outline:none}@media(max-width:600px){.featured-picks-above-fold-wrapper .featured-picks{padding:20px var(--space-4) var(--space-4)}.featured-picks-foot{margin:var(--space-4) auto 0;padding-top:14px}.featured-picks-cta{font-size:var(--type-data-sm);padding:var(--space-2) var(--space-4)}}.about-section{background:var(--paper);border-top:2px solid var(--ink);padding:80px var(--space-6)}.about-inner{max-width:1100px;margin:0 auto;display:grid;grid-template-columns:1.4fr 1fr;gap:64px}.about-text h2{font-family:var(--font-display);font-size:32px;font-weight:400;line-height:1.3;margin-bottom:var(--space-5)}.about-text h2 em{font-style:italic}.about-text h3{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.18em;text-transform:uppercase;color:var(--accent);font-weight:600;margin-top:var(--space-6);margin-bottom:10px}.about-text p{font-family:var(--font-prose);font-size:15px;line-height:1.85;color:var(--ink-light);margin-bottom:14px}.about-text .about-lede{font-size:17px;color:var(--ink);line-height:1.7;margin-bottom:var(--space-2)}.about-text strong{color:var(--ink);font-weight:600}.about-text .confidence-pips{margin:0 var(--space-1)}.about-contact{margin-top:36px;padding:var(--space-5);background:var(--data-bg);border:1px solid var(--rule);border-left:3px solid var(--accent)}.about-contact h3{margin-top:0;color:var(--accent)}.about-contact-cta{font-family:var(--mono);font-size:var(--type-meta);font-weight:600;margin:var(--space-2) 0!important}.about-contact-cta a{display:inline-block;min-height:44px;line-height:44px;color:var(--ink);text-decoration:none;border-bottom:2px solid var(--accent);transition:color .15s,border-color .15s;padding:0 2px}.about-contact-cta a:hover,.about-contact-cta a:focus{color:var(--accent);border-bottom-color:var(--ink);outline:none}.about-contact-hint{font-size:13px;color:var(--ink-muted);margin-bottom:0!important}.about-data-footnote{margin-top:var(--space-4);padding-top:var(--space-4);border-top:1px solid var(--rule);font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);text-align:right;text-transform:uppercase;letter-spacing:.1em}.about-data{background:var(--data-bg);border:1px solid var(--rule);padding:var(--space-6);font-family:var(--mono)}.about-data-title{font-size:var(--type-data-xs);letter-spacing:.15em;text-transform:uppercase;color:var(--ink-muted);margin-bottom:var(--space-5)}.about-stat-row{display:flex;justify-content:space-between;padding:var(--space-4) 0;border-bottom:1px solid var(--rule);align-items:baseline}.about-stat-row:last-child{border-bottom:none}.about-stat-label{font-size:var(--type-data);color:var(--ink-light)}.about-stat-value{font-size:24px;font-weight:600;color:var(--ink)}.footer{background:var(--ink);color:var(--cream);padding:var(--space-6)}.footer-inner{max-width:1400px;margin:0 auto;display:flex;justify-content:space-between;align-items:center}.footer-logo{font-family:var(--font-display);font-size:18px}.footer-timestamp{font-family:var(--mono);font-size:var(--type-data-sm);color:rgba(255,255,255,.7)}/* Mobile filter toggle */
.mobile-filter-toggle{display:none;background:var(--ink);color:var(--cream);border:none;min-height:44px;padding:10px 18px;font-family:var(--mono);font-size:var(--type-data-sm);font-weight:600;letter-spacing:.1em;text-transform:uppercase;cursor:pointer;transition:background .2s;white-space:nowrap;box-sizing:border-box;align-items:center}
.mobile-filter-toggle:hover,.mobile-filter-toggle:focus{background:var(--accent)}
.filter-badge{display:inline-flex;align-items:center;justify-content:center;background:var(--accent);color:var(--cream);border-radius:50%;width:18px;height:18px;font-size:var(--type-data-xs);margin-left:6px}
.drawer-close-bar{display:none;padding:var(--space-3) var(--space-4);background:var(--ink);color:var(--cream);border:none;width:100%;font-family:var(--mono);font-size:var(--type-data);font-weight:600;letter-spacing:.1em;text-transform:uppercase;cursor:pointer;text-align:center;border-bottom:1px solid rgba(255,255,255,.15)}
.drawer-close-bar:hover{background:var(--accent)}
.sidebar-overlay{display:none}
/* Active filters bar (outside sidebar) */
.active-filters-bar{display:none;padding:10px var(--space-4);background:var(--cream-dark);border-bottom:1px solid var(--rule);gap:var(--space-2);align-items:center;flex-wrap:wrap}
.active-filters-bar.has-filters{display:flex}
.active-filters-label{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.1em;text-transform:uppercase;color:var(--accent);font-weight:600}
.active-filter-tag{background:var(--paper);border:1px solid var(--rule);padding:var(--space-1) 10px;font-family:var(--mono);font-size:var(--type-data-sm);display:inline-flex;align-items:center;gap:var(--space-2)}
.active-filter-tag .remove{color:var(--ink-light);cursor:pointer;font-size:var(--type-body);line-height:1;min-width:32px;min-height:32px;display:inline-flex;align-items:center;justify-content:center;padding:var(--space-1)}
.active-filter-tag .remove:hover{color:var(--accent)}
.clear-filters-btn{background:none;border:none;font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);cursor:pointer;text-decoration:underline;margin-left:auto}
.clear-filters-btn:hover{color:var(--accent)}
@media(max-width:900px){.mobile-filter-toggle{display:inline-flex;align-items:center;position:fixed;bottom:16px;right:16px;z-index:50;padding:14px 22px;box-shadow:0 4px 16px rgba(0,0,0,.25);border-radius:999px;font-size:13px}.sidebar.open ~ .content .mobile-filter-toggle,.sidebar-overlay.visible ~ .content .mobile-filter-toggle{display:none}.drawer-close-bar{display:block}}
@media(max-width:600px){
/* === Mobile polish (post-critique #5): unified phone breakpoint === */
/* #1: release fixed table column widths so the table can fit on iPhone SE (320px) */
.col-year,.col-watch,.col-runtime,.col-confidence,.col-country,.col-technique{width:auto}
/* #2: compress masthead — reclaim ~80px of pre-content viewport */
.masthead-top{padding:6px var(--space-4);font-size:var(--type-data-xs)}
.masthead-top span:nth-child(2){display:none}
.masthead-main{padding:var(--space-4) var(--space-4) 14px}
.masthead-title{font-size:26px}
.masthead-subtitle{font-size:13px;line-height:1.4}
.stats-bar .stat-block:nth-child(n+3){display:none}
.stats-bar .stat-block{flex:1 1 50%}
.stat-block--headline .stat-value{font-size:22px}
.main-nav{gap:0;flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;justify-content:flex-start}
.main-nav a{padding:10px var(--space-3);flex-shrink:0;font-size:12px;letter-spacing:.08em;min-height:44px}
/* #3: histogram counts always visible on touch (no hover state on phones) */
.histogram-count{position:static;opacity:1;margin-top:var(--space-1);font-size:12px;color:var(--ink-light);font-weight:500}
.histogram-bar{padding-bottom:18px}
.histogram-label{top:auto;bottom:0;font-size:12px}
/* #4 (additional): mobile-filter-toggle as pill FAB also gets compressed text */
.mobile-filter-toggle{padding:var(--space-3) 18px}
}
@media(max-width:900px){.main-layout{grid-template-columns:1fr}.sidebar{display:block;position:fixed;bottom:0;left:0;right:0;max-height:70vh;overflow-y:auto;transform:translateY(100%);transition:transform .3s ease;z-index:200;border-right:none;border-top:2px solid var(--ink);box-shadow:0 -4px 20px rgba(0,0,0,.15)}.sidebar.open{transform:translateY(0)}.sidebar-overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:199}.sidebar-overlay.visible{display:block}.stats-bar{flex-wrap:wrap}.stat-block{flex:1 1 50%}.detail-header{grid-template-columns:1fr}.detail-body{grid-template-columns:1fr}.about-inner{grid-template-columns:1fr}/* Round 8 #1: kill the Round 2 sticky data panel when the layout collapses to single-column. Sticky on a stacked block traps scroll. */.detail-data-panel{position:static;max-height:none;overflow-y:visible}}@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*{transition:none!important}}.back-to-top{position:fixed;bottom:2rem;right:2rem;width:44px;height:44px;background:var(--ink);color:var(--cream);border:none;border-radius:50%;font-size:1.25rem;cursor:pointer;opacity:0;visibility:hidden;transition:opacity .2s,visibility .2s;z-index:100}.back-to-top.visible{opacity:.8;visibility:visible}.back-to-top:hover{opacity:1}@media(max-width:900px){body:has(.mobile-filter-toggle) .back-to-top{bottom:84px;right:22px}}.keyboard-hints{font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);margin-top:var(--space-2);text-align:right}.keyboard-hints kbd{display:inline-block;background:var(--data-bg);border:1px solid var(--rule);border-radius:3px;padding:2px 6px;font-size:var(--type-data-xs);margin:0 2px}
/* Country Pages */
.country-page{padding:var(--space-7) var(--space-6);max-width:1400px;margin:0 auto}
.country-header{display:grid;grid-template-columns:auto 1fr auto;gap:var(--space-6);align-items:center;padding-bottom:var(--space-6);border-bottom:2px solid var(--ink);margin-bottom:40px}
.country-code-block{background:var(--ink);color:var(--cream);padding:var(--space-5) var(--space-6);text-align:center}
.country-code-large{font-family:var(--mono);font-size:32px;font-weight:600;letter-spacing:.1em}
.country-title-section h1.country-name{font-family:var(--font-display);font-size:var(--type-page-hero);font-weight:400;margin-bottom:var(--space-2)}
.country-subtitle{font-family:var(--font-prose);font-style:italic;color:var(--ink-muted);font-size:var(--type-body)}
/* .country-nav / .country-back-link removed 2026-04-26 (Round 7 #5) —
   breadcrumb covers the same orientation; same cleanup as Round 6
   .entity-back-link removal. */
/* Round 10 #2: per-entity stats-grid classes (.country-stats-grid, .technique-stats-grid, .decade-stats-grid) consolidated into the single .tag-stats-grid below. They were three rules doing the same job, none of them carrying the Round 9 #1 mobile scroll affordance. The unified .tag-stats-grid now owns all entity-page stat-card grids. */
.stat-card-title{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.15em;text-transform:uppercase;color:var(--ink-muted);margin-bottom:var(--space-3)}
.stat-card-value{font-family:var(--font-display);font-size:48px;font-weight:400;line-height:1}
.stat-card-detail{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted);margin-top:var(--space-2)}
.stat-card-list{display:flex;flex-wrap:wrap;gap:var(--space-2)}
/* stat-tag became clickable 2026-04-26 (Round 7 #3) — country page
   technique/decade chips and decade page country/technique chips now
   navigate to those facets. Touch target lifted to AA. The static
   variant (.stat-tag-static) keeps the visual treatment for non-link
   contexts (Format chips, where /formats/X.html doesn't exist). */
.stat-tag{display:inline-flex;align-items:center;gap:var(--space-1);font-family:var(--mono);font-size:var(--type-data-sm);background:var(--data-bg);padding:var(--space-2) 10px;min-height:44px;box-sizing:border-box;border:1px solid var(--rule);color:var(--ink-light);text-decoration:none;transition:border-color .2s,color .2s,background .2s}
.stat-tag:hover,.stat-tag:focus{border-color:var(--ink);color:var(--accent);background:var(--paper);outline:none}
.stat-tag-static{cursor:default}
.stat-tag-static:hover,.stat-tag-static:focus{border-color:var(--rule);color:var(--ink-light);background:var(--data-bg)}
.stat-tag-count{color:var(--ink-muted);font-style:normal}
/* Round 10 #2: canonical stat-card grid for ALL entity pages — country, technique, decade, genre, keyword, platform, studio, director, series. Was 4 parallel rules (country/technique/decade/tag) doing the same job with slightly different dimensions. Unified on the country/technique/decade dimensions (200px min, 20px gap, 48px mb, 24px card padding) which 3 of the 4 used. The Round 9 #1 mobile scroll-affordance rule below applies to all of them now. */
.tag-stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:20px;margin-bottom:var(--space-7)}
.tag-stat-card{background:var(--paper);border:1px solid var(--rule);padding:var(--space-5)}
/* Round 10 #1: removed — see unified .entity-films-section. */
.section-title{font-family:var(--font-display);font-size:24px;font-weight:400;margin-bottom:var(--space-5);padding-bottom:var(--space-3);border-bottom:1px solid var(--rule)}
/* Countries Index */
.countries-index{padding:var(--space-7) var(--space-6);max-width:1400px;margin:0 auto}
/* Round 12 ancillary: .countries-header / .countries-subtitle removed —
   replaced by .entity-index-header above (used by directors and studios too). */
.countries-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:20px}
.country-card{display:grid;grid-template-columns:80px 1fr;background:var(--paper);border:1px solid var(--rule);text-decoration:none;color:inherit;transition:border-color .2s,box-shadow .2s}
.country-card:hover{border-color:var(--ink);box-shadow:4px 4px 0 var(--rule)}
.country-card:focus{outline:2px solid var(--accent);outline-offset:2px}
.country-card-code{background:var(--ink);color:var(--cream);display:flex;align-items:center;justify-content:center;font-family:var(--mono);font-size:var(--type-body-sm);font-weight:600;letter-spacing:.1em}
.country-card-info{padding:20px}
.country-card-name{font-family:var(--font-display);font-size:20px;font-weight:400;margin-bottom:var(--space-2)}
.country-card-meta{display:flex;gap:var(--space-4);font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted);margin-bottom:var(--space-2)}
.country-card-count{color:var(--ink)}
.country-card-technique{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--accent);font-weight:500}
/* Filter link styling */
.filter-item .filter-link{text-decoration:none;color:inherit;display:block;flex:1}
.filter-item .filter-link:hover .name{color:var(--accent)}
.filter-item .filter-link .name{transition:color .15s}
@media(max-width:900px){.country-header{grid-template-columns:1fr;text-align:center}.country-code-block{width:fit-content;margin:0 auto}.countries-grid{grid-template-columns:1fr}}
/* Technique Pages */
.technique-page{padding:var(--space-7) var(--space-6);max-width:1400px;margin:0 auto}
.technique-header{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:var(--space-6);border-bottom:2px solid var(--ink);margin-bottom:40px}
.technique-title-section h1.technique-name{font-family:var(--font-display);font-size:42px;font-weight:400;margin-bottom:var(--space-3)}
.technique-description{font-family:var(--font-prose);font-size:18px;color:var(--ink-light);margin-bottom:var(--space-2);max-width:600px}
.technique-subtitle{font-family:var(--font-prose);font-style:italic;color:var(--ink-muted);font-size:var(--type-body)}
.technique-nav{text-align:right;padding-top:var(--space-2)}
.technique-back-link{font-family:var(--mono);font-size:var(--type-data);color:var(--ink-muted);text-decoration:none;letter-spacing:.05em}
.technique-back-link:hover{color:var(--accent)}
/* Round 10 #2: removed — see unified .tag-stats-grid above. */
/* Round 10 #1: removed — see unified .entity-films-section. */
.table-country-cell{font-family:var(--mono);font-size:var(--type-data-sm)}
.table-country-code{display:block;color:var(--accent);font-weight:600;letter-spacing:.05em}
.table-country-name{display:block;color:var(--ink-muted);font-size:var(--type-data-xs);margin-top:2px}
/* Techniques Index */
.techniques-index{padding:var(--space-7) var(--space-6);max-width:1400px;margin:0 auto}
.techniques-header{text-align:center;margin-bottom:var(--space-7);padding-bottom:var(--space-6);border-bottom:2px solid var(--ink)}
.techniques-header h1{font-family:var(--font-display);font-size:var(--type-page-hero);font-weight:400;margin-bottom:var(--space-3)}
.techniques-subtitle{font-family:var(--font-prose);font-style:italic;color:var(--ink-muted);font-size:var(--type-body)}
.techniques-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:20px}
.technique-card{display:block;background:var(--paper);border:1px solid var(--rule);text-decoration:none;color:inherit;transition:border-color .2s,box-shadow .2s;padding:var(--space-5)}
.technique-card:hover{border-color:var(--ink);box-shadow:4px 4px 0 var(--rule)}
.technique-card:focus{outline:2px solid var(--accent);outline-offset:2px}
.technique-card-name{font-family:var(--font-display);font-size:24px;font-weight:400;margin-bottom:var(--space-2)}
.technique-card-desc{font-family:var(--font-prose);font-size:var(--type-body-sm);color:var(--ink-light);margin-bottom:var(--space-3);line-height:1.5}
.technique-card-meta{display:flex;gap:var(--space-4);font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}
.technique-card-count{color:var(--ink);font-weight:500}
@media(max-width:900px){.technique-header{flex-direction:column;text-align:center}.technique-nav{text-align:center;margin-top:var(--space-4)}.techniques-grid{grid-template-columns:1fr}}
/* Directors Index — Round 12 #1/#2/#3 + ancillary unification.
   .directors-header / .directors-subtitle removed: now use .entity-index-header
   defined above. .directors-stats → .entity-index-stats. Per-card layout
   classes (.director-card, .director-name, .director-meta, etc.) stay because
   the visual is intentionally different from .country-card and .entity-card. */
.directors-index{padding:var(--space-7) var(--space-6);max-width:1400px;margin:0 auto}
.entity-index-stats{display:flex;justify-content:center;gap:var(--space-7);margin-bottom:var(--space-6);padding:var(--space-5);background:var(--data-bg);border:1px solid var(--rule)}
.entity-index-stat{text-align:center}
.entity-index-stat .stat-value{display:block;font-family:var(--font-display);font-size:36px;font-weight:400;color:var(--ink)}
.entity-index-stat .stat-label{font-family:var(--mono);font-size:var(--type-data-sm);text-transform:uppercase;letter-spacing:.1em;color:var(--ink-muted)}
.directors-alphabet{display:flex;flex-wrap:wrap;justify-content:center;gap:var(--space-2);margin-bottom:40px;padding:var(--space-4);background:var(--paper);border:1px solid var(--rule);position:sticky;top:0;z-index:20}
.directors-letter-section{scroll-margin-top:96px}
.studio-top-row{display:flex;flex-wrap:wrap;gap:var(--space-2);align-items:center;margin:0 0 var(--space-5)}
.studio-top-label{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted);text-transform:uppercase;letter-spacing:.1em}
.alphabet-link{font-family:var(--mono);font-size:var(--type-body-sm);font-weight:600;padding:var(--space-2) var(--space-3);text-decoration:none;color:var(--ink-muted);transition:color .15s,background .15s}
.alphabet-link:hover,.alphabet-link:focus{color:var(--accent);background:var(--cream)}
.directors-list{display:flex;flex-direction:column;gap:40px}
/* Round 12 #2: content-visibility:auto skips paint/layout for off-screen
   letter sections — initial render is fast even with 1,630 cards in the
   DOM. contain-intrinsic-size reserves a layout placeholder so scroll
   position doesn't jump as sections render in. ~600px is a reasonable
   estimate for an average letter; the browser corrects per actual content. */
/* rec #5 (2026-05-03): content-visibility:auto skips rendering off-screen letter sections on the 1630-director index. Tuned contain-intrinsic-size from 600px → 1200px to match the actual mean section height (~63 directors × ~3-col grid × ~80-100px per card). Saves ~50% paint time on initial load; degrades gracefully on browsers that don't support content-visibility (Firefox <125, older Safari) — full HTML still renders, no JS required, full crawler visibility. */.directors-letter-section{scroll-margin-top:20px;content-visibility:auto;contain-intrinsic-size:auto 1200px}/* rec #4 (2026-05-03): sort toggle on /decades/ index. Two pill buttons; active state uses the standard accent border. Pairs with the inline script in generateDecadeIndexPage that re-orders cards in the DOM by data-decade-year or data-decade-count. */.decades-sort-toggle{display:flex;gap:var(--space-2);justify-content:center;margin:0 auto var(--space-6);padding:0 var(--space-6);flex-wrap:wrap}.decades-sort-btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:var(--space-2) 18px;font-family:var(--mono);font-size:var(--type-data-sm);font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--ink-light);background:var(--paper);border:1px solid var(--rule);cursor:pointer;transition:color .15s,border-color .15s,background .15s}.decades-sort-btn:hover,.decades-sort-btn:focus{color:var(--accent);border-color:var(--accent);outline:none}.decades-sort-btn.is-active{color:var(--ink);background:var(--cream-dark);border-color:var(--accent);border-bottom-width:3px;padding-bottom:6px}@media(max-width:600px){.decades-sort-toggle{padding:0 var(--space-4)}.decades-sort-btn{font-size:var(--type-data-xs);padding:6px 14px}}
.letter-heading{font-family:var(--font-display);font-size:32px;font-weight:400;margin-bottom:20px;padding-bottom:var(--space-3);border-bottom:1px solid var(--rule);color:var(--accent)}
.directors-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:var(--space-3)}
.director-card{display:flex;justify-content:space-between;align-items:center;padding:var(--space-4) 20px;background:var(--paper);border:1px solid var(--rule);text-decoration:none;color:inherit;transition:border-color .2s,box-shadow .2s}
.director-card:hover{border-color:var(--ink);box-shadow:3px 3px 0 var(--rule)}
.director-card:focus{outline:2px solid var(--accent);outline-offset:2px}
.director-name{font-family:var(--font-prose);font-size:var(--type-body);color:var(--ink)}
.director-meta{display:flex;flex-direction:column;align-items:flex-end;gap:2px}
.director-count{font-family:var(--mono);font-size:var(--type-data);color:var(--ink);font-weight:500}
.director-countries{font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);letter-spacing:.05em}
/* Round 12 #3: "Most prolific" / "Most films" chip strip above the alphabet
   nav. Discovery surface — without it the user lands on the first alphabetical
   entry which is rarely the most interesting. */
.entity-index-top{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px;margin-bottom:var(--space-5);padding:14px var(--space-4);background:var(--cream-dark,var(--data-bg));border:1px solid var(--rule);border-left:3px solid var(--accent)}
.entity-index-top-label{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.15em;text-transform:uppercase;color:var(--ink-muted);font-weight:600;flex:0 0 auto}
.entity-index-top-chips{display:flex;flex-wrap:wrap;gap:6px;flex:1}
.entity-index-top-chip{display:inline-flex;align-items:baseline;gap:6px;padding:6px 10px;background:var(--paper);border:1px solid var(--rule);font-family:var(--font-prose);font-size:var(--type-meta);color:var(--ink);text-decoration:none;transition:border-color .2s,color .2s}
.entity-index-top-chip:hover,.entity-index-top-chip:focus{border-color:var(--ink);color:var(--accent);outline:none}
.entity-index-top-chip-count{font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);font-weight:600}
@media(max-width:900px){.entity-index-stats{flex-direction:column;gap:var(--space-4)}.directors-grid{grid-template-columns:1fr}.entity-index-top{flex-direction:column;align-items:stretch;gap:var(--space-2)}.entity-index-top-label{flex:0 0 auto}}
/* Decade Pages */
.decade-page{padding:var(--space-7) var(--space-6);max-width:1400px;margin:0 auto}
/* .decade-header / .decade-name / .decade-range / .decade-description /
   .decade-subtitle removed 2026-05-03 — unified .facet-hero pattern now
   handles the page title block. See generateDecadePage above. */
/* .decade-nav / .decade-back-link removed 2026-04-26 (Round 7 #5). */
/* Round 10 #2: removed — see unified .tag-stats-grid above. */
/* Round 10 #1: removed — see unified .entity-films-section. */
/* Decades Index */
.decades-index{padding:var(--space-7) var(--space-6);max-width:1200px;margin:0 auto}
.decades-header{text-align:center;margin-bottom:var(--space-7);padding-bottom:var(--space-6);border-bottom:2px solid var(--ink)}
.decades-header h1{font-family:var(--font-display);font-size:var(--type-page-hero);font-weight:400;margin-bottom:var(--space-3)}
.decades-subtitle{font-family:var(--font-prose);font-style:italic;color:var(--ink-muted);font-size:var(--type-body)}
.decades-timeline{display:flex;flex-direction:column;gap:var(--space-4)}
.decade-card{display:grid;grid-template-columns:120px 1fr;background:var(--paper);border:1px solid var(--rule);text-decoration:none;color:inherit;transition:border-color .2s,box-shadow .2s}
.decade-card:hover{border-color:var(--ink);box-shadow:4px 4px 0 var(--rule)}
.decade-card:focus{outline:2px solid var(--accent);outline-offset:2px}
.decade-card-year{background:var(--ink);color:var(--cream);display:flex;align-items:center;justify-content:center;font-family:var(--font-display);font-size:28px;font-weight:400}
.decade-card-info{padding:var(--space-5)}
.decade-card-title{font-family:var(--mono);font-size:var(--type-data);letter-spacing:.1em;color:var(--ink-muted);margin-bottom:var(--space-2)}
.decade-card-desc{font-family:var(--font-prose);font-size:var(--type-body);color:var(--ink);margin-bottom:var(--space-3);line-height:1.5}
.decade-card-meta{display:flex;gap:var(--space-5);font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}
.decade-card-count{color:var(--accent);font-weight:600}
.decade-card-country{color:var(--ink-light)}
@media(max-width:900px){.decade-card{grid-template-columns:80px 1fr}.decade-card-year{font-size:20px}}
/* Random Button & Film of the Day */
.search-actions{display:flex;gap:var(--space-3);align-items:center}
.random-btn{background:var(--ink);color:var(--cream);border:none;padding:10px var(--space-4);font-family:var(--mono);font-size:var(--type-data);font-weight:500;cursor:pointer;transition:background .2s;white-space:nowrap}
.random-btn:hover,.random-btn:focus{background:var(--accent);outline:none}
.film-of-day{background:var(--paper);border:2px solid var(--accent);border-left-width:4px;padding:20px var(--space-5);margin:20px var(--space-6);display:flex;justify-content:space-between;align-items:center;gap:var(--space-5)}
/* Round 9 #5: hide the FotD mount when filters/search are active. Toggled by updateDisplay() in app.js. */
#film-of-day-mount.is-hidden{display:none}
.film-of-day-header{display:flex;justify-content:space-between;align-items:center;gap:var(--space-3);margin-bottom:var(--space-3)}
.film-of-day-label{font-family:var(--mono);font-size:var(--type-data-xs);letter-spacing:.15em;text-transform:uppercase;color:var(--accent);font-weight:600}
.film-of-day-date{font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted)}
.film-of-day-content{display:flex;justify-content:space-between;align-items:center;gap:var(--space-5);flex:1}
.film-of-day-info{flex:1}
.film-of-day-title{font-family:var(--font-display);font-size:22px;font-weight:500;text-decoration:none;color:var(--ink);display:block;margin-bottom:var(--space-2)}
.film-of-day-title:hover{color:var(--accent)}
.film-of-day-meta{display:flex;gap:var(--space-4);font-family:var(--mono);font-size:var(--type-data);margin-bottom:var(--space-2)}
.film-of-day-year{color:var(--ink);font-weight:500}
.film-of-day-country{color:var(--accent);font-weight:600}
.film-of-day-technique{color:var(--ink-muted)}
.film-of-day-synopsis{font-family:var(--font-prose);font-size:var(--type-body-sm);color:var(--ink-light);margin:0;line-height:1.5}
.film-of-day-actions{display:flex;gap:var(--space-3);flex-shrink:0}
.film-of-day-watch-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:44px;box-sizing:border-box;font-family:var(--mono);font-size:var(--type-data-sm);padding:10px var(--space-4);background:var(--ink);color:var(--cream);text-decoration:none;transition:background .2s}
.film-of-day-watch-btn:hover{background:var(--accent)}
/* Gated FotD CTA — Restricted/Unverified status. Honest about the gating
   without making the card look broken: muted ink instead of bright crimson
   on hover, lock icon + platform name surfaces the actual ask. */
.film-of-day-watch-btn-gated{background:transparent;color:var(--ink);border:1px solid var(--ink);font-weight:500}
.film-of-day-watch-btn-gated:hover{background:var(--ink);color:var(--cream)}
.footer-random{font-family:var(--mono);font-size:var(--type-data-sm);color:rgba(255,255,255,.6);text-decoration:none;transition:color .2s}
.footer-random:hover{color:var(--cream)}
@media(max-width:900px){.search-actions{flex-direction:column;align-items:stretch;gap:var(--space-2)}.search-box input{width:100%}.film-of-day{flex-direction:column;margin:20px var(--space-4)}.film-of-day-content{flex-direction:column;align-items:flex-start}.film-of-day-actions{width:100%;justify-content:flex-start}}
/* Related Films */
.related-films{padding:var(--space-7) var(--space-6);max-width:1200px;margin:0 auto;border-top:2px solid var(--rule)}
.related-section{margin-bottom:40px}
.related-section:last-child{margin-bottom:0}
.related-header{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:20px;padding-bottom:var(--space-3);border-bottom:1px solid var(--rule)}
.related-header a{font-family:var(--font-display);font-size:var(--type-section-hero);font-weight:400;text-decoration:none;color:var(--ink)}
.related-header a:hover{color:var(--accent)}
.related-count{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted);letter-spacing:.05em}
.related-count:hover{color:var(--accent)}
.related-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:var(--space-4)}
.related-card{display:block;background:var(--paper);border:1px solid var(--rule);padding:var(--space-4);min-height:44px;box-sizing:border-box;text-decoration:none;color:inherit;transition:border-color .2s,box-shadow .2s;position:relative}
.related-card:hover{border-color:var(--ink);box-shadow:3px 3px 0 var(--rule)}
.related-card:focus{outline:2px solid var(--accent);outline-offset:2px}
.related-title{display:block;font-family:var(--font-display);font-size:15px;font-weight:500;line-height:1.3;margin-bottom:var(--space-2);color:var(--ink)}
.related-meta{display:block;font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}
.related-watch{position:absolute;top:12px;right:12px;font-size:var(--type-data);color:var(--accent)}
.related-watch-gated{color:var(--ink-muted)}
/* Folded "More like this" expander — keeps Decade/Technique sections
   accessible without dumping 25 cards on every detail page. */
.related-extra{margin-top:var(--space-5);border-top:1px solid var(--rule);padding-top:var(--space-5)}
.related-extra-summary{font-family:var(--mono);font-size:var(--type-data-sm);letter-spacing:.1em;text-transform:uppercase;color:var(--ink-muted);cursor:pointer;padding:var(--space-3) 0;min-height:44px;display:flex;align-items:center;list-style:none;transition:color .15s}
.related-extra-summary::-webkit-details-marker{display:none}
.related-extra-summary::before{content:'▸';margin-right:var(--space-2);color:var(--ink-muted);transition:transform .15s}
.related-extra[open] .related-extra-summary::before{transform:rotate(90deg);display:inline-block}
.related-extra-summary:hover,.related-extra-summary:focus{color:var(--accent)}
.related-extra[open] .related-extra-summary{margin-bottom:var(--space-5)}
@media(max-width:900px){.related-films{padding:var(--space-6) var(--space-4)}.related-grid{grid-template-columns:repeat(auto-fill,minmax(160px,1fr))}.related-header{flex-direction:column;gap:var(--space-2)}.related-header a{font-size:18px}}
/* 404 Error Page */
.error-page{display:flex;align-items:center;justify-content:center;min-height:60vh;padding:var(--space-7) var(--space-6)}
.error-content{text-align:center;max-width:500px}
.error-code{font-family:var(--mono);font-size:120px;font-weight:600;color:var(--rule);line-height:1;margin-bottom:var(--space-4)}
.error-title{font-family:var(--font-display);font-size:var(--type-page-hero);font-weight:400;margin-bottom:var(--space-4)}
.error-message{font-family:var(--font-prose);font-size:18px;color:var(--ink-muted);margin-bottom:var(--space-5)}
/* Echoes the URL the user actually tried — populated by inline JS on
   the 404 page, hidden when JS is off (window.location unavailable to
   the template). Sits above the search form as recovery context. */
.error-path{font-family:var(--mono);font-size:var(--type-data);color:var(--ink-muted);margin-bottom:var(--space-5);word-break:break-all}
.error-path code{background:var(--data-bg);padding:2px 6px;color:var(--ink);border-radius:2px}
/* Round 8 #8: max-width:min(380px,100%) keeps the form bounded on
   desktop but allows full-width on <380px viewports (iPhone SE etc). */
.error-search{display:flex;gap:0;justify-content:center;margin-bottom:var(--space-5);max-width:min(380px,100%);margin-left:auto;margin-right:auto}
.error-search-input{flex:1;padding:var(--space-3) var(--space-4);border:1px solid var(--rule);border-right:none;background:var(--paper);font-family:var(--mono);font-size:var(--type-meta);min-height:44px;box-sizing:border-box}
.error-search-input:focus{outline:2px solid var(--accent);outline-offset:-2px;border-color:var(--ink)}
.error-search-btn{padding:var(--space-3) 20px;border:1px solid var(--ink);background:var(--ink);color:var(--cream);font-family:var(--mono);font-size:var(--type-data-sm);font-weight:600;letter-spacing:.1em;text-transform:uppercase;cursor:pointer;min-height:44px;box-sizing:border-box;transition:background .2s}
.error-search-btn:hover,.error-search-btn:focus{background:var(--accent);border-color:var(--accent);outline:none}
.error-actions{display:flex;gap:var(--space-4);justify-content:center;flex-wrap:wrap}
.error-btn{font-family:var(--mono);font-size:var(--type-data);font-weight:500;padding:14px var(--space-5);min-height:44px;box-sizing:border-box;display:inline-flex;align-items:center;text-decoration:none;transition:all .2s}
.error-btn-primary{background:var(--ink);color:var(--cream)}
.error-btn-primary:hover,.error-btn-primary:focus{background:var(--accent);outline:none}
.error-btn-secondary{background:var(--paper);color:var(--ink);border:1px solid var(--rule)}
.error-btn-secondary:hover,.error-btn-secondary:focus{border-color:var(--ink);outline:none}
/* Empty search state */
/* Shared empty-state pattern. Five "nothing here" surfaces share this:
   .no-results (homepage filter→nothing), .no-content (detail page no
   prose), .no-links (watch-links section all dead), and the 404 page's
   .error-content. Pattern: centered text, muted color, optional CTA.
   See generateFilmPage / generate404Page / generateIndexPage for usage. */
.empty-state{text-align:center;color:var(--ink-muted);font-family:var(--font-prose);font-style:italic;font-size:15px;line-height:1.6}
.empty-state-title{font-family:var(--font-display);font-style:normal;font-size:var(--type-section-hero);color:var(--ink);margin-bottom:var(--space-3)}
.empty-state-message{margin-bottom:var(--space-4)}
.empty-state-cta{display:inline-flex;align-items:center;font-family:var(--mono);font-style:normal;font-size:var(--type-data);color:var(--ink-muted);text-decoration:underline;text-underline-offset:3px;padding:var(--space-3) 0;min-height:44px;transition:color .15s}
.empty-state-cta:hover,.empty-state-cta:focus{color:var(--accent)}
.no-results{padding:var(--space-7) var(--space-6);background:var(--paper);text-align:center;color:var(--ink-muted);font-family:var(--font-prose);font-style:italic;font-size:15px;line-height:1.6}
.no-results-title{font-family:var(--font-display);font-style:normal;font-size:var(--type-section-hero);color:var(--ink);margin-bottom:var(--space-3)}
.no-results-message{font-family:var(--font-prose);color:var(--ink-muted);font-size:var(--type-body);margin-bottom:var(--space-4)}
.clear-all-btn{background:var(--ink);color:var(--cream);border:none;padding:var(--space-3) var(--space-5);min-height:44px;box-sizing:border-box;font-family:var(--mono);font-size:var(--type-data);font-weight:500;cursor:pointer;transition:background .2s;margin-top:var(--space-2)}
.clear-all-btn:hover,.clear-all-btn:focus{background:var(--accent);outline:none}
/* Sortable table headers */
.sortable{cursor:pointer;user-select:none;transition:color .15s}
.sortable:hover{color:var(--accent)}
.sort-indicator{margin-left:var(--space-1);opacity:0.4;font-size:var(--type-data-xs)}
.sortable.active .sort-indicator{opacity:1;color:var(--accent)}
/* Watch Links Section */
.watch-links-section{margin-top:var(--space-6);padding:var(--space-5);background:var(--data-bg);border:1px solid var(--rule)}
.watch-links-section h3{font-family:var(--font-display);font-size:18px;font-weight:400;margin-bottom:var(--space-4)}
.watch-links-grid{display:flex;flex-direction:column;gap:var(--space-2)}
.watch-link-group{display:flex;flex-direction:column;gap:var(--space-2)}
.group-label{font-family:var(--mono);font-size:var(--type-data-xs);text-transform:uppercase;letter-spacing:.08em;color:var(--ink-muted);margin:var(--space-2) 0 var(--space-1)}
.watch-link-card{display:flex;align-items:center;gap:var(--space-3);padding:var(--space-3) var(--space-4);background:var(--paper);border:1px solid var(--rule);text-decoration:none;color:var(--ink);transition:border-color .2s,box-shadow .2s}
.watch-link-card:hover{border-color:var(--ink);box-shadow:2px 2px 0 var(--rule);transform:translateY(-1px)}
/* Gated card — Restricted/Unverified status. URL works but needs login,
   region access, or paid subscription. Slightly desaturated so primary
   "▶ WATCH" CTA still wins on rows with multiple links. */
.watch-link-card-gated{background:color-mix(in srgb,var(--paper) 85%,var(--data-bg));border-color:var(--rule);opacity:.92}
.watch-link-card-gated:hover{opacity:1}
.link-gate-icon{display:inline-block;margin-left:var(--space-1);vertical-align:-1px;color:var(--ink-muted)}
/* Row-level gated watch button. Applied via .watch-btn-gated next to .watch-btn
   in the renderRow template — hex of the lock instead of the play triangle. */
/* Round 13 #3: was transparent + --ink-muted text + --rule border (read as "disabled"). Reconciled to mirror .detail-watch-btn-gated's secondary-action treatment — full --ink text + --ink border — so the SAME gated state sends the SAME signal in the table as it does in the film hero. Border kept at 1px (vs 1.5px on hero) because table-row buttons are smaller; visual weight scales with size. */
.watch-btn-gated{background:transparent;color:var(--ink);border:1px solid var(--ink);font-weight:500}
.watch-btn-gated:hover,.watch-btn-gated:focus{background:var(--ink);color:var(--cream);border-color:var(--ink);outline:none}
/* Round 11 #2: .link-icon rule removed — emoji column dropped from the
   watch-link-card. The platform name carries the identity; cross-OS emoji
   inconsistency goes away. */
.link-info{display:flex;flex-wrap:wrap;align-items:center;gap:6px;flex:1;min-width:0}
.link-platform{font-family:var(--font-prose);font-size:15px;font-weight:600}
/* Round 15 #3: switched .link-badge text from color:white to color:var(--ink). White-on-mid-tone-saturated-bg failed WCAG AA on EVERY badge color (Free 2.0:1 / Ads 1.8:1 / Sub 2.5:1 / Rent 2.4:1 / Buy 3.8:1 / Disc 3.7:1 / Region 3.6:1 — none passed 4.5:1). Ink-on-saturated-bg passes for 6 of 7 (Region marginal at 4.1:1; acceptable for low-frequency Region-Locked use). */
.link-badge{display:inline-block;padding:3px var(--space-2);border-radius:9999px;font-family:var(--mono);font-size:var(--type-data-xs);font-weight:600;color:var(--ink);text-transform:uppercase;letter-spacing:.03em}
/* Round 15 #2: badge background classes — replace inline style=background:#hex emitted by watch-links-renderer.js. ACCESS_BADGES.class field already provides the right name (badge-free, badge-ads, etc). */
.badge-free{background:var(--badge-free)}
.badge-ads{background:var(--badge-ads)}
.badge-sub{background:var(--badge-sub)}
.badge-rent{background:var(--badge-rent)}
.badge-buy{background:var(--badge-buy)}
.badge-disc{background:var(--badge-disc)}
.badge-region{background:var(--badge-region)}
.link-chips{display:flex;gap:var(--space-1);flex-wrap:wrap}
.chip{display:inline-block;padding:2px 6px;border-radius:4px;font-family:var(--mono);font-size:var(--type-data-xs);background:var(--data-bg);color:var(--ink-muted)}
.link-notes{font-family:var(--font-prose);font-size:var(--type-data);color:var(--ink-muted);font-style:italic;width:100%}
/* Round 11 #1: was a binary ✅/⚠️ glyph at 14px with the date hidden in
   a title attribute. Now renders as inline text ("verified Feb 2026") so
   the freshness signal is legible without hover and announces correctly
   to screen readers. .verified-date-stale is the >9-month modifier;
   .verified-date-unverified is the legacy "Unverified"/"Restricted" fallback. */
.verified-date{flex-shrink:0;font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted);letter-spacing:.03em;text-transform:lowercase;white-space:nowrap}
.verified-date-stale{color:var(--ink-muted);font-style:italic}
.verified-date-unverified{color:var(--ink-muted)}
.status-icon{flex-shrink:0;font-size:var(--type-body-sm)}
.no-links{font-family:var(--font-prose);color:var(--ink-muted);font-style:italic}
.dead-links-notice{margin-top:var(--space-2);font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-light)}
/* Round 11 #3: don't hide .link-chips on mobile — same Round 8 #2 shape
   (subs-badge fix). Quality (480p/HD) and language (Dubbed EN, Subs JA)
   are top-3 decision factors for international animation. Shrink to 9px
   inline next to the platform name instead of vanishing. */
@media(max-width:600px){.watch-link-card{padding:var(--space-2) var(--space-3)}.chip{font-size:12px;padding:1px var(--space-1)}.link-chips{gap:3px}}
/* Research Sources */
.research-sources{margin-top:var(--space-6);padding:20px;background:var(--cream);border:1px solid var(--rule);border-left:3px solid var(--accent)}
.research-sources h2{font-family:var(--font-display);font-size:var(--type-body);font-weight:400;margin-bottom:var(--space-3);color:var(--ink-muted)}
.sources-list{font-family:var(--mono);font-size:var(--type-data);color:var(--ink-light);line-height:1.8}
/* Film Tags */
.film-tags{margin-top:var(--space-6)}
.tag-section{margin-bottom:var(--space-4)}
.tag-label{font-family:var(--mono);font-size:var(--type-data-xs);text-transform:uppercase;letter-spacing:.1em;color:var(--ink-muted);display:block;margin-bottom:var(--space-2)}
.tag-list{display:flex;flex-wrap:wrap;gap:var(--space-2)}
.tag{display:inline-flex;align-items:center;padding:var(--space-2) var(--space-3);min-height:44px;box-sizing:border-box;font-family:var(--mono);font-size:var(--type-data);text-decoration:none;border:1px solid var(--rule);transition:all .2s}.tag:hover{border-color:var(--ink);color:var(--accent)}.tag:focus{outline:2px solid var(--accent);outline-offset:2px;color:var(--accent)}
.tag:hover{border-color:var(--ink);background:var(--cream)}
.genre-tag{background:var(--paper);color:var(--ink)}
.keyword-tag{background:var(--data-bg);color:var(--ink-light)}
/* Entity Pages (Studios, Directors, Series) */
.entity-page{padding:var(--space-7) var(--space-6);max-width:1200px;margin:0 auto}
.entity-header{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:var(--space-6);border-bottom:2px solid var(--ink);margin-bottom:var(--space-6)}
.entity-title-section{flex:1}
.entity-name{font-family:var(--font-display);font-size:var(--type-page-hero);font-weight:400;margin-bottom:var(--space-2)}
.entity-native-name{font-family:var(--font-prose);font-size:20px;font-style:italic;color:var(--ink-muted);margin-bottom:var(--space-2)}
.entity-subtitle{font-family:var(--font-prose);color:var(--ink-light);font-size:var(--type-body);margin-bottom:var(--space-1)}
.entity-dates{font-family:var(--mono);font-size:var(--type-meta);color:var(--ink-muted)}
.entity-type-badge{display:inline-block;font-family:var(--mono);font-size:var(--type-data-sm);padding:var(--space-1) 10px;background:var(--accent);color:var(--cream);text-transform:uppercase;letter-spacing:.1em;margin-bottom:var(--space-3)}
.entity-type-badge.small{font-size:var(--type-data-xs);padding:3px var(--space-2);margin-bottom:var(--space-2)}
.entity-nav{text-align:right}
/* .entity-back-link removed 2026-04-26 (Round 6 #4) — breadcrumb covers
   the same orientation; three back-affordances per page was two too many. */
.entity-description{margin-bottom:var(--space-6)}
.entity-description h3{font-family:var(--font-display);font-size:18px;font-weight:400;margin-bottom:var(--space-3)}
.entity-description p{font-family:var(--font-prose);font-size:var(--type-body);line-height:1.8;color:var(--ink-light)}
.entity-meta-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:var(--space-4);margin-bottom:var(--space-6)}
.entity-meta-card{background:var(--paper);border:1px solid var(--rule);padding:20px}
.meta-card-title{font-family:var(--mono);font-size:var(--type-data-xs);text-transform:uppercase;letter-spacing:.1em;color:var(--ink-muted);margin-bottom:var(--space-2)}
.meta-card-value{font-family:var(--font-display);font-size:28px;font-weight:400}
.meta-card-detail{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted);margin-top:var(--space-1)}
.meta-card-tags{display:flex;flex-wrap:wrap;gap:6px}
/* meta-tag became clickable 2026-04-26 (Round 6 #3) — Notable Techniques
   now link to /techniques/X.html. Bumped to AA touch target for the
   tap-to-explore behavior. */
.meta-tag{display:inline-flex;align-items:center;font-family:var(--mono);font-size:var(--type-data-sm);padding:var(--space-2) 10px;min-height:44px;box-sizing:border-box;background:var(--data-bg);border:1px solid var(--rule);color:var(--ink-light);text-decoration:none;transition:border-color .2s,color .2s}
.meta-tag:hover{border-color:var(--ink);color:var(--accent)}
.meta-tag:focus{outline:2px solid var(--accent);outline-offset:2px;color:var(--accent)}
/* Inline links inside entity headers (country, nationality) — kept low-key
   so they don't compete with the Playfair entity name. */
.entity-meta-link{color:inherit;text-decoration:underline;text-decoration-color:var(--rule);text-underline-offset:3px;transition:text-decoration-color .15s,color .15s}
.entity-meta-link.is-static{text-decoration:none}.meta-tag.is-static{color:var(--ink-light);cursor:default}
.entity-meta-link:hover,.entity-meta-link:focus{color:var(--accent);text-decoration-color:var(--accent);outline:none}
/* Director bio section — replaces the three stacked entity-description
   blocks with one section + sub-headers. Round 6 #5 hierarchy fix. */
.entity-bio{margin-bottom:var(--space-6)}
.entity-bio-block{margin-bottom:var(--space-5)}
.entity-bio-block:last-child{margin-bottom:0}
.entity-bio-label{font-family:var(--mono);font-size:var(--type-data-sm);text-transform:uppercase;letter-spacing:.1em;color:var(--ink-muted);margin-bottom:var(--space-2);font-weight:600}
.entity-bio-block p{font-family:var(--font-prose);font-size:var(--type-body);line-height:1.8;color:var(--ink-light)}
.entity-links{margin-bottom:var(--space-6)}
.entity-links h3{font-family:var(--font-display);font-size:18px;font-weight:400;margin-bottom:var(--space-3)}
.entity-link{display:flex;align-items:center;font-family:var(--mono);font-size:var(--type-meta);color:var(--ink-light);text-decoration:none;padding:var(--space-3) 0;min-height:44px;box-sizing:border-box;border-bottom:1px solid var(--rule)}
.entity-link:hover{color:var(--accent)}
.entity-link:focus{outline:2px solid var(--accent);outline-offset:2px;color:var(--accent)}
.entity-awards{margin-bottom:var(--space-6);padding:20px;background:var(--data-bg);border:1px solid var(--rule)}
.entity-awards h3{font-family:var(--font-display);font-size:18px;font-weight:400;margin-bottom:var(--space-3)}
.entity-awards p{font-family:var(--font-prose);font-size:15px;color:var(--ink-light);line-height:1.7}
.entity-collaborators{margin-bottom:var(--space-6)}
.entity-collaborators h3{font-family:var(--font-display);font-size:18px;font-weight:400;margin-bottom:var(--space-3)}
.collaborator-tags{display:flex;flex-wrap:wrap;gap:var(--space-2)}
.collaborator-tag{display:inline-flex;align-items:center;gap:var(--space-1);font-family:var(--mono);font-size:var(--type-data);padding:10px var(--space-3);min-height:44px;box-sizing:border-box;background:var(--paper);border:1px solid var(--rule);color:var(--ink-light);text-decoration:none;transition:border-color .2s,color .2s}
.collaborator-tag:hover{border-color:var(--ink);color:var(--accent)}
.collaborator-tag:focus{outline:2px solid var(--accent);outline-offset:2px;color:var(--accent)}
.collab-count{color:var(--ink-muted);font-size:var(--type-data-sm)}
.entity-watch-order{margin-bottom:var(--space-6);padding:20px;background:var(--paper);border:1px solid var(--rule)}
.entity-watch-order h3{font-family:var(--font-display);font-size:18px;font-weight:400;margin-bottom:var(--space-3)}
.watch-order-content{font-family:var(--font-prose);font-size:15px;color:var(--ink-light);line-height:1.8}
.watch-order-list{margin:var(--space-3) 0;padding-left:var(--space-5)}
.watch-order-list li{margin-bottom:var(--space-2);padding-left:var(--space-2)}
.watch-order-header{font-family:var(--mono);font-size:var(--type-data);text-transform:uppercase;letter-spacing:.1em;color:var(--ink-muted);margin:var(--space-4) 0 var(--space-2)}
ol.watch-order-list{list-style:decimal}
ul.watch-order-list{list-style:disc}
.entity-films-section{margin-top:40px}
/* Round 10 #1: search box + watchable/subs filter pills + result counter
   above entity-page tables. Self-contained component; no homepage app.js
   dependency. The :has() selector on .entity-filter-pill toggles the
   ink-on-cream styling when the inner checkbox is checked — modern
   browsers support :has() (Safari 15.4+, Chrome 105+, Firefox 121+);
   older browsers degrade to a static checkbox visual which still works. */
.entity-controls{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-3);margin-bottom:var(--space-5);padding:14px var(--space-4);background:var(--paper);border:1px solid var(--rule)}
.entity-search-input{flex:1 1 280px;padding:10px 14px;border:1px solid var(--rule);background:var(--cream);font-family:var(--mono);font-size:var(--type-data);min-width:0;min-height:44px;box-sizing:border-box}
.entity-search-input:focus{outline:2px solid var(--accent);outline-offset:-2px;border-color:var(--ink)}
.entity-filter-pill{display:inline-flex;align-items:center;gap:6px;font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-light);cursor:pointer;padding:var(--space-2) var(--space-3);border:1px solid var(--rule);background:var(--cream);min-height:44px;box-sizing:border-box;transition:background .15s,border-color .15s,color .15s;letter-spacing:.05em;text-transform:uppercase;font-weight:500;-webkit-user-select:none;user-select:none}
.entity-filter-pill:hover{background:var(--data-bg)}
.entity-filter-pill input{margin:0;cursor:pointer}
.entity-filter-pill:has(input:checked){background:var(--ink);color:var(--cream);border-color:var(--ink)}
.entity-result-count{margin-left:auto;font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}
@media(max-width:600px){.entity-controls{padding:var(--space-3);gap:var(--space-2)}.entity-result-count{margin-left:0;width:100%;text-align:center}}
/* Entity Index Pages */
.entity-index{padding:var(--space-7) var(--space-6);max-width:1400px;margin:0 auto}
.entity-index-header{text-align:center;margin-bottom:var(--space-7);padding-bottom:var(--space-6);border-bottom:2px solid var(--ink)}
.entity-index-header h1{font-family:var(--font-display);font-size:48px;font-weight:400;margin-bottom:var(--space-3)}
.entity-index-subtitle{font-family:var(--font-prose);font-style:italic;color:var(--ink-muted);font-size:var(--type-body)}
.entity-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:var(--space-4)}
.entity-card{display:block;background:var(--paper);border:1px solid var(--rule);padding:20px;text-decoration:none;color:inherit;transition:border-color .2s,box-shadow .2s}
.entity-card:hover{border-color:var(--ink);box-shadow:4px 4px 0 var(--rule)}
.entity-card-name{font-family:var(--font-display);font-size:20px;font-weight:400;margin-bottom:var(--space-2);color:var(--ink)}
.entity-card-meta{display:flex;gap:var(--space-3);font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted);margin-bottom:var(--space-1)}
.entity-card-country{color:var(--accent)}
.entity-card-count{color:var(--ink)}
.entity-card-dates{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}
/* Tag Pages (Genres, Keywords) */
.tag-page{padding:var(--space-7) var(--space-6);max-width:1200px;margin:0 auto}
.tag-header{text-align:center;margin-bottom:40px;padding-bottom:var(--space-6);border-bottom:2px solid var(--ink)}
.tag-type{display:inline-block;font-family:var(--mono);font-size:var(--type-data-sm);padding:var(--space-1) var(--space-3);background:var(--ink);color:var(--cream);text-transform:uppercase;letter-spacing:.15em;margin-bottom:var(--space-3)}
.tag-name{font-family:var(--font-display);font-size:48px;font-weight:400;margin-bottom:var(--space-2)}
.tag-count{font-family:var(--mono);font-size:var(--type-body-sm);color:var(--ink-muted)}
.tag-films-section{margin-top:var(--space-5)}
/* Tag Cloud */
.tag-cloud{display:flex;flex-wrap:wrap;gap:var(--space-3);justify-content:center;padding:var(--space-5)}
.tag-cloud-item{display:inline-flex;align-items:center;gap:var(--space-2);padding:10px var(--space-4);background:var(--paper);border:1px solid var(--rule);text-decoration:none;color:var(--ink);transition:all .2s;border-radius:4px}
.tag-cloud-item:hover{border-color:var(--ink);box-shadow:3px 3px 0 var(--rule);transform:translateY(-1px)}
.tag-cloud-item .tag-name{font-family:var(--font-prose)}
.tag-cloud-item .tag-count{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted);background:var(--data-bg);padding:2px 6px;border-radius:3px}
.tag-size-xs{font-size:var(--type-meta);padding:6px 10px}
.tag-size-xs .tag-count{font-size:var(--type-data-xs)}
.tag-size-sm{font-size:var(--type-body-sm);padding:var(--space-2) var(--space-3)}
.tag-size-md{font-size:var(--type-body);padding:10px var(--space-4)}
.tag-size-lg{font-size:18px;padding:var(--space-3) 18px;font-weight:500}
.tag-size-xl{font-size:22px;padding:14px 22px;font-weight:500;background:var(--data-bg)}
@media(max-width:900px){.tag-cloud{gap:var(--space-2);padding:var(--space-4)}.tag-cloud-item{padding:var(--space-2) var(--space-3)}}
/* Collapsible Sidebar Sections */
.collapsible-header{cursor:pointer;user-select:none;display:flex;justify-content:space-between;align-items:center}
.collapse-icon{font-size:var(--type-data-xs);color:var(--ink-muted);transition:transform .2s}
.collapsible-content.collapsed{display:none}
/* Footer Report Link */
.footer-links{display:flex;gap:var(--space-5);align-items:center}
.footer-report{font-family:var(--mono);font-size:var(--type-data-sm);color:rgba(255,255,255,.5);text-decoration:none}
.footer-report:hover{color:var(--cream)}
/* Series type in film meta */
.series-type{font-family:var(--mono);font-size:var(--type-data-sm);color:var(--ink-muted)}
/* Breadcrumb Navigation */
.breadcrumb{padding:var(--space-3) var(--space-6);background:var(--paper);border-bottom:1px solid var(--rule);font-family:var(--mono);font-size:var(--type-data)}
.breadcrumb-list{display:flex;flex-wrap:wrap;align-items:center;list-style:none;gap:0}
.breadcrumb-item{display:inline-flex;align-items:center}
.breadcrumb-item a{color:var(--ink-muted);text-decoration:none;transition:color .15s}
.breadcrumb-item a:hover{color:var(--accent)}
.breadcrumb-item span[aria-current]{color:var(--ink);font-weight:500}
.breadcrumb-sep{color:var(--ink-muted);margin:0 var(--space-2)}
@media(max-width:900px){.entity-header{flex-direction:column}.entity-nav{margin-top:var(--space-4)}.entity-grid{grid-template-columns:1fr}.breadcrumb{padding:var(--space-3) var(--space-4);font-size:var(--type-data-sm)}.breadcrumb-sep{margin:0 6px}.main-nav{gap:20px;padding:14px var(--space-4);flex-wrap:wrap}}
@media(max-width:480px){
.main-nav{overflow-x:auto;flex-wrap:nowrap;gap:var(--space-5);padding:14px var(--space-4);justify-content:flex-start;-webkit-overflow-scrolling:touch;scrollbar-width:none;-ms-overflow-style:none}
.main-nav::-webkit-scrollbar{display:none}
.main-nav a{white-space:nowrap;flex-shrink:0}
.masthead-main{padding:20px var(--space-4) var(--space-4)}
.masthead-title{font-size:24px}
.masthead-top{padding:var(--space-2) var(--space-4);flex-wrap:wrap;justify-content:center;gap:var(--space-1)}
.masthead-top span:nth-child(2){display:none}
/* Round 8 #3: removed flex:1 1 100% override — the 900px rule's flex:1 1 50% cascades correctly, giving a 2x2 grid instead of 4 stacked rows. */
.stat-block{padding:var(--space-3) var(--space-4)}
.content-header{padding:var(--space-3) var(--space-4);flex-direction:column;gap:var(--space-2);align-items:flex-start}
.search-box input{width:100%}
.keyboard-hints{display:none}
.hide-mobile{display:none}
.film-table thead{display:none}
.film-table,.film-table tbody{display:block}
.film-table tr{display:flex;flex-wrap:wrap;align-items:baseline;padding:14px var(--space-4);border-bottom:1px solid var(--rule);background:var(--paper);gap:2px var(--space-3)}
.film-table tr:hover{background:var(--cream)}
.film-table tr.hidden{display:none}
.film-table td{padding:0;border:none;background:none!important}
.film-table td:first-child{order:1}
.table-year{font-size:var(--type-body-sm);display:inline}
.table-country{display:inline;margin-top:0;margin-left:var(--space-1)}
.film-table td:nth-child(2){order:0;width:100%;flex-basis:100%}
.table-title{font-size:var(--type-body);font-weight:600}
.table-original{font-size:var(--type-data)}
.film-table td:nth-child(3){order:2;flex:1;min-width:0}
.table-meta{font-size:var(--type-data-sm);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.film-table td:last-child{order:3}
.watch-btn{padding:6px 10px;font-size:var(--type-data-xs)}
.watch-cell{text-align:center}
/* Round 8 #2: subs badge shrinks instead of disappearing — for an
   international archive, "EN subs" is the top decision factor on mobile.
   Inlined next to the watch button at 9px to fit. */
.subs-badge{display:inline-block;margin-top:0;margin-left:6px;font-size:12px;padding:1px var(--space-1);background:var(--data-bg);border-radius:2px;color:var(--ink-muted)}
/* Round 8 #6: keep the em-dash on mobile so empty watch cells read
   consistently (was display:none — caused alternating button/blank). */
/* rec #4 (2026-05-03): zebra striping on the films table at desktop. Even rows get a very light --data-bg fill so the eye has anchor points when scanning a 200+-row decade or platform. Hover (--cream) still reads as the active state. Mobile keeps single-column flow without striping (the responsive layout collapses td borders). */
.film-table tbody tr:nth-child(even) td{background:var(--data-bg)}
.film-table tbody tr:hover td{background:var(--cream)}
.no-link{display:inline;font-size:var(--type-body-sm);color:var(--ink-muted)}
/* rec #2 (2026-05-03): "+ Suggest" mailto pill replaces the lonely em-dash in empty watch cells. Same column width, real affordance — invites users to contribute corrections rather than reading as a broken/empty state. */
.suggest-link-pill{display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:var(--space-1) 10px;font-family:var(--mono);font-size:var(--type-data-xs);font-weight:600;letter-spacing:.05em;color:var(--ink-muted);background:transparent;border:1px dashed var(--rule-dark);text-decoration:none;transition:color .15s,border-color .15s,background .15s}
.suggest-link-pill:hover,.suggest-link-pill:focus{color:var(--accent);border-color:var(--accent);border-style:solid;background:var(--paper);outline:none}
@media(max-width:600px){.suggest-link-pill{font-size:12px;padding:3px var(--space-2);min-height:28px}}
.detail-page{padding:var(--space-5) var(--space-4)}
.detail-header{gap:20px;padding-bottom:var(--space-5);margin-bottom:var(--space-5)}
.detail-year-block{padding:20px;display:flex;align-items:center;gap:var(--space-4)}
.detail-year{font-size:36px}
.detail-country{margin-top:0}
.detail-title{font-size:24px}
.detail-original{font-size:var(--type-body)}
.detail-credits{font-size:var(--type-body-sm)}
/* Round 9 #2: ellipsis lifted off the button itself onto the inner
   .detail-watch-platform span (defined in base rules). The button now
   just constrains width and aligns; the inner span does the truncation,
   so "OPEN ON ARCHIVE.ORG" becomes "OPEN ON ARCHIVE…" not
   "OPEN ON ARCH…". The verb stays legible. */
.detail-watch-btn{padding:14px var(--space-4);width:100%;justify-content:center;gap:6px}
/* Gated variant compensation — base padding override at mobile loses
   the 1.5px-border inset balance from desktop. Match heights. */
.detail-watch-btn-gated{padding:calc(var(--space-3) + 2px - var(--border-emphasis)) calc(var(--space-4) + var(--space-1) - var(--border-emphasis))}
/* Round 8 #4: tag-page stat cards collapse to horizontal scroll on
   mobile so the films section isn't pushed below 700px of stat cards.
   Round 9 #1: Round 8 hid the scrollbar with no replacement affordance
   — users couldn't tell more cards existed off-screen. Added a right-edge
   mask fade (signals "more →") and scroll-snap so cards land on a clean
   left edge. Both webkit + standard mask-image for Safari. */
.tag-stats-grid{display:flex;overflow-x:auto;gap:var(--space-3);padding:0 var(--space-4) var(--space-2);margin:0 -16px;-webkit-overflow-scrolling:touch;scrollbar-width:none;scroll-snap-type:x mandatory;-webkit-mask-image:linear-gradient(to right,#000 calc(100% - 32px),transparent);mask-image:linear-gradient(to right,#000 calc(100% - 32px),transparent)}
.tag-stats-grid::-webkit-scrollbar{display:none}
.tag-stat-card{flex:0 0 240px;min-width:0;scroll-snap-align:start}
/* Trailing spacer card so the last real card scrolls fully into view past
   the right-edge fade, instead of disappearing under it. */
.tag-stats-grid::after{content:'';flex:0 0 16px}
.detail-actions{align-items:stretch}
.detail-body{gap:var(--space-5)}
.detail-content h2{font-size:18px;margin-top:var(--space-5)}
.detail-content p{font-size:15px}
.detail-data-panel{padding:var(--space-4)}
.about-section{padding:40px var(--space-4)}
.about-text h2{font-size:24px}
.about-inner{gap:var(--space-6)}
.about-data{padding:20px}
.about-stat-value{font-size:20px}
.country-page,.technique-page,.directors-index,.decades-index,.entity-page,.entity-index,.tag-page{padding:var(--space-5) var(--space-4)}
.country-name,.technique-name,.entity-name{font-size:28px}
.entity-index-header h1,.tag-name{font-size:32px}
.stat-card-value{font-size:36px}
.technique-description{font-size:var(--type-body)}
.section-title{font-size:20px}
.meta-card-value{font-size:24px}
/* Round 8 #7: 11px is the design system minimum text size; 10px violated our own floor. */
.breadcrumb{padding:var(--space-2) var(--space-3);font-size:var(--type-data-sm)}
.film-of-day{margin:var(--space-3) var(--space-4);padding:var(--space-4)}
.film-of-day-title{font-size:18px}
.related-films{padding:var(--space-5) var(--space-4)}
.related-grid{grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:var(--space-3)}
.error-code{font-size:72px}
.error-title{font-size:24px}
.error-message{font-size:var(--type-body)}
.footer{padding:20px var(--space-4)}
.footer-inner{flex-direction:column;gap:var(--space-3);text-align:center}
.alphabet-link{min-height:44px;min-width:44px;display:inline-flex;align-items:center;justify-content:center}
.tag-cloud-item{min-height:44px}
.load-more-btn{min-height:44px}
.decade-card{grid-template-columns:60px 1fr}
.decade-card-year{font-size:var(--type-body)}
.decade-card-info{padding:var(--space-4)}
.watch-links-section{padding:var(--space-4)}
.watch-link-card{padding:var(--space-2) var(--space-3)}
/* Round 11 #3: was .link-chips{display:none} at 480px — second hide rule
   (the 600px one was already fixed). Same shape: shrink, don't hide. */
.chip{font-size:12px;padding:1px var(--space-1)}
.link-chips{gap:3px;width:100%}
.no-results{padding:var(--space-5) var(--space-4)}
.no-results-title{font-size:20px}
}
/* ---- Poster cards (pre-rendered 2:3 WebP; see scripts/lib/poster-card.js) ---- */
.poster-frame{display:block;aspect-ratio:2/3;border-radius:6px;overflow:hidden;box-shadow:0 1px 6px rgba(0,0,0,.18)}
.poster-frame img{display:block;width:100%;height:100%;object-fit:cover}
.detail-hero-flex{display:flex;gap:40px;align-items:flex-start}
.detail-hero-flex .detail-header{flex:1;min-width:0}
.detail-poster{flex:0 0 200px;max-width:200px;margin:0 0 40px}
.detail-poster figcaption{margin-top:6px;font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted)}
.poster-showcase{margin:0 0 var(--space-6)}
.poster-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:18px 16px;margin-top:var(--space-5);padding:0 var(--space-6)}
.poster-card{display:block;color:inherit;text-decoration:none}
.poster-card .poster-frame{transition:transform .12s ease,box-shadow .12s ease}
.poster-card:hover .poster-frame,.poster-card:focus-visible .poster-frame{transform:translateY(-3px);box-shadow:0 8px 20px rgba(0,0,0,.25)}
.poster-title{display:block;margin-top:6px;font-size:var(--type-meta);font-weight:600;line-height:1.3}
.poster-year{display:block;font-family:var(--mono);font-size:var(--type-data-xs);color:var(--ink-muted)}
@media(max-width:768px){.detail-hero-flex{flex-direction:column;gap:20px}.detail-poster{flex-basis:auto;max-width:160px;margin:0}.poster-grid{grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:14px 12px;padding:0 var(--space-4)}}
/* ---- Posters across the site: rows, grid view, picks, related, strips ---- */
.title-cell{display:flex;gap:12px;align-items:flex-start}
.title-cell>div{flex:1;min-width:0}
.main-layout>.content{min-width:0}
@media(max-width:768px){.film-table .table-meta{overflow-wrap:anywhere}}
.title-cell .table-original{overflow-wrap:anywhere}
.row-thumb{flex:0 0 40px;width:40px;display:block}
.row-thumb .poster-frame,.poster-strip .poster-frame{border-radius:3px;box-shadow:0 1px 3px rgba(0,0,0,.18)}
.poster-empty{background:var(--data-bg);border:1px solid var(--rule);box-shadow:none;display:flex;align-items:center;justify-content:center;text-align:center;color:var(--ink-muted);box-sizing:border-box}
.poster-empty--initial span{font-family:var(--font-display);font-size:17px}
.poster-empty--title span{font-family:var(--font-display);font-size:15px;line-height:1.25;padding:12px;display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden;color:var(--ink)}
body.is-filtering .poster-showcase{display:none}
.home-rows{padding:var(--space-5) 0 var(--space-3)}
.home-row{margin:0 0 var(--space-6)}
.home-row-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-2) var(--space-4);padding:0 var(--space-6)}
.home-row-title{font-family:var(--font-display);font-size:22px;font-weight:400;margin:0}
.home-row-dek{font-family:var(--font-prose);font-style:italic;font-size:var(--type-meta);color:var(--ink-muted);margin:0}
.home-row-more{margin-left:auto;font-family:var(--mono);font-size:var(--type-data-sm);color:var(--accent);text-decoration:none}
@media(max-width:768px){.home-row-grid .poster-card:nth-child(n+7){display:none}}
.home-row-grid{grid-template-columns:repeat(6,minmax(0,1fr));margin-top:var(--space-3)}
.home-rows-region-title{font-family:var(--font-display);font-size:26px;font-weight:400;padding:var(--space-3) var(--space-6) var(--space-2);margin:0;border-top:1px solid var(--rule)}
@media(max-width:768px){.home-row-head,.home-rows-region-title{padding-left:var(--space-4);padding-right:var(--space-4)}.home-row-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
.catalog-grid,.load-more-container{margin-bottom:72px}
.catalog-bar{display:flex;justify-content:space-between;align-items:center;gap:var(--space-4);padding:var(--space-6) var(--space-6) 0;flex-wrap:wrap;border-top:1px solid var(--rule)}
.catalog-bar-title{font-family:var(--font-display);font-size:24px;font-weight:400;margin:0}
.catalog-bar-controls{display:flex;gap:var(--space-3);align-items:center}
.view-toggle{display:inline-flex;border:1px solid var(--ink)}
.view-toggle-btn{font-family:var(--mono);font-size:var(--type-data-sm);padding:7px 14px;background:var(--paper);color:var(--ink);border:0;cursor:pointer;min-height:36px}
.view-toggle-btn[aria-pressed=true]{background:var(--ink);color:var(--cream)}
.grid-sort select{font-family:var(--mono);font-size:var(--type-data-sm);padding:7px 10px;min-height:36px;border:1px solid var(--rule);background:var(--paper);color:var(--ink)}
html:not([data-view=list]) .catalog-table{display:none}
html[data-view=list] #film-grid,html[data-view=list] .grid-sort{display:none}
.catalog-grid{grid-template-columns:repeat(auto-fill,minmax(150px,1fr));padding-bottom:var(--space-6)}
.poster-card{position:relative}
.poster-badge{position:absolute;top:6px;right:6px;background:rgba(20,20,20,.78);color:#fff;font-size:12px;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;padding-left:2px;box-sizing:border-box}
@media(min-width:1100px){.featured-picks-grid{grid-template-columns:repeat(3,1fr)}}
.pick-card--poster{flex-direction:row;align-items:flex-start;gap:var(--space-4)}
.pick-poster{flex:0 0 84px;display:block}
.featured-picks .pick-card--poster>.pick-poster{flex-basis:96px}
.pick-body{display:flex;flex-direction:column;gap:var(--space-2);min-width:0;flex:1}
.pick-card--poster .pick-meta{flex-wrap:wrap}
.decade-context-grid>*{min-width:0}
.film-of-day-poster{flex:0 0 72px;display:block}
.related-card{padding:0;border:0;background:none}
.related-card:hover{border-color:transparent;box-shadow:none}
.related-card .poster-frame{margin-bottom:8px;transition:transform .12s ease,box-shadow .12s ease}
.related-card:hover .poster-frame,.related-card:focus-visible .poster-frame{transform:translateY(-3px);box-shadow:0 8px 20px rgba(0,0,0,.25)}
.related-card .related-watch{top:6px;right:6px;background:rgba(20,20,20,.78);color:#fff;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:12px}
.related-grid{grid-template-columns:repeat(auto-fill,minmax(130px,1fr))}
.poster-strip{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:10px;margin-top:var(--space-5);max-width:820px;min-width:0}
.poster-strip-item{display:block;min-width:0}
.poster-strip-item .poster-frame{transition:transform .12s ease}
.poster-strip-item:hover .poster-frame{transform:translateY(-2px)}
@media(max-width:768px){.catalog-bar{padding:var(--space-5) var(--space-4) 0}.catalog-grid{grid-template-columns:repeat(auto-fill,minmax(105px,1fr))}.row-thumb{flex-basis:34px;width:34px}.pick-poster,.featured-picks .pick-card--poster>.pick-poster{flex-basis:72px}.poster-strip{grid-template-columns:repeat(4,minmax(0,1fr))}.related-grid{grid-template-columns:repeat(auto-fill,minmax(100px,1fr))}}
/* Print: a film, director or studio page prints as a clean research record — no navigation, filters,
   library buttons or related-film grids; watch and source links print their address. */
@media print{
.skip-link,.masthead-top,.main-nav,.stats-bar,.sidebar,.sidebar-overlay,.mobile-filter-toggle,.back-to-top,.search-box,.search-actions,.keyboard-hints,.library-hint,.row-library,.row-lib-btn,.random-btn,.load-more-btn,.view-toggle-btn,.clear-all-btn,.drawer-close-bar,.related-section,.related-films,.footer-links,.footer-rss,.footer-random,.footer-report{display:none!important}
body{background:#fff;color:#000;font-size:11pt}
.main-layout{display:block}
.masthead{border:0}.masthead-main{padding:0 0 12pt}
a{color:#000}
.detail-watch-btn[href^="http"]::after,.detail-section a[href^="http"]::after,.sources-list a[href^="http"]::after,.entity-bio a[href^="http"]::after{content:" <" attr(href) ">";font-size:8pt;word-break:break-all;font-weight:400}
.poster-frame img{max-height:3in;width:auto}
.detail-section,.data-row,.entity-bio-block,tr{break-inside:avoid}
h1,h2,h3{break-after:avoid}
}`;
}

function generateJS() {
  return `document.addEventListener('DOMContentLoaded',function(){
const tbody=document.getElementById('film-tbody');
const searchInput=document.getElementById('search-input');
const resultsCount=document.getElementById('results-count');
// Round 9 #5: activeQueryBox / queryTags removed — see HTML emission and
// updateQueryDisplay() removal. Above-table FILTERED: strip is the single
// source of truth for active-filter chips now.
const filterItems=document.querySelectorAll('.filter-item');
const loadMoreBtn=document.getElementById('load-more-btn');
// Catalog is lazy-loaded — see ensureCatalog() below. Until first
// interaction (or 2s idle fallback), allFilms is empty and the SSR'd
// 50 rows in the table are what the user sees. After load, mutated in
// place so existing references (sortFilms, getFilteredFilms, FotD
// rotation, etc.) automatically pick up the data.
let allFilms=window.ALL_FILMS_DATA||[];
let studioMap=new Map((window.STUDIOS_DATA||[]).map(s=>[s.id,s]));
let directorMap=new Map((window.DIRECTORS_DATA||[]).map(d=>[d.id,d]));
let studiosByName=new Map((window.STUDIOS_DATA||[]).map(s=>[s.name.toLowerCase().trim(),s]));
let directorsByName=new Map((window.DIRECTORS_DATA||[]).map(d=>[d.name.toLowerCase().trim(),d]));
// Director-credit parsing shared with the build (same source).
${splitCredits}
${nameKey}
let directorsByKey=new Map((window.DIRECTORS_DATA||[]).map(d=>[nameKey(d.name),d]));
function resolveDirectorClient(n){return directorsByName.get(String(n).toLowerCase().trim())||directorsByKey.get(nameKey(n))||null;}
const creditKeyCache=new Map();
function creditKeys(f){let k=creditKeyCache.get(f.id);if(!k){k=splitCredits(f.director).map(nameKey);creditKeyCache.set(f.id,k);}return k;}
let activeFilters={};

// ===== Watchlist (localStorage) =====
// Per-browser library with two states: Saved (★) and Watched (✓). Stored
// as a single JSON blob under 'gaa-watchlist'. Hydration is non-blocking;
// rows render server-side as inert (aria-pressed=false), then refreshAll()
// flips state on visible buttons after parse + listener attach.
//
// Storage shape: {saved:[filmId...], watched:[filmId...], v:1}
const Watchlist=(function(){
  const KEY='gaa-watchlist';
  let cache={saved:new Set(),watched:new Set(),v:1};
  function load(){
    try{
      const raw=localStorage.getItem(KEY);
      if(!raw)return;
      const j=JSON.parse(raw);
      cache.saved=new Set(j.saved||[]);
      cache.watched=new Set(j.watched||[]);
    }catch(e){console.warn('watchlist load failed:',e.message);}
  }
  function save(){
    try{
      localStorage.setItem(KEY,JSON.stringify({
        saved:[...cache.saved],watched:[...cache.watched],v:1
      }));
    }catch(e){console.warn('watchlist save failed:',e.message);}
  }
  function isSaved(id){return cache.saved.has(id);}
  function isWatched(id){return cache.watched.has(id);}
  function toggleSaved(id){if(cache.saved.has(id))cache.saved.delete(id);else cache.saved.add(id);save();updateCounts();}
  function toggleWatched(id){if(cache.watched.has(id))cache.watched.delete(id);else cache.watched.add(id);save();updateCounts();}
  function counts(){return{saved:cache.saved.size,watched:cache.watched.size};}
  function updateCounts(){
    const c=counts();
    const s=document.querySelector('[data-filter-type="library"][data-filter-value="saved"] .count');
    const w=document.querySelector('[data-filter-type="library"][data-filter-value="watched"] .count');
    if(s)s.textContent=c.saved;
    if(w)w.textContent=c.watched;
  }
  function refreshButtons(scope){
    (scope||document).querySelectorAll('.row-library').forEach(grp=>{
      const id=grp.dataset.filmId;
      if(!id)return;
      const saveBtn=grp.querySelector('.row-lib-save');
      const watchedBtn=grp.querySelector('.row-lib-watched');
      if(saveBtn){
        const on=isSaved(id);
        saveBtn.setAttribute('aria-pressed',on?'true':'false');
        saveBtn.classList.toggle('is-active',on);
      }
      if(watchedBtn){
        const on=isWatched(id);
        watchedBtn.setAttribute('aria-pressed',on?'true':'false');
        watchedBtn.classList.toggle('is-active',on);
      }
      // Once-only listener attach: stash a sentinel so we don't double-bind
      // on subsequent renderRow passes.
      if(!grp.dataset.libBound){
        grp.dataset.libBound='1';
        grp.addEventListener('click',function(e){
          const btn=e.target.closest('button');
          if(!btn)return;
          e.stopPropagation();
          if(btn.classList.contains('row-lib-save'))toggleSaved(id);
          else if(btn.classList.contains('row-lib-watched'))toggleWatched(id);
          refreshButtons(grp);
          // If a Library filter is active, re-run the table filter so the
          // row appears/disappears immediately on toggle.
          if(activeFilters.library&&typeof updateDisplay==='function')updateDisplay();
        });
      }
    });
  }
  // Older builds stored 8-char ids from catalog rows; once the catalog loads, map each to its full id
  // when the prefix is unique (an ambiguous prefix can't be resolved, so it is dropped).
  function migrate(films){
    if(![...cache.saved,...cache.watched].some(x=>x.length===8)||!films.length)return;
    const byPrefix=new Map();for(const f of films){const k=f.id.slice(0,8);byPrefix.set(k,byPrefix.has(k)?null:f.id);}
    const fix=set=>new Set([...set].map(x=>x.length===8?byPrefix.get(x):x).filter(Boolean));
    cache.saved=fix(cache.saved);cache.watched=fix(cache.watched);save();updateCounts();refreshButtons();
  }
  load();
  return{isSaved,isWatched,toggleSaved,toggleWatched,counts,refreshButtons,updateCounts,migrate};
})();

// ===== Catalog lazy-load =====
// 470KB gzipped pulled off the homepage critical path. Catalog ships only
// when the user actually needs it — search keystroke, filter click, sort
// click, load-more click, or after 2s idle (so first interaction feels
// instant for most). FotD rotation and other catalog-dependent code is
// re-fired in onCatalogReady().
let catalogReady=allFilms.length>0;
let catalogLoading=null;
function ensureCatalog(){
  if(catalogReady)return Promise.resolve();
  if(catalogLoading)return catalogLoading;
  const url=window.__CATALOG_URL||'/films-index.js';
  catalogLoading=new Promise(function(resolve){
    const s=document.createElement('script');
    s.src=url;
    s.async=true;
    s.onload=function(){
      allFilms=window.ALL_FILMS_DATA||[];
      studioMap=new Map((window.STUDIOS_DATA||[]).map(s=>[s.id,s]));
      directorMap=new Map((window.DIRECTORS_DATA||[]).map(d=>[d.id,d]));
      studiosByName=new Map((window.STUDIOS_DATA||[]).map(s=>[s.name.toLowerCase().trim(),s]));
      directorsByName=new Map((window.DIRECTORS_DATA||[]).map(d=>[d.name.toLowerCase().trim(),d]));
      directorsByKey=new Map((window.DIRECTORS_DATA||[]).map(d=>[nameKey(d.name),d]));
      catalogReady=true;
      Watchlist.migrate(allFilms);
      setTimeout(updateFacetCounts,0);
      // Re-fire deferred renderers: FotD rotation needs the catalog to
      // pick today's film; loadedCount caps need real total to update
      // the load-more button.
      if(typeof rotateFilmOfDay==='function')rotateFilmOfDay();
      if(loadMoreBtn)loadMoreBtn.dataset.total=allFilms.length;
      resolve();
    };
    s.onerror=function(){catalogReady=true;resolve();};
    document.head.appendChild(s);
  });
  return catalogLoading;
}
// Idle-load after 2s so first interaction (which usually comes within
// 1-3s on engaged users) doesn't pay the catalog round-trip latency.
// Users who never interact never pay either way — page is already
// usable from the SSR'd rows.
setTimeout(ensureCatalog, 2000);

// Keywords lazy-loaded from /keywords-index.json on first need.
// ~80% of users never trigger this fetch. ~30 KB gzipped off critical
// path. See ensureCatalog() above for the same pattern at larger scale.
let keywordsCache={};
let keywordsLoaded=false;
let keywordsLoading=null;
function loadKeywords(){
  if(keywordsLoaded)return Promise.resolve(keywordsCache);
  if(keywordsLoading)return keywordsLoading;
  keywordsLoading=fetch(${JSON.stringify('/' + ASSET_URLS.keywords)},{cache:'force-cache'})
    .then(r=>r.ok?r.json():{})
    .then(data=>{keywordsCache=data||{};keywordsLoaded=true;return keywordsCache;})
    .catch(()=>{keywordsLoaded=true;return keywordsCache;});
  return keywordsLoading;
}
let loadedCount=parseInt(loadMoreBtn?.dataset.loaded||allFilms.length);
const BATCH_SIZE=50;
let currentSort={column:'recommended',direction:'desc'};

// Hydrate SSR'd library buttons on initial paint. Subsequent re-renders
// pick up state automatically via the calls in updateDisplay.
Watchlist.refreshButtons(document);
Watchlist.updateCounts();

// First-visit library hint banner. Reveals once per browser; dismiss
// button sets a localStorage flag so it never returns. The hint's
// existence in SSR (hidden) means no layout shift on hydration.
(function libraryHint(){
  const HINT_KEY='gaa-library-hint-dismissed';
  const hint=document.getElementById('library-hint');
  const dismiss=document.getElementById('library-hint-dismiss');
  if(!hint)return;
  let dismissed=false;
  try{dismissed=localStorage.getItem(HINT_KEY)==='1';}catch(e){}
  // Show only on first visit AND only when there's table content
  // (otherwise the hint floats over an empty page during catalog load).
  if(!dismissed){hint.hidden=false;}
  if(dismiss){
    dismiss.addEventListener('click',function(){
      hint.hidden=true;
      try{localStorage.setItem(HINT_KEY,'1');}catch(e){}
    });
  }
})();

const countryCodes={USSR:'USSR',Russia:'RUS',Czechoslovakia:'CSSR','Czech Republic':'CZE',Poland:'POL',Hungary:'HUN',Yugoslavia:'YUG',Croatia:'HRV',Serbia:'SRB',Romania:'ROU','East Germany':'DDR',Germany:'DEU',China:'CHN',Japan:'JPN',USA:'USA',France:'FRA',UK:'GBR',Canada:'CAN',Italy:'ITA',Australia:'AUS',India:'IND',Thailand:'THA',Vietnam:'VNM',UAE:'UAE',Cuba:'CUB',Brazil:'BRA',Belgium:'BEL',Philippines:'PHL',Malaysia:'MYS',Indonesia:'IDN','South Africa':'ZAF',Egypt:'EGY',Iran:'IRN',Argentina:'ARG',Mexico:'MEX','South Korea':'KOR',Taiwan:'TWN',Turkey:'TUR',Nigeria:'NGA',Kenya:'KEN',Zambia:'ZMB','Saudi Arabia':'SAU','North Korea':'PRK',Spain:'ESP',Netherlands:'NLD',Sweden:'SWE',Denmark:'DNK',Norway:'NOR',Switzerland:'CHE',Ireland:'IRL','New Zealand':'NZL',Singapore:'SGP',Israel:'ISR',Slovakia:'SVK',Bulgaria:'BGR',Ukraine:'UKR',Estonia:'EST',Latvia:'LVA',Lithuania:'LTU',Georgia:'GEO',Armenia:'ARM',Chile:'CHL',Other:'OTH'};
function getCC(c){return countryCodes[c]||c?.substring(0,3).toUpperCase()||'???';}
function escHtml(s){if(!s)return'';return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function slugify(s){return String(s||'untitled').normalize('NFKD').replace(/[\\u0300-\\u036f]/g,'').replace(/ß/g,'ss').replace(/[æÆ]/g,'ae').replace(/[œŒ]/g,'oe').replace(/[øØ]/g,'o').replace(/[łŁ]/g,'l').replace(/[đĐ]/g,'d').replace(/[þÞ]/g,'th').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'');}
function confLevel(c){const l={'★':1,'★★':2,'★★★':3,'★★★★':4,'★★★★★':5};return l[c]||0;}
const CONF_SCALE_INLINE={0:'Confidence: not rated yet',1:'Confidence: 1 of 5 — One source, basic details only',2:'Confidence: 2 of 5 — Two sources; some details unconfirmed',3:'Confidence: 3 of 5 — Three or more sources; title, year and director verified',4:'Confidence: 4 of 5 — Multiple sources; well documented',5:'Confidence: 5 of 5 — Comprehensive; backed by scholarly or archival sources'};
function confPips(c){const n=confLevel(c);const lbl=CONF_SCALE_INLINE[n];return '<span class="confidence-pips-inner" title="'+lbl+'" aria-label="'+lbl+'"><span class="filled" aria-hidden="true">'+'■'.repeat(n)+'</span><span class="empty" aria-hidden="true">'+'□'.repeat(5-n)+'</span></span>';}
// Watch-link status partitioning, kept in sync with build-site.js
// WATCHABLE_STATUSES / GATED_STATUSES / HIDDEN_STATUSES. A link is
// "visible" if it's Watchable or Gated; gated links open with a lock icon.
// See scripts/lib/platform-trust.js for the canonical Notion vocabulary.
const WATCHABLE=new Set(['Verified']);
const GATED=new Set(['Restricted','Unverified']);
const FREE_ACCESS=new Set(['FREE','ADS']);
const PAID_ACCESS=new Set(['SUB','RENT','BUY','DISC']);
function isWatchable(l){return l&&l.url&&WATCHABLE.has(l.status);}
function isGated(l){return l&&l.url&&GATED.has(l.status);}
function getBestLink(wl){if(!wl||!Array.isArray(wl))return null;return wl.find(isWatchable)||wl.find(isGated)||null;}
function getWatchUrl(wl){const l=getBestLink(wl);return l?l.url:null;}
function hasWatchLinksClient(wl){return Array.isArray(wl)&&wl.some(l=>isWatchable(l)||isGated(l));}
function shortRuntime(r){var s=String(r||'').trim();if(!s)return '';if(/^unknown/i.test(s))return /lost/i.test(s)?'Lost':'';if(/^(tba|tbd)/i.test(s))return 'TBA';var i=s.search(/ ?[(;]/);return i>0?s.slice(0,i).trim():s;}
function paymentTierClient(wl){
  if(!Array.isArray(wl))return '';
  const visible=wl.filter(l=>isWatchable(l)||isGated(l));
  if(visible.length===0)return '';
  let hasFree=false,hasPaid=false,hasRegion=false;
  for(const l of visible){
    if(!l.accessType)continue;
    if(FREE_ACCESS.has(l.accessType))hasFree=true;
    else if(PAID_ACCESS.has(l.accessType))hasPaid=true;
    else if(l.accessType==='REGION')hasRegion=true;
  }
  if(hasFree)return 'free';
  if(hasPaid)return 'paid';
  if(hasRegion)return 'region';
  return '';
}

// Build lookup maps for studios and directors
// (studioMap / directorMap / studiosByName / directorsByName declared
//  earlier with let so they can be re-bound when the lazy catalog loads.)

function getDirectorLinks(f){
  if(f.directorEntities&&f.directorEntities.length>0){
    return f.directorEntities.map(d=>{
      const dir=directorMap.get(d.id);
      return dir?'<a href="directors/'+dir.slug+'.html">'+escHtml(d.name)+'</a>':escHtml(d.name);
    }).join(', ');
  }
  if(f.director){
    return splitCredits(f.director).map(name=>{
      const dir=resolveDirectorClient(name);
      return dir?'<a href="directors/'+dir.slug+'.html">'+escHtml(name)+'</a>':escHtml(name);
    }).join(', ');
  }
  return '';
}

function getStudioLinks(f){
  if(f.studioEntities&&f.studioEntities.length>0){
    return f.studioEntities.map(s=>{
      const stu=studioMap.get(s.id);
      return stu?'<a href="studios/'+stu.slug+'.html">'+escHtml(s.name)+'</a>':escHtml(s.name);
    }).join(', ');
  }
  if(f.studios&&f.studios.length){
    const SD=window.STUDIOS_DATA||[];
    return f.studios.map(c=>{const st=typeof c==='number'?SD[c]:Array.isArray(c)?SD[c[1]]:null;const name=Array.isArray(c)?c[0]:st?st.name:c;
      return st?'<a href="studios/'+st.slug+'.html">'+escHtml(name)+'</a>':escHtml(name);}).join(', ');
  }
  return '';
}

const CURRENT_YEAR=new Date().getFullYear();
// Mirrors recommendScore() in build-site.js.
function recScore(f){const l=getBestLink(f.watchLinks);return (l?(isWatchable(l)?3:1):0)+String(f.confidence||'').length+((f.country!=='USA'&&f.country!=='Japan')?1:0);}
function sortFilms(films,column,direction){
  return [...films].sort((a,b)=>{
    // When sorting by year desc, push future films to end
    if(column==='year'&&direction==='desc'){
      const aFuture=(a.year||0)>CURRENT_YEAR?1:0;
      const bFuture=(b.year||0)>CURRENT_YEAR?1:0;
      if(aFuture!==bFuture)return aFuture-bFuture;
    }
    let valA,valB;
    switch(column){
      case 'year':valA=a.year||0;valB=b.year||0;break;
      case 'title':valA=(a.title||'').toLowerCase();valB=(b.title||'').toLowerCase();break;
      case 'country':valA=(a.country||'zzz').toLowerCase();valB=(b.country||'zzz').toLowerCase();break;
      case 'technique':valA=(a.technique&&a.technique[0]||'zzz').toLowerCase();valB=(b.technique&&b.technique[0]||'zzz').toLowerCase();break;
      case 'recommended':valA=recScore(a);valB=recScore(b);if(valA===valB){valA=a.year||0;valB=b.year||0;}break;
      case 'confidence':valA=confLevel(a.confidence);valB=confLevel(b.confidence);if(valA===valB){valA=a.year||0;valB=b.year||0;}break;
      case 'verified':valA=a.lv||'';valB=b.lv||'';break;
      default:return 0;
    }
    if(valA<valB)return direction==='asc'?-1:1;
    if(valA>valB)return direction==='asc'?1:-1;
    return 0;
  });
}

// Poster thumbnail / catalog card. Mirrors posterThumb() and
// renderCatalogCard() in build-site.js; px/pc come from the slim catalog.
function thumbHtml(f,sizes,label){
  if(!f.px){
    const t=f.title||'Untitled';
    const txt=label==='title'?t:((t.replace(/^(the|a|an)\\s+/i,'').trim()[0])||'?');
    return '<span class="poster-frame poster-empty poster-empty--'+label+'" aria-hidden="true"><span>'+escHtml(txt)+'</span></span>';
  }
  return '<span class="poster-frame" style="background-color:'+(f.pc||'#2b2a28')+'"><img src="posters/thumbs/'+f.px+'.webp" srcset="posters/thumbs/'+f.px+'.webp 240w, posters/'+f.px+'.webp 480w" sizes="'+sizes+'" alt="" width="240" height="360" loading="lazy" decoding="async"></span>';
}
function filmHref(f){return 'films/'+slugify(f.title)+'-'+f.id.slice(0,8)+'.html';}
function renderCard(f){
  const link=getBestLink(f.watchLinks);
  const badge=(link&&isWatchable(link))?'<span class="poster-badge" aria-label="Watchable">▶</span>':'';
  return '<a class="poster-card catalog-card" href="'+filmHref(f)+'">'+thumbHtml(f,'(max-width:768px) 30vw, 170px','title')+badge+
    '<span class="poster-title">'+(escHtml(f.title)||'Untitled')+'</span><span class="poster-year">'+(f.year||'—')+' · '+getCC(f.country)+'</span></a>';
}
function renderRow(f){
  const dec=f.year?Math.floor(f.year/10)*10:'';
  const dirLinks=getDirectorLinks(f);
  const stuLinks=getStudioLinks(f);
  return '<tr data-film-id="'+escHtml(f.id)+'" data-country="'+escHtml(f.country||'')+'" data-decade="'+dec+'" data-technique="'+escHtml((f.technique||[]).join(','))+'" data-watchable="'+(hasWatchLinksClient(f.watchLinks)?'true':'false')+'" data-verified="'+((f.watchLinks||[]).some(isWatchable)?'true':'false')+'" data-payment-tier="'+paymentTierClient(f.watchLinks)+'" data-subs="'+(f.hasSubtitles?'true':'false')+'" data-director="'+escHtml(f.director||'')+'">'+
    '<td><div class="table-year">'+(f.year||'—')+'</div><div class="table-country">'+getCC(f.country)+'</div></td>'+
    '<td><div class="title-cell"><a href="'+filmHref(f)+'" class="row-thumb" tabindex="-1" aria-hidden="true">'+thumbHtml(f,'48px','initial')+'</a><div><a href="'+filmHref(f)+'" class="table-title">'+(escHtml(f.title)||'Untitled')+'</a>'+(f.original?'<div class="table-original">'+escHtml(f.original)+'</div>':'')+'</div></div></td>'+
    '<td class="table-meta">'+(dirLinks?'<strong>'+dirLinks+'</strong><br>':'')+stuLinks+'</td>'+
    '<td class="table-technique hide-mobile">'+((f.technique&&f.technique[0])?f.technique[0]:'—')+'</td>'+
    '<td class="table-runtime hide-mobile">'+(escHtml(shortRuntime(f.runtime))||'—')+'</td>'+
    '<td class="hide-mobile" data-confidence="'+(confLevel(f.confidence))+'"><span class="confidence-pips">'+confPips(f.confidence)+'</span></td>'+
    '<td class="watch-cell">'+(function(){
      const link=getBestLink(f.watchLinks);
      const lib=renderLibBtnsClient(f);
      if(!link){
        // Rec #2 (2026-05-03): "Suggest a link" mailto pill replaces the
        // lonely em-dash. Same column width, real affordance.
        const subj=encodeURIComponent('Animation Archive — Suggest a watch link for "'+(f.title||'film')+'"');
        const body=encodeURIComponent('Film: '+(f.title||'')+(f.year?' ('+f.year+')':'')+'\\nSuggested URL: \\n\\nNotes:\\n');
        return '<a href="mailto:${CORRECTIONS_EMAIL}?subject='+subj+'&body='+body+'" class="suggest-link-pill" aria-label="No watch link yet for '+escHtml(f.title||'this film')+' — suggest one by email">+ Suggest</a>'+lib;
      }
      const gated=isGated(link);
      const cls=gated?'watch-btn watch-btn-gated':'watch-btn';
      // Gated rows surface the platform name as the verb so the user
      // knows what login/sub they would need ("Plex" / "Disney+" /
      // "Netflix") instead of the opaque "OPEN". Inline SVG lock to
      // dodge cross-OS emoji rendering. Rec #3 (2026-05-03): drop forced
      // uppercase on platform name; preserve source casing.
      const lockSvg=gated?'<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" class="lock-icon"><rect x="2.5" y="6" width="7" height="5" rx="0.5"/><path d="M4 6V4a2 2 0 014 0v2"/></svg>':'';
      const label=gated
        ?lockSvg+'<span class="watch-btn-platform">'+escHtml(link.platform||'Open')+'</span>'
        :'▶ Watch';
      const aria=gated
        ?'Open '+escHtml(f.title||'this film')+' on '+escHtml(link.platform||'platform')+' — sign-in or subscription may be required (opens in new tab)'
        :'Watch '+escHtml(f.title||'this film')+' (opens in new tab)';
      const subs=(!gated&&f.hasSubtitles)?'<span class="subs-badge">EN subs</span>':'';
      return '<a href="'+escHtml(link.url)+'" class="'+cls+'" target="_blank" rel="noopener" aria-label="'+aria+'">'+label+'</a>'+lib+subs;
    })()+'</td></tr>';
}

// Library buttons (★ Save, ✓ Watched) for client-rendered rows.
// Server rendering uses renderLibraryButtons in build-site.js — this is
// the symmetric client-side version. State is hydrated from localStorage
// by Watchlist.refreshAll() after each render pass.
function renderLibBtnsClient(f){
  const t=escHtml(f.title||'this film');
  return '<div class="row-library" data-film-id="'+escHtml(f.id)+'">'+
    '<button type="button" class="row-lib-btn row-lib-save" aria-label="Save '+t+' to library" aria-pressed="false" title="Save"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 1.5h8v11l-4-2.5-4 2.5z"/></svg></button>'+
    '<button type="button" class="row-lib-btn row-lib-watched" aria-label="Mark '+t+' as watched" aria-pressed="false" title="Mark watched"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M2.5 7.5l3 3 6-7"/></svg></button>'+
  '</div>';
}

// Search: every word must match somewhere (title, original title,
// director, studio, country, technique, genres, keywords); case- and accent-insensitive.
function foldText(s){return String(s||'').normalize('NFKD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase()
  .replace(/sh?t(?:ey|ei|ej)n/g,'stein');}
function haystack(f){
  const fk=keywordsCache[f.id]||[];
  if(f._h&&f._hk===fk.length)return f._h;
  f._h=foldText([f.title,f.original,f.director,(f.studios||[]).map(c=>Array.isArray(c)?c[0]:typeof c==='number'?((window.STUDIOS_DATA||[])[c]||{}).name:c).join(', '),f.country,(f.technique||[]).join(' '),(f.genres||[]).join(' '),fk.join(' ')].join(' | '));f._hk=fk.length;
  return f._h;
}
// One predicate for the result list and the facet counts. skip names a filter type to ignore, so a
// facet's counts say how many films clicking each of its options would show.
// Filters: activeFilters[type] is a list of values. A film passes a group when it
// matches ANY of that group's values, and must pass EVERY active group.
function filmPasses(f,words,skip){
  const af=skip?Object.assign({},activeFilters,{[skip]:undefined}):activeFilters;
  const on=t=>af[t]&&af[t].length?af[t]:null;
  const any=(t,test)=>{const v=on(t);return !v||v.some(test);};
    if(words.length){const h=haystack(f);if(!words.every(w=>h.includes(w)))return false;}
    // K1: unreleased + mainstream US/JP TV hidden unless searched for or "Show everything" is on
    // A director link is an explicit request, like a search: show their hidden titles too.
    else if(!on('everything')&&!on('director')&&(f.u||f.m))return false;
    if(!any('format',v=>f.format===v))return false;
    if(!any('country',v=>f.country===v))return false;
    if(on('decade')){const dec=String(f.year?Math.floor(f.year/10)*10:0);if(!any('decade',v=>v===dec))return false;}
    if(!any('technique',v=>(f.technique||[]).includes(v)))return false;
    if(on('watchable')&&!hasWatchLinksClient(f.watchLinks))return false;
    if(on('verified')&&!(f.watchLinks||[]).some(isWatchable))return false;
    if(on('payment-tier')){const tier=paymentTierClient(f.watchLinks);if(!any('payment-tier',v=>v===tier))return false;}
    if(!any('library',v=>v==='saved'?Watchlist.isSaved(f.id):v==='watched'?Watchlist.isWatched(f.id):false))return false;
    if(on('subtitles')&&!f.hasSubtitles)return false;
    if(on('director')){const ks=creditKeys(f);if(!any('director',v=>ks.includes(nameKey(v))))return false;}
    if(!any('genre',v=>(f.genres||[]).includes(v)))return false;
    if(on('keyword')){const kw=keywordsCache[f.id]||[];if(!any('keyword',v=>kw.includes(v)))return false;}
    if(on('platform')){const wl=(f.watchLinks||[]).filter(l=>l&&(isWatchable(l)||isGated(l)));if(!any('platform',v=>wl.some(l=>l.platform===v)))return false;}
    return true;
}
// Filter-state helpers (one list of values per group).
function filterHas(t,v){return !!(activeFilters[t]&&activeFilters[t].includes(String(v)));}
function toggleFilterValue(t,v){v=String(v);const a=activeFilters[t]||[];const i=a.indexOf(v);
  if(i>=0)a.splice(i,1);else a.push(v);
  if(a.length)activeFilters[t]=a;else delete activeFilters[t];return i<0;}
function filterCount(){return Object.values(activeFilters).reduce((n,a)=>n+a.length,0);}
function filterItemValue(el){const t=el.dataset.filterType,v=el.dataset.filterValue;return t==='decade'?String(parseInt(v)):v;}
function syncFilterItems(){document.querySelectorAll('.filter-item[data-filter-type]').forEach(function(fi){
  const on=filterHas(fi.dataset.filterType,filterItemValue(fi));fi.classList.toggle('active',on);fi.setAttribute('aria-selected',on?'true':'false');});}
function filterLabel(t,v){
  const FLAG={verified:'Verified watchable',watchable:'Has watch link',everything:'Showing everything',subtitles:'EN subtitles'};
  const TIER={free:'Free to watch',paid:'Paid only',region:'Region-locked'};
  const LIB={saved:'Saved',watched:'Watched'};
  if(FLAG[t]&&v==='true')return FLAG[t];
  if(t==='payment-tier')return TIER[v]||v;
  if(t==='library')return LIB[v]||v;
  if(t==='decade')return v+'s';
  return v;
}
function getFilteredFilms(){
  const words=foldText(searchInput.value).split(/[^\\p{L}\\p{N}']+/u).filter(Boolean);
  const term=words.length>0;
  const filtered=allFilms.filter(f=>filmPasses(f,words));
  return sortFilms(filtered,currentSort.column,currentSort.direction);
}
// Faceted counts: each sidebar option shows how many films it would show given the search and the other
// active filters (the server-rendered numbers count the whole catalogue, hidden titles included).
const FACET_VALUES={
  format:f=>[f.format],country:f=>[f.country],technique:f=>f.technique||[],genre:f=>f.genres||[],
  decade:f=>[f.year?Math.floor(f.year/10)*10:0],
  keyword:f=>keywordsCache[f.id]||[],
  platform:f=>[...new Set((f.watchLinks||[]).filter(l=>l&&(isWatchable(l)||isGated(l))).map(l=>l.platform))],
  'payment-tier':f=>[paymentTierClient(f.watchLinks)],
  watchable:f=>hasWatchLinksClient(f.watchLinks)?['true']:[],
  verified:f=>(f.watchLinks||[]).some(isWatchable)?['true']:[],
  subtitles:f=>f.hasSubtitles?['true']:[]
};
function updateFacetCounts(){
  if(!catalogReady||!allFilms.length)return;
  const words=foldText(searchInput.value).split(/[^\\p{L}\\p{N}']+/u).filter(Boolean);
  const items=document.querySelectorAll('.filter-item[data-filter-type]');
  const types=new Set([...items].map(e=>e.dataset.filterType));
  const counts={};
  for(const t of types){
    if(t==='keyword'&&!keywordsLoaded)continue;
    const c=counts[t]={};
    if(t==='everything'){
      c.true=0;
      if(!words.length){const on=Object.assign({},activeFilters,{everything:['true']});const save=activeFilters;activeFilters=on;
        try{for(const f of allFilms)if((f.u||f.m)&&filmPasses(f,words))c.true++;}finally{activeFilters=save;}}
      continue;
    }
    const val=FACET_VALUES[t];if(!val){delete counts[t];continue;}
    for(const f of allFilms){if(!filmPasses(f,words,t))continue;for(const v of val(f))c[v]=(c[v]||0)+1;}
  }
  items.forEach(e=>{
    const c=counts[e.dataset.filterType];if(!c)return;
    const v=filterItemValue(e);
    const n=c[v]||0;const el=e.querySelector('.count');if(!el)return;
    el.textContent=(e.dataset.filterType==='everything'?'+':'')+n.toLocaleString();
    e.classList.toggle('is-zero',n===0&&!e.classList.contains('active'));
  });
}

// Grid / list view. The choice lives on <html data-view> (set before
// first paint by the inline head script) and in localStorage.
const filmGrid=document.getElementById('film-grid');
function currentView(){return (filmGrid&&document.documentElement.dataset.view!=='list')?'grid':'list';}
function paint(list){
  if(currentView()==='grid'){filmGrid.innerHTML=list.map(renderCard).join('');}
  else{tbody.innerHTML=list.map(renderRow).join('');Watchlist.refreshButtons(tbody);}
}
// Mirror search / filters / sort into the URL so a view can be shared.
function writeUrlState(){
  try{
    const p=new URLSearchParams();
    if(searchInput.value)p.set('q',searchInput.value);
    const f=Object.keys(activeFilters).flatMap(function(k){return activeFilters[k].map(function(v){return k+':'+v;});}).join('|');
    if(f)p.set('f',f);
    if(currentSort.column!=='recommended')p.set('sort',currentSort.column+':'+currentSort.direction);
    const qs=p.toString();
    history.replaceState(null,'',location.pathname+(qs?'?'+qs:'')+(location.hash==='#about'?'':location.hash));
  }catch(e){}
}
function updateDisplay(resetPagination){
  const sorted=getFilteredFilms();
  const isFiltered=searchInput.value||Object.keys(activeFilters).length>0;
  const noResultsEl=document.getElementById('no-results');
  const noResultsDetail=document.getElementById('no-results-detail');
  const clearAllBtn=document.getElementById('clear-all-btn');
  if(resetPagination)loadedCount=BATCH_SIZE;
  if(isFiltered){
    if(sorted.length===0){
      paint([]);
      if(noResultsEl){
        noResultsEl.style.display='block';
        // Build detailed message about active filters
        const parts=[];
        if(searchInput.value)parts.push('search "'+searchInput.value+'"');
        Object.entries(activeFilters).forEach(([type,vals])=>parts.push(vals.map(v=>filterLabel(type,v)).join(' or ')));
        if(noResultsDetail){
          noResultsDetail.textContent=parts.length>0?'No films match '+parts.join(' + ')+'. Try removing some filters or broadening your search.':'Try adjusting your search or filters.';
        }
        if(clearAllBtn)clearAllBtn.style.display='inline-block';
      }
    }else{
      // Filtered views page too (site audit #15): rendering every match at
      // once put ~50k nodes in the DOM for large filters.
      paint(sorted.slice(0,loadedCount));
      if(noResultsEl)noResultsEl.style.display='none';
    }
    if(loadMoreBtn){
      loadMoreBtn.style.display=(sorted.length===0||loadedCount>=sorted.length)?'none':'inline-block';
      loadMoreBtn.querySelector('.load-more-count').textContent='('+Math.max(0,sorted.length-loadedCount)+' remaining)';
    }
  }else{
    if(noResultsEl)noResultsEl.style.display='none';
    paint(sorted.slice(0,loadedCount));
    if(loadMoreBtn){
      loadMoreBtn.style.display=loadedCount>=sorted.length?'none':'inline-block';
      const rem=sorted.length-loadedCount;
      loadMoreBtn.querySelector('.load-more-count').textContent='('+rem+' remaining)';
    }
  }
  resultsCount.textContent=sorted.length.toLocaleString()+(sorted.length===1?' film':' films');
  updateFacetCounts();
  // Round 9 #5: hide FotD when any filter/search is active. Showing a
  // randomly-rotated daily pick alongside a "you searched for X" view
  // breaks the page's implicit promise that visible content reflects
  // active filters. Hidden via CSS class so reduced-motion / print
  // styles can override if needed.
  const fotdMount=document.getElementById('film-of-day-mount');
  if(fotdMount)fotdMount.classList.toggle('is-hidden',!!isFiltered);
  document.body.classList.toggle('is-filtering',!!isFiltered);
  writeUrlState();
  // Same hide-on-filter rule for the curated picks panel: when the user
  // is actively narrowing, the table reflects their query — picks would
  // contradict it.
  const picksPanel=document.querySelector('.featured-picks');
  if(picksPanel)picksPanel.classList.toggle('is-hidden',!!isFiltered);
  if(typeof updateActiveFiltersBar==='function')updateActiveFiltersBar();
}

// Round 9 #5: updateQueryDisplay() removed — the above-table
// updateActiveFiltersBar() (called from updateDisplay) handles all
// active-filter chip rendering in a single discoverable location.
function _removed_updateQueryDisplay(){
  // intentionally empty — preserved as a name landmark for git blame
  // searches; safe to delete on a future cleanup pass.
}

searchInput.addEventListener('input',function(){
  // Search needs the full catalog AND the lazy keywords map. Both kick
  // off in parallel; updateDisplay re-renders as each resolves. Until
  // catalog is ready, the SSR'd 50 rows stay visible — the user sees
  // their query reflected in the input but no row filtering yet.
  ensureCatalog().then(function(){if(searchInput.value)updateDisplay(true);});
  loadKeywords().then(function(){if(searchInput.value)updateDisplay(true);});
  if(catalogReady)updateDisplay(true);
});

filterItems.forEach(item=>{
  item.setAttribute('tabindex','0');
  item.setAttribute('role','option');
  const handler=function(){
    const type=this.dataset.filterType;
    const value=filterItemValue(this);
    // Filtering needs the full catalog. The visual selected state
    // toggles immediately (instant feedback) but the row filtering
    // waits for ensureCatalog to resolve.
    ensureCatalog().then(updateDisplay);
    if(type==='keyword')loadKeywords().then(updateDisplay);
    const on=toggleFilterValue(type,value);this.classList.toggle('active',on);this.setAttribute('aria-selected',on?'true':'false');
    if(catalogReady)updateDisplay(true);
  };
  item.addEventListener('click',handler);
  item.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();handler.call(this);}});
});

if(loadMoreBtn){
  loadMoreBtn.addEventListener('click',function(){
    const sorted=getFilteredFilms();
    const newCount=Math.min(loadedCount+BATCH_SIZE,sorted.length);
    const fragment=document.createDocumentFragment();
    const asGrid=currentView()==='grid';
    for(let i=loadedCount;i<newCount;i++){
      const temp=document.createElement('template');
      temp.innerHTML=asGrid?renderCard(sorted[i]):renderRow(sorted[i]);
      fragment.appendChild(temp.content.firstChild);
    }
    (asGrid?filmGrid:tbody).appendChild(fragment);
    loadedCount=newCount;
    this.dataset.loaded=loadedCount;
    updateDisplay();
  });
}

// Clear all filters button
const clearAllBtn=document.getElementById('clear-all-btn');
if(clearAllBtn){
  clearAllBtn.addEventListener('click',function(){
    searchInput.value='';
    activeFilters={};
    filterItems.forEach(item=>{item.classList.remove('active');item.setAttribute('aria-selected','false');});
    updateDisplay(true);
    clearAllBtn.style.display='none';
  });
}

// Check for ?director=X URL parameter and apply filter
const urlParams=new URLSearchParams(window.location.search);
const directorParam=urlParams.get('director');
if(directorParam){
  activeFilters.director=[directorParam];
  // Wait for the catalogue (and for the rest of this script to initialise) before rendering.
  ensureCatalog().then(function(){updateDisplay(true);});
}

// Random film function - respects active filters
function goToRandomFilm(){
  const filtered=getFilteredFilms();
  if(filtered.length===0)return;
  const randomFilm=filtered[Math.floor(Math.random()*filtered.length)];
  window.location.href='films/'+slugify(randomFilm.title)+'-'+randomFilm.id.slice(0,8)+'.html';
}

// Random film button in content header
const randomBtn=document.getElementById('random-film-btn');
if(randomBtn){randomBtn.addEventListener('click',goToRandomFilm);}

// Sortable column headers
const sortableHeaders=document.querySelectorAll('.sortable');
function updateSortIndicators(){
  sortableHeaders.forEach(th=>{
    const col=th.dataset.sort;
    const indicator=th.querySelector('.sort-indicator');
    if(col===currentSort.column){
      th.classList.add('active');
      indicator.textContent=currentSort.direction==='asc'?'▲':'▼';
      th.setAttribute('aria-sort',currentSort.direction==='asc'?'ascending':'descending');
    }else{
      th.classList.remove('active');
      indicator.textContent='';
      th.setAttribute('aria-sort','none');
    }
  });
}
sortableHeaders.forEach(th=>{
  th.style.cursor='pointer';
  const handler=function(){
    const col=th.dataset.sort;
    if(currentSort.column===col){
      currentSort.direction=currentSort.direction==='asc'?'desc':'asc';
    }else{
      currentSort.column=col;
      currentSort.direction=col==='year'?'desc':'asc';
    }
    updateSortIndicators();
    updateDisplay(true);
  };
  th.addEventListener('click',handler);
  th.addEventListener('keydown',function(e){
    if(e.key==='Enter'||e.key===' '){e.preventDefault();handler();}
  });
});

// View toggle (grid / list) and the grid's sort menu (table headers are
// hidden in grid view, so the menu drives the same currentSort).
document.querySelectorAll('.view-toggle-btn').forEach(btn=>{
  btn.addEventListener('click',function(){
    const v=this.dataset.view;
    document.documentElement.dataset.view=v;
    try{localStorage.setItem('gaa-view',v);}catch(e){}
    document.querySelectorAll('.view-toggle-btn').forEach(b=>b.setAttribute('aria-pressed',b.dataset.view===v?'true':'false'));
    if(catalogReady)updateDisplay(false);
  });
  btn.setAttribute('aria-pressed',btn.dataset.view===(document.documentElement.dataset.view==='list'?'list':'grid')?'true':'false');
});
// "Browse all N verified-watchable films" turns that filter on, then scrolls to the results.
document.querySelectorAll('[data-browse-verified]').forEach(function(a){
  a.addEventListener('click',function(e){
    e.preventDefault();
    // "all N" means all: include the entries hidden by default (K1) so the count matches.
    ['verified','everything'].forEach(function(t){const item=document.querySelector('.filter-item[data-filter-type="'+t+'"]');if(item&&!item.classList.contains('active'))item.click();});
    ensureCatalog().then(function(){updateDisplay(true);const bar=document.querySelector('.catalog-bar')||document.getElementById('main-content');if(bar)bar.scrollIntoView({behavior:'smooth',block:'start'});});
  });
});
const gridSort=document.getElementById('grid-sort');
if(gridSort){
  gridSort.addEventListener('change',function(){
    const parts=this.value.split(':');
    currentSort={column:parts[0],direction:parts[1]};
    ensureCatalog().then(function(){updateSortIndicators();updateDisplay(true);});
  });
}

// Footer random link
const footerRandomLink=document.getElementById('footer-random-link');
if(footerRandomLink){footerRandomLink.addEventListener('click',function(e){e.preventDefault();goToRandomFilm();});}

// Sticky header shadow
const thead=document.querySelector('.film-table thead');
if(thead){
  const observer=new IntersectionObserver(([e])=>thead.classList.toggle('is-sticky',e.intersectionRatio<1),{threshold:[1],rootMargin:'-1px 0px 0px 0px'});
  observer.observe(thead);
}

// Back to top button
const backBtn=document.querySelector('.back-to-top');
if(backBtn){
  window.addEventListener('scroll',()=>{backBtn.classList.toggle('visible',window.scrollY>300);});
  backBtn.addEventListener('click',()=>{window.scrollTo({top:0,behavior:'smooth'});});
}

// Keyboard shortcuts
document.addEventListener('keydown',(e)=>{
  if(e.target.matches('input,textarea,select'))return;
  switch(e.key){
    case '/':
      e.preventDefault();
      searchInput?.focus();
      break;
    case 'r':
      goToRandomFilm();
      break;
    case 'Escape':
      if(drawerOpen()){closeDrawer();break;}
      if(searchInput){searchInput.value='';searchInput.dispatchEvent(new Event('input'));}
      document.querySelectorAll('.filter-item.active').forEach(f=>f.click());
      break;
  }
});

// Collapsible sidebar sections
document.querySelectorAll('.collapsible-header').forEach(header=>{
  const toggle=function(){
    const content=header.nextElementSibling;
    const icon=header.querySelector('.collapse-icon');
    const isCollapsed=content.classList.toggle('collapsed');
    header.dataset.collapsed=isCollapsed;
    header.setAttribute('aria-expanded',String(!isCollapsed));
    if(icon)icon.textContent=isCollapsed?'▶':'▼';
  };
  header.addEventListener('click',toggle);
  header.addEventListener('keydown',function(e){
    if(e.key==='Enter'||e.key===' '){e.preventDefault();toggle();}
  });
});

// Mobile filter drawer
const sidebar=document.querySelector('.sidebar');
const sidebarOverlay=document.getElementById('sidebar-overlay');
const filterToggle=document.getElementById('mobile-filter-toggle');
const drawerClose=document.getElementById('drawer-close');
// Mobile drawer behaves as a modal dialog: focus moves in, Tab stays inside, Escape closes, focus returns.
function drawerOpen(){return !!(sidebar&&sidebar.classList.contains('open'));}
function openDrawer(){if(!sidebar)return;sidebar.classList.add('open');if(sidebarOverlay)sidebarOverlay.classList.add('visible');document.body.style.overflow='hidden';
  sidebar.setAttribute('role','dialog');sidebar.setAttribute('aria-modal','true');if(filterToggle)filterToggle.setAttribute('aria-expanded','true');
  setTimeout(function(){(drawerClose||sidebar).focus();},0);}
function closeDrawer(){if(!sidebar)return;const had=sidebar.contains(document.activeElement);sidebar.classList.remove('open');if(sidebarOverlay)sidebarOverlay.classList.remove('visible');document.body.style.overflow='';
  sidebar.setAttribute('role','complementary');sidebar.removeAttribute('aria-modal');if(filterToggle){filterToggle.setAttribute('aria-expanded','false');if(had)filterToggle.focus();}}
if(sidebar)sidebar.addEventListener('keydown',function(e){
  if(!drawerOpen())return;
  if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeDrawer();return;}
  if(e.key!=='Tab')return;
  const els=[...sidebar.querySelectorAll('button,a[href],input,select,[tabindex="0"]')].filter(function(el){return el.offsetParent!==null;});
  if(!els.length)return;const first=els[0],last=els[els.length-1];
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
});
if(filterToggle)filterToggle.addEventListener('click',openDrawer);
if(drawerClose)drawerClose.addEventListener('click',closeDrawer);
if(sidebarOverlay)sidebarOverlay.addEventListener('click',closeDrawer);

// Active filters bar (visible on mobile)
const activeFiltersBar=document.getElementById('active-filters-bar');
function updateActiveFiltersBar(){
  if(!activeFiltersBar)return;
  const keys=Object.keys(activeFilters);
  if(keys.length===0){activeFiltersBar.classList.remove('has-filters');return;}
  activeFiltersBar.classList.add('has-filters');
  let html='<span class="active-filters-label">Filtered:</span>';
  keys.forEach(type=>{activeFilters[type].forEach(v=>{
    const label=filterLabel(type,v);
    html+='<span class="active-filter-tag">'+escHtml(String(label))+' <span class="remove" data-type="'+escHtml(type)+'" data-value="'+escHtml(String(v))+'" tabindex="0" role="button" aria-label="Remove filter: '+escHtml(String(label))+'">×</span></span>';
  });});
  html+='<button class="clear-filters-btn" id="clear-filters-btn2">Clear all</button>';
  activeFiltersBar.innerHTML=html;
  activeFiltersBar.querySelectorAll('.remove').forEach(btn=>{
    const remove=function(){if(filterHas(btn.dataset.type,btn.dataset.value))toggleFilterValue(btn.dataset.type,btn.dataset.value);syncFilterItems();updateDisplay(true);};
    btn.addEventListener('click',remove);
    btn.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();remove();}});
  });
  const clearBtn2=document.getElementById('clear-filters-btn2');
  if(clearBtn2)clearBtn2.addEventListener('click',function(){activeFilters={};document.querySelectorAll('.filter-item.active').forEach(item=>{item.classList.remove('active');item.setAttribute('aria-selected','false')});updateDisplay();});
  // Update filter toggle badge
  if(filterToggle){const n=filterCount();filterToggle.innerHTML='FILTERS'+(n>0?'<span class="filter-badge">'+n+'</span>':'');}
}
updateActiveFiltersBar();

// ===== URL ?q= param → search prefill =====
// Lets the 404 page's search form (and any future external link) deep-
// link into a filtered catalog. e.g. /?q=spirited+away lands here with
// the search box pre-populated and results filtered. Cleans the URL on
// load so a refresh or share doesn't re-trigger.
(function(){
  if (!searchInput) return;
  try {
    var params = new URLSearchParams(window.location.search);
    var q = params.get('q');
    if (q && q.length > 0) {
      searchInput.value = q;
      searchInput.dispatchEvent(new Event('input'));
      // Strip the param from the URL so a refresh doesn't re-fire.
      // Keeps the rest of the URL (e.g. fragments) intact.
      if (window.history && window.history.replaceState) {
        params.delete('q');
        var qs = params.toString();
        var newUrl = window.location.pathname + (qs ? '?' + qs : '') + window.location.hash;
        window.history.replaceState({}, '', newUrl);
      }
    }
  } catch (e) { /* malformed URL — ignore */ }
})();

// ===== Film of the Day — daily client rotation =====
// The SSR card is the build-day pick. If the user's local date differs
// from the build date (which it will for most visitors most of the time
// — builds happen at most once per day, and only on a Notion data diff),
// recompute today's deterministic index from window.ALL_FILMS_DATA and
// swap the card. Same seed algorithm as the server (build-site.js
// dateSeed()) so server and client agree on build day.
//
// Self-healing: works even if the cron has been failing for weeks. As
// long as ALL_FILMS_DATA loads, the user always sees a film selected
// for their local calendar date.
// Hoisted to a named function so ensureCatalog().onload can re-fire it
// once the catalog actually arrives. Initial call below runs immediately;
// no-ops gracefully if catalog hasn't loaded yet.
function rotateFilmOfDay(){
  if(!Array.isArray(allFilms)||allFilms.length===0)return;
  const mount=document.getElementById('film-of-day-mount');
  if(!mount)return;
  const buildDate=mount.dataset.buildDate;
  const t=new Date();
  const todayKey=t.getFullYear()+'-'+
    String(t.getMonth()+1).padStart(2,'0')+'-'+
    String(t.getDate()).padStart(2,'0');
  if(todayKey===buildDate)return; // SSR card is correct, no swap needed
  const seed=t.getFullYear()*10000+(t.getMonth()+1)*100+t.getDate();
  const film=allFilms[seed%allFilms.length];
  if(!film)return;
  const url='films/'+slugify(film.title)+'-'+film.id.slice(0,8)+'.html';
  const techniques=(film.technique||[]).join(', ')||'Unknown';
  const link=getBestLink(film.watchLinks);
  let watchHtml='';
  if(link){
    const gated=isGated(link);
    // Surface the platform name in the gated CTA so the user knows what
    // they'd be signing into. Lock SVG is inline to avoid the cross-OS
    // emoji-rendering inconsistency (gold on Apple, grey on Windows, etc).
    const lockSvg='<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" class="lock-icon"><rect x="2.5" y="6" width="7" height="5" rx="0.5"/><path d="M4 6V4a2 2 0 014 0v2"/></svg>';
    const label=gated
      ?lockSvg+'Open on '+escHtml(link.platform||'platform')
      :'▶ Watch';
    const aria=gated
      ?'Open '+escHtml(film.title||'Film of the Day')+' on '+escHtml(link.platform||'platform')+' — sign-in or subscription may be required (opens in new tab)'
      :'Watch '+escHtml(film.title||'Film of the Day')+' (opens in new tab)';
    const cls=gated?'film-of-day-watch-btn film-of-day-watch-btn-gated':'film-of-day-watch-btn';
    watchHtml='<a href="'+escHtml(link.url)+'" class="'+cls+'" target="_blank" rel="noopener" aria-label="'+aria+'">'+label+'</a>';
  }
  // Note: synopsis is intentionally omitted — the slim client catalog
  // doesn't carry synopsis to keep films-index.js small. The SSR card
  // has it; the client-rotated card trades synopsis for freshness.
  mount.innerHTML='<div class="film-of-day">'+
    '<div class="film-of-day-header">'+
      '<span class="film-of-day-label">Film of the Day</span>'+
      '<span class="film-of-day-date">'+todayKey+'</span>'+
    '</div>'+
    '<div class="film-of-day-content">'+
      '<a href="'+url+'" class="film-of-day-poster" tabindex="-1" aria-hidden="true">'+thumbHtml(film,'72px','initial')+'</a>'+
      '<div class="film-of-day-info">'+
        '<a href="'+url+'" class="film-of-day-title">'+(escHtml(film.title)||'Untitled')+'</a>'+
        '<div class="film-of-day-meta">'+
          '<span class="film-of-day-year">'+(film.year||'?')+'</span>'+
          '<span class="film-of-day-country">'+getCC(film.country)+'</span>'+
          '<span class="film-of-day-technique">'+escHtml(techniques)+'</span>'+
        '</div>'+
      '</div>'+
      '<div class="film-of-day-actions">'+
        watchHtml+
      '</div>'+
    '</div>'+
  '</div>';
}
rotateFilmOfDay();

// Long sidebar filter lists show their top 5 with a "+ N more" toggle
// instead of scrolling inside a fixed-height box (site audit #12).
document.querySelectorAll('.sidebar .filter-list').forEach(function(list){
  const items=list.querySelectorAll('.filter-item');
  if(items.length<=6)return;
  items.forEach(function(it,i){if(i>=5&&!it.classList.contains('active'))it.classList.add('is-overflow');});
  const btn=document.createElement('button');btn.type='button';btn.className='filter-more';
  const hidden=list.querySelectorAll('.filter-item.is-overflow').length;
  btn.textContent='+ '+hidden+' more';btn.setAttribute('aria-expanded','false');
  btn.addEventListener('click',function(){const open=list.classList.toggle('is-expanded');btn.textContent=open?'− show fewer':'+ '+hidden+' more';btn.setAttribute('aria-expanded',open?'true':'false');});
  list.after(btn);
  // Long lists (62 countries, 87 keywords) get a find box: typing shows only the matching options.
  if(items.length>20){
    const what=(list.getAttribute('aria-label')||'').replace(/^Filter by /i,'')||'options';
    const box=document.createElement('input');box.type='search';box.className='filter-find';
    box.placeholder='Find '+what+'…';box.setAttribute('aria-label','Find '+what);box.autocomplete='off';
    const fold=t=>String(t||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
    const names=[...items].map(it=>fold(it.querySelector('.name')?.textContent));
    box.addEventListener('input',function(){
      const q=fold(box.value.trim());
      list.classList.toggle('is-searching',!!q);btn.hidden=!!q;
      items.forEach((it,i)=>it.classList.toggle('is-match',!!q&&names[i].includes(q)));
    });
    box.addEventListener('keydown',function(e){if(e.key==='Escape'&&box.value){e.preventDefault();e.stopPropagation();box.value='';box.dispatchEvent(new Event('input'));}});
    list.before(box);
  }
});

// Top-of-page search (site menu) filters the catalog in place on the homepage.
(function wireNavSearch(){
  const form=document.querySelector('.nav-search');if(!form)return;
  const navQ=form.querySelector('input');
  const q0=new URLSearchParams(location.search).get('q');if(q0&&navQ)navQ.value=q0;
  form.addEventListener('submit',function(e){
    e.preventDefault();
    searchInput.value=navQ.value;
    searchInput.dispatchEvent(new Event('input',{bubbles:true}));
    const target=document.querySelector('.content-header');if(target)target.scrollIntoView({behavior:'smooth',block:'start'});
  });
})();

// Restore search / filters / sort from the URL (shareable views).
(function readUrlState(){
  const p=new URLSearchParams(location.search);
  const q=p.get('q'),f=p.get('f'),so=p.get('sort');
  if(!q&&!f&&!so)return;
  if(q)searchInput.value=q;
  if(f)f.split('|').forEach(function(pair){
    const i=pair.indexOf(':');if(i<1)return;
    const t=pair.slice(0,i);let v=pair.slice(i+1);if(t==='decade')v=String(parseInt(v));
    if(v&&!filterHas(t,v))toggleFilterValue(t,v);
  });
  syncFilterItems();
  if(so){const parts=so.split(':');currentSort={column:parts[0],direction:parts[1]||'desc'};if(gridSort)gridSort.value=currentSort.column+':'+currentSort.direction;}
  ensureCatalog().then(function(){updateDisplay(true);updateActiveFiltersBar();if(q||activeFilters.keyword)loadKeywords().then(function(){updateDisplay(true);});
    const bar=document.querySelector('.catalog-bar');if(bar)bar.scrollIntoView({block:'start'});});
})();
});`;
}

// JSON-LD for country collection pages
function generateCountryJsonLd(country, countryFilms) {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": `${country} Animation — Global Animation Archive`,
    "description": `Explore ${countryFilms.length} animated films from ${country}. Part of the Global Animation Archive's comprehensive database of world animation.`,
    "url": `${SITE_URL}/countries/${slugify(country)}.html`,
    "numberOfItems": countryFilms.length,
    "isPartOf": {
      "@type": "WebSite",
      "name": "Global Animation Archive",
      "url": SITE_URL
    },
    "publisher": {
      "@type": "Organization",
      "name": "Global Animation Archive"
    },
    "dateModified": BUILD_TIMESTAMP
  });
}

function generateCountryPage(country, countryFilms) {
  // Sort by year descending
  countryFilms.sort((a, b) => (b.year || 0) - (a.year || 0));

  // Calculate stats
  const techniques = {};
  const decades = {};
  const formats = {};
  let watchable = 0;        // legacy: any visible link (Verified or Gated)
  let verified = 0;         // strict: at least one Verified link
  let withSubs = 0;
  let yearMin = Infinity, yearMax = -Infinity;

  for (const film of countryFilms) {
    for (const t of film.technique || []) {
      techniques[t] = (techniques[t] || 0) + 1;
    }
    if (film.year) {
      const dec = Math.floor(film.year / 10) * 10;
      decades[dec] = (decades[dec] || 0) + 1;
      if (film.year < yearMin) yearMin = film.year;
      if (film.year > yearMax) yearMax = film.year;
    }
    if (film.format) {
      formats[film.format] = (formats[film.format] || 0) + 1;
    }
    if (hasWatchLinks(film)) watchable++;
    if (isPlayable(film)) verified++;
    if (film.hasSubtitles) withSubs++;
  }
  const yearRange = (yearMin !== Infinity && yearMax !== -Infinity)
    ? (yearMin === yearMax ? `${yearMin}` : `${yearMin}–${yearMax}`)
    : '';

  const techniquesSorted = Object.entries(techniques).sort((a, b) => b[1] - a[1]);
  const decadesSorted = Object.entries(decades).sort((a, b) => parseInt(a[0]) - parseInt(b[0]));
  const formatsSorted = Object.entries(formats).sort((a, b) => b[1] - a[1]);

  const countryCode = getCountryCode(country);
  const description = cutWords(`${countryFilms.length} animated films from ${fromCountry(country)}${yearRange ? `, ${yearRange}` : ''}: ${formatsSorted.slice(0, 3).map(([f, n]) => `${n} ${f === 'Series' ? 'series' : f.toLowerCase() + 's'}`).join(', ')}. ${watchable ? `${watchable} you can watch online, with verified links. ` : ''}Directors, studios, history and where to watch.`, 158);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(country)} Animation: ${countryFilms.length} Animated Films & Where to Watch</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/countries/${slugify(country)}.html">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(country)} Animation — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE_URL}/countries/${slugify(country)}.html">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:locale" content="en_US">
<meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(country)} Animation">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${OG_IMAGE}">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${generateCountryJsonLd(country, countryFilms)}</script>

${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'countries')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Countries', url: 'countries/index.html' },
  { label: country }
], '../')}
<main class="country-page" id="main-content">
  ${(() => {
    // Unified hero — mirrors the platform-page treatment for visual
    // consistency across taxonomy hub pages. Country pages with editorial
    // metadata in country-meta.json get the full hero (tradition tagline +
    // intro + era note); the rest fall back to a minimal hero with just
    // the title and count.
    const meta = countryMeta.countries[country];
    const tradition = meta?.tradition ? `<p class="facet-hero-tagline">${escapeHtml(meta.tradition)}</p>` : '';
    const intro = meta?.intro ? `<p class="facet-hero-lede">${escapeHtml(meta.intro)}</p>` : '';
    const eraNote = meta?.eraNote ? `<p class="facet-hero-era">${escapeHtml(meta.eraNote)}</p>` : '';
    return `<section class="facet-hero country-hero">
  <div class="facet-hero-top">
    <div class="facet-hero-identity">
      <span class="facet-hero-type">Country &middot; <abbr title="${escapeHtml(country)}" class="country-code-inline">${countryCode}</abbr></span>
      <h1 class="facet-hero-name">${escapeHtml(country)}</h1>
      ${tradition}
    </div>
    <div class="facet-hero-stat">
      <span class="${facetStatClass(countryFilms.length)}">${countryFilms.length}</span>
      <span class="facet-hero-stat-label">${countryFilms.length === 1 ? 'film catalogued' : 'films catalogued'}${yearRange ? ` &middot; ${yearRange}` : ''}</span>
    </div>
  </div>
  ${intro}
  ${eraNote}
  ${posterStrip(countryFilms)}
</section>`;
  })()}

  ${/* Watchability gradient — mirrors the homepage's verified/with-leads/
       catalogued framing for consistency. Verified is the headline, Watchable
       (Verified + Gated) is the supporting context, total is the floor. */ ''}
  <div class="facet-stats-row">
    <div class="facet-stat-card facet-stat-card--headline">
      <div class="facet-stat-label">Verified Watchable</div>
      <div class="facet-stat-value">${verified}</div>
      <div class="facet-stat-detail">of ${countryFilms.length} catalogued</div>
    </div>
    <div class="facet-stat-card">
      <div class="facet-stat-label">With Watch Leads</div>
      <div class="facet-stat-value">${watchable}</div>
      <div class="facet-stat-detail">${withSubs} with EN subs</div>
    </div>
    <div class="facet-stat-card facet-stat-card--cloud">
      <div class="facet-stat-label">Techniques</div>
      <div class="facet-stat-cloud">${techniquesSorted.slice(0, 5).map(([t, c]) => `<a href="../techniques/${slugify(t)}.html" class="stat-tag">${escapeHtml(t)} <span class="stat-tag-count">(${c})</span></a>`).join('')}</div>
    </div>
    <div class="facet-stat-card facet-stat-card--cloud">
      <div class="facet-stat-label">Formats</div>
      <div class="facet-stat-cloud">${formatsSorted.map(([f, c]) => `<span class="stat-tag stat-tag-static">${escapeHtml(f)} <span class="stat-tag-count">(${c})</span></span>`).join('')}</div>
    </div>
  </div>

  ${/* Decade histogram — sparkline-style bar chart. Tells the historical
       density story at a glance vs. counting chips. Each decade is a
       proportional-height bar; click drills into /decades/<year>s.html. */ ''}
  ${(() => {
    if (decadesSorted.length < 2) return '';
    const maxCount = Math.max(...decadesSorted.map(([, c]) => c));
    const earliest = parseInt(decadesSorted[0][0]);
    const latest = parseInt(decadesSorted[decadesSorted.length - 1][0]);
    // Fill missing decades in the range so the timeline reads as continuous —
    // a country that produced films in 1930s and 1990s but nothing between
    // should show empty columns, not a compressed two-bar chart.
    const decadeMap = new Map(decadesSorted.map(([d, c]) => [parseInt(d), c]));
    const decadeBars = [];
    for (let d = earliest; d <= latest; d += 10) {
      const count = decadeMap.get(d) || 0;
      const heightPct = count === 0 ? 2 : Math.max(8, (count / maxCount) * 100);
      decadeBars.push({ decade: d, count, heightPct });
    }
    return `<section class="decade-histogram" aria-labelledby="decade-histogram-title">
  <h2 id="decade-histogram-title" class="facet-section-title">By the decade</h2>
  <div class="histogram-grid" role="list">
    ${decadeBars.map(({ decade, count, heightPct }) => `<a href="../decades/${decade}s.html" class="histogram-bar${count === 0 ? ' is-empty' : ''}" role="listitem" aria-label="${decade}s: ${count} ${count === 1 ? 'film' : 'films'}">
      <span class="histogram-fill" style="height:${heightPct.toFixed(1)}%"></span>
      <span class="histogram-count">${count || ''}</span>
      <span class="histogram-label">${String(decade).slice(2)}s</span>
    </a>`).join('')}
  </div>
</section>`;
  })()}

  <section class="entity-films-section">
    <h2 class="section-title">All Films from ${escapeHtml(country)}</h2>
    ${entityTableControls(countryFilms.length)}
    <div class="table-wrapper" aria-live="polite" aria-atomic="false">
      <table class="film-table">
        ${entityTableThead()}
        <tbody>${generateTableRows(countryFilms, '../')}</tbody>
      </table>
    </div>
  </section>
  ${entityTableEnhanceScript(countryFilms.length)}
</main>
${generateFooter('../')}
</body></html>`;
}

function generateCountryIndexPage(countriesWithFilms) {
  const sortedCountries = Object.entries(countriesWithFilms)
    .sort((a, b) => b[1].length - a[1].length);

  const totalCountries = sortedCountries.length;
  const description = `Browse animated films from ${totalCountries} countries. Explore the Global Animation Archive's comprehensive collection organized by country of origin.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Countries — Global Animation Archive</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/countries/">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:title" content="Countries — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE_URL}/countries/">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:locale" content="en_US">
<meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Countries — Global Animation Archive">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${OG_IMAGE}">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": "Countries — Global Animation Archive",
    "description": description,
    "url": `${SITE_URL}/countries/`,
    "numberOfItems": totalCountries,
    "publisher": {
      "@type": "Organization",
      "name": "Global Animation Archive"
    },
    "dateModified": BUILD_TIMESTAMP
  })}</script>

${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'countries')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Countries' }
], '../')}
<main class="countries-index" id="main-content">
  <div class="entity-index-header">
    <h1>Countries</h1>
    <p class="entity-index-subtitle">Explore ${totalCountries} countries with animated films in the archive</p>
  </div>

  ${/* Round 12 #3: Top-10 most-prolific countries. sortedCountries already by film-count desc. */ ''}
  ${entityIndexTopChips(
    sortedCountries.map(([name, films]) => ({ name, _films: films })),
    c => `${slugify(c.name)}.html`,
    c => c._films.length,
    { label: 'Most films' }
  )}

  ${/* Round 12 #1: search filters .country-card by country name. */ ''}
  ${entityIndexControls(totalCountries, 'countries')}

  <div class="countries-grid">
    ${sortedCountries.map(([country, countryFilms]) => {
      const techniques = {};
      for (const film of countryFilms) {
        for (const t of film.technique || []) {
          techniques[t] = (techniques[t] || 0) + 1;
        }
      }
      const topTechnique = Object.entries(techniques).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Various';
      const years = countryFilms.filter(f => f.year).map(f => f.year);
      const yearRange = years.length ? `${Math.min(...years)}–${Math.max(...years)}` : '—';

      return `<a href="${slugify(country)}.html" class="country-card">
      <div class="country-card-code">${getCountryCode(country)}</div>
      <div class="country-card-info">
        <h2 class="country-card-name">${escapeHtml(country)}</h2>
        <div class="country-card-meta">
          <span class="country-card-count">${plural(countryFilms.length, 'film')}</span>
          <span class="country-card-years">${yearRange}</span>
        </div>
        <div class="country-card-technique">${escapeHtml(topTechnique)}</div>
      </div>
    </a>`;
    }).join('\n    ')}
  </div>
</main>
${generateFooter('../')}
${entityIndexEnhanceScript(totalCountries, 'countries')}
</body></html>`;
}

function generateCountryPages() {
  const countriesWithFilms = {};

  // Group films by country
  for (const film of films) {
    if (!film.country) continue;
    if (!countriesWithFilms[film.country]) {
      countriesWithFilms[film.country] = [];
    }
    countriesWithFilms[film.country].push(film);
  }

  // Generate a page for each country
  mkdirSync('./dist/countries', { recursive: true });

  let count = 0;
  for (const [country, countryFilms] of Object.entries(countriesWithFilms)) {
    const slug = slugify(country);
    writeFileSync(`./dist/countries/${slug}.html`, generateCountryPage(country, [...countryFilms]));
    count++;
  }

  // Generate index page
  writeFileSync('./dist/countries/index.html', generateCountryIndexPage(countriesWithFilms));

  return { count, countriesWithFilms };
}

// JSON-LD for technique collection pages
function generateTechniqueJsonLd(technique, techniqueFilms) {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": `${technique} Animation — Global Animation Archive`,
    "description": `Explore ${techniqueFilms.length} ${technique.toLowerCase()} animated films. ${techniqueDescriptions[technique] || ''} Part of the Global Animation Archive.`,
    "url": `${SITE_URL}/techniques/${slugify(technique)}.html`,
    "numberOfItems": techniqueFilms.length,
    "isPartOf": {
      "@type": "WebSite",
      "name": "Global Animation Archive",
      "url": SITE_URL
    },
    "publisher": {
      "@type": "Organization",
      "name": "Global Animation Archive"
    },
    "dateModified": BUILD_TIMESTAMP
  });
}

function generateTechniquePage(technique, techniqueFilms) {
  // Sort by year descending
  techniqueFilms.sort((a, b) => (b.year || 0) - (a.year || 0));

  // Calculate stats
  const countries = {};
  const decades = {};
  const formats = {};
  let watchable = 0;
  let withSubs = 0;

  for (const film of techniqueFilms) {
    if (film.country) {
      countries[film.country] = (countries[film.country] || 0) + 1;
    }
    if (film.year) {
      const dec = Math.floor(film.year / 10) * 10;
      decades[dec] = (decades[dec] || 0) + 1;
    }
    if (film.format) {
      formats[film.format] = (formats[film.format] || 0) + 1;
    }
    if (hasWatchLinks(film)) watchable++;
    if (film.hasSubtitles) withSubs++;
  }

  const countriesSorted = Object.entries(countries).sort((a, b) => b[1] - a[1]);
  const decadesSorted = Object.entries(decades).sort((a, b) => parseInt(a[0]) - parseInt(b[0]));
  const formatsSorted = Object.entries(formats).sort((a, b) => b[1] - a[1]);

  const techniqueDesc = techniqueDescriptions[technique] || 'A distinctive animation technique';
  const description = `Explore ${techniqueFilms.length} ${technique.toLowerCase()} animated films. ${techniqueDesc}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(technique)} Animation: Films from Around the World</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/techniques/${slugify(technique)}.html">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(technique)} Animation — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE_URL}/techniques/${slugify(technique)}.html">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:locale" content="en_US">
<meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(technique)} Animation">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${OG_IMAGE}">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${generateTechniqueJsonLd(technique, techniqueFilms)}</script>

${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'techniques')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Techniques', url: 'techniques/index.html' },
  { label: technique }
], '../')}
<main class="technique-page" id="main-content">
  ${facetHero({ typeHtml: 'Technique', name: technique, tagline: techniqueDesc, list: techniqueFilms })}
  ${facetStatsRow(techniqueFilms, [
    { label: 'Top Countries', cloud: countriesSorted.slice(0, 6).map(([c, n]) => ({ text: c, count: n, href: `../countries/${slugify(c)}.html` })) },
    { label: 'Formats', cloud: formatsSorted.map(([f, n]) => ({ text: f, count: n })) },
  ])}
  ${facetDecadeHistogram(techniqueFilms)}

  <section class="entity-films-section">
    <h2 class="section-title">All ${escapeHtml(technique)} Films</h2>
    ${entityTableControls(techniqueFilms.length)}
    <div class="table-wrapper" aria-live="polite" aria-atomic="false">
      <table class="film-table">
        <thead>
          <tr>
            <th scope="col" class="col-year sortable active" data-sort="year" tabindex="0" aria-sort="descending">Year <span class="sort-indicator" aria-hidden="true">▼</span></th>
            <th scope="col" class="sortable" data-sort="title" tabindex="0" aria-sort="none">Title <span class="sort-indicator" aria-hidden="true"></span></th>
            <th scope="col">Director / Studio</th>
            <th scope="col" class="col-country hide-mobile">Country</th>
            <th scope="col" class="col-runtime hide-mobile">Runtime</th>
            <th scope="col" class="col-confidence hide-mobile">Confidence</th>
            <th scope="col" class="col-watch"><span class="visually-hidden">Watch</span></th>
          </tr>
        </thead>
        <tbody>${generateTechniqueTableRows(techniqueFilms)}</tbody>
      </table>
    </div>
  </section>
  ${entityTableEnhanceScript(techniqueFilms.length)}
</main>
${generateFooter('../')}
</body></html>`;
}

// Table rows for technique pages (shows country instead of technique)
function generateTechniqueTableRows(filmList) {
  return filmList.map(film => {
    const directorHtml = getDirectorLink(film, '../');
    const studioHtml = getStudioLink(film, '../');
    return `
    <tr data-film-id="${escapeHtml(film.id)}" data-country="${escapeHtml(film.country || '')}" data-decade="${film.year ? Math.floor(film.year / 10) * 10 : ''}" data-watchable="${isAccessible(film) ? 'true' : 'false'}" data-verified="${isPlayable(film) ? 'true' : 'false'}" data-payment-tier="${paymentTierForFilm(film) || ''}" data-subs="${film.hasSubtitles ? 'true' : 'false'}">
      <td><div class="table-year">${film.year || '—'}</div></td>
      <td><div class="title-cell"><a href="../${getFilmUrl(film)}" class="row-thumb" tabindex="-1" aria-hidden="true">${posterThumb(film, '../')}</a><div><a href="../${getFilmUrl(film)}" class="table-title">${escapeHtml(film.titleEnglish) || 'Untitled'}</a>${film.originalTitle ? `<div class="table-original">${renderOriginalTitle(film.originalTitle, film.country)}</div>` : ''}</div></div></td>
      <td class="table-meta">${directorHtml ? `<strong>${directorHtml}</strong><br>` : ''}${studioHtml}</td>
      <td class="table-country-cell hide-mobile"><span class="table-country-code">${getCountryCode(film.country)}</span><span class="table-country-name">${escapeHtml(film.country) || '—'}</span></td>
      <td class="table-runtime hide-mobile">${escapeHtml(shortRuntime(film.runtime)) || '—'}</td>
      <td class="hide-mobile"><span class="confidence-pips">${confidenceToPips(film.confidence)}</span></td>
      <td class="watch-cell">${renderWatchCell(film)}</td>
    </tr>`;
  }).join('\n');
}

function generateTechniqueIndexPage(techniquesWithFilms) {
  const sortedTechniques = Object.entries(techniquesWithFilms)
    .sort((a, b) => b[1].length - a[1].length);

  const totalTechniques = sortedTechniques.length;
  const description = `Explore ${totalTechniques} animation techniques from around the world. From traditional cel animation to experimental approaches.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Techniques — Global Animation Archive</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/techniques/">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:title" content="Techniques — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE_URL}/techniques/">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:locale" content="en_US">
<meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Techniques — Global Animation Archive">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${OG_IMAGE}">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": "Techniques — Global Animation Archive",
    "description": description,
    "url": `${SITE_URL}/techniques/`,
    "numberOfItems": totalTechniques,
    "publisher": {
      "@type": "Organization",
      "name": "Global Animation Archive"
    },
    "dateModified": BUILD_TIMESTAMP
  })}</script>

${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'techniques')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Techniques' }
], '../')}
<main class="techniques-index" id="main-content">
  <div class="techniques-header">
    <h1>Techniques</h1>
    <p class="techniques-subtitle">Explore ${totalTechniques} animation techniques from around the world</p>
  </div>

  <div class="techniques-grid">
    ${sortedTechniques.map(([technique, techniqueFilms]) => {
      const years = techniqueFilms.filter(f => f.year).map(f => f.year);
      const yearRange = years.length ? `${Math.min(...years)}–${Math.max(...years)}` : '—';
      const desc = techniqueDescriptions[technique] || 'A distinctive animation technique';

      return `<a href="${slugify(technique)}.html" class="technique-card">
      <div class="technique-card-info">
        <h2 class="technique-card-name">${escapeHtml(technique)}</h2>
        <p class="technique-card-desc">${escapeHtml(desc)}</p>
        <div class="technique-card-meta">
          <span class="technique-card-count">${plural(techniqueFilms.length, 'film')}</span>
          <span class="technique-card-years">${yearRange}</span>
        </div>
      </div>
    </a>`;
    }).join('\n    ')}
  </div>
</main>
${generateFooter('../')}
</body></html>`;
}

function generateTechniquePages() {
  const techniquesWithFilms = {};

  // Group films by technique (a film can have multiple techniques)
  for (const film of films) {
    for (const technique of film.technique || []) {
      if (!techniquesWithFilms[technique]) {
        techniquesWithFilms[technique] = [];
      }
      techniquesWithFilms[technique].push(film);
    }
  }

  // Generate a page for each technique
  mkdirSync('./dist/techniques', { recursive: true });

  let count = 0;
  for (const [technique, techniqueFilms] of Object.entries(techniquesWithFilms)) {
    const slug = slugify(technique);
    writeFileSync(`./dist/techniques/${slug}.html`, generateTechniquePage(technique, [...techniqueFilms]));
    count++;
  }

  // Generate index page
  writeFileSync('./dist/techniques/index.html', generateTechniqueIndexPage(techniquesWithFilms));

  return { count, techniquesWithFilms };
}

// Director Index Page - groups directors alphabetically with film counts
function generateDirectorIndexPage(directorsData) {
  // directorsData is an array of { name, films: [...], countries: Set }
  const sortedDirectors = [...directorsData].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));

  // Group by first letter
  const byLetter = {};
  for (const director of sortedDirectors) {
    const firstChar = director.name.charAt(0).toUpperCase();
    const letter = /[A-Z]/.test(firstChar) ? firstChar : '#';
    if (!byLetter[letter]) byLetter[letter] = [];
    byLetter[letter].push(director);
  }

  const letters = Object.keys(byLetter).sort((a, b) => a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b));
  const totalDirectors = sortedDirectors.length;
  const totalFilms = sortedDirectors.reduce((sum, d) => sum + d.films.length, 0);
  const avgFilms = (totalFilms / totalDirectors).toFixed(1);

  const description = `Browse ${totalDirectors} directors from the Global Animation Archive. Alphabetical listing with film counts and primary countries.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Directors — Global Animation Archive</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/directors/">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:title" content="Directors — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE_URL}/directors/">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:locale" content="en_US">
<meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Directors — Global Animation Archive">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${OG_IMAGE}">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": "Directors — Global Animation Archive",
    "description": description,
    "url": `${SITE_URL}/directors/`,
    "numberOfItems": totalDirectors,
    "publisher": {
      "@type": "Organization",
      "name": "Global Animation Archive"
    },
    "dateModified": BUILD_TIMESTAMP
  })}</script>

${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'directors')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Directors' }
], '../')}
<main class="directors-index" id="main-content">
  <div class="entity-index-header">
    <h1>Directors</h1>
    <p class="entity-index-subtitle">Browse ${totalDirectors.toLocaleString('en-US')} animation directors, from silent-era pioneers to today, with their films and where to watch them</p>
  </div>

  <div class="entity-index-stats">
    <div class="entity-index-stat"><span class="stat-value">${totalDirectors.toLocaleString('en-US')}</span><span class="stat-label">Directors</span></div>
  </div>

  ${/* Round 12 #3: Top-10 most-prolific strip — surfaces discovery entry points
        above the alphabet nav. Without this the user lands on "A Da (4 films)"
        with no signal that Hayao Miyazaki / Mamoru Oshii / etc exist. */ ''}
  ${entityIndexTopChips(
    [...sortedDirectors].sort((a, b) => b.films.length - a.films.length),
    d => {
      const matched = d.page;
      return matched ? `${slugify(matched.name)}-${matched.id.slice(0,8)}.html` : `../index.html?director=${encodeURIComponent(d.name)}`;
    },
    d => d.films.length,
    { label: 'Most prolific' }
  )}

  ${/* Round 12 #1: search input filters .director-card by name. Self-contained;
        see entityIndexEnhanceScript at the bottom of the page. */ ''}
  ${entityIndexControls(totalDirectors, 'directors')}

  <nav class="directors-alphabet" aria-label="Jump to letter">
    ${letters.map(letter => `<a href="#letter-${letter}" class="alphabet-link">${letter}</a>`).join('')}
  </nav>

  <div class="directors-list">
    ${letters.map(letter => `
    <section class="directors-letter-section" id="letter-${letter}">
      <h2 class="letter-heading">${letter}</h2>
      <div class="directors-grid">
        ${byLetter[letter].map(director => {
          const countryCodes = [...director.countries].slice(0, 3).map(c => getCountryCode(c)).join(', ');
          // Check if there's a director detail page for this name
          const matchedDirector = director.page;
          // Use just filename since we're already in /directors/
          const href = matchedDirector
            ? `${slugify(matchedDirector.name)}-${matchedDirector.id.slice(0,8)}.html`
            : `../index.html?director=${encodeURIComponent(director.name)}`;
          return `<a href="${href}" class="director-card">
          <span class="director-name">${escapeHtml(director.name)}</span>
          <span class="director-meta">
            <span class="director-count">${director.films.length} film${director.films.length !== 1 ? 's' : ''}</span>
            <span class="director-countries">${countryCodes}</span>
          </span>
        </a>`;
        }).join('\n        ')}
      </div>
    </section>`).join('\n    ')}
  </div>
</main>
${generateFooter('../')}
${entityIndexEnhanceScript(totalDirectors, 'directors')}
</body></html>`;
}

function generateDirectorPages() {
  // Parse directors: handle multiple directors (comma-separated), normalize names
  const directorsMap = new Map(); // name -> { name, films: [], countries: Set }

  for (const film of films) {
    if (!film.director) continue;

    // One card per person: credits resolve to their Directors page where one exists
    // (relations first, then the text field); other names group by spelling-insensitive key.
    const seen = new Set();
    const add = (key, name, page) => {
      if (seen.has(key)) return; seen.add(key);
      if (!directorsMap.has(key)) directorsMap.set(key, { name, page, films: [], countries: new Set(), variants: new Map() });
      const e = directorsMap.get(key);
      e.films.push(film);
      if (film.country) e.countries.add(film.country);
      if (!page) e.variants.set(name, (e.variants.get(name) || 0) + 1);
    };
    for (const rel of film.directorEntities || []) { const d = directorMap.get(rel.id); if (d) add('id:' + d.id, d.name, d); }
    for (const name of splitCredits(film.director)) {
      const d = resolveDirector(name);
      if (d) add('id:' + d.id, d.name, d); else add('name:' + nameKey(name), name, null);
    }
  }
  // Name-only cards show the most used spelling, preferring the one with diacritics on a tie.
  const marks = n => (n.normalize('NFKD').match(/[\u0300-\u036f]/g) || []).length;
  for (const e of directorsMap.values()) if (!e.page && e.variants.size) {
    e.name = [...e.variants.entries()].sort((a, b) => b[1] - a[1] || marks(b[0]) - marks(a[0]))[0][0];
  }

  const directorsData = Array.from(directorsMap.values());

  // Generate directory and index page
  mkdirSync('./dist/directors', { recursive: true });
  writeFileSync('./dist/directors/index.html', generateDirectorIndexPage(directorsData));

  return { count: directorsData.length };
}

// JSON-LD for decade collection pages
function generateDecadeJsonLd(decade, decadeFilms) {
  const decadeLabel = `${decade}s`;
  // Prefer the richer intro from decade-meta when available — it makes
  // the structured-data description more substantive than the legacy
  // single-line tagline.
  const meta = decadeMeta.decades?.[String(decade)] || null;
  const blurb = meta?.intro
    || (meta?.tagline ? `${meta.tagline}.` : null)
    || decadeDescriptions[decade]
    || '';
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": `${decadeLabel} Animation — Global Animation Archive`,
    "description": `Explore ${decadeFilms.length} animated films from the ${decadeLabel}. ${blurb} Part of the Global Animation Archive.`,
    "url": `${SITE_URL}/decades/${decade}s.html`,
    "numberOfItems": decadeFilms.length,
    "isPartOf": {
      "@type": "WebSite",
      "name": "Global Animation Archive",
      "url": SITE_URL
    },
    "publisher": {
      "@type": "Organization",
      "name": "Global Animation Archive"
    },
    "dateModified": BUILD_TIMESTAMP
  });
}

// Table rows for decade pages (shows country instead of year in first column).
// Rec #5 (2026-05-03): adds data-director and data-confidence to enable the
// new sortable Director/Country/Confidence column headers.
function generateDecadeTableRows(filmList) {
  const confLevelMap = { '★': 1, '★★': 2, '★★★': 3, '★★★★': 4, '★★★★★': 5 };
  return filmList.map(film => {
    const directorHtml = getDirectorLink(film, '../');
    const studioHtml = getStudioLink(film, '../');
    const confNum = confLevelMap[film.confidence] || 0;
    return `
    <tr data-film-id="${escapeHtml(film.id)}" data-country="${escapeHtml(film.country || '')}" data-technique="${escapeHtml(film.technique?.join(',') || '')}" data-watchable="${isAccessible(film) ? 'true' : 'false'}" data-verified="${isPlayable(film) ? 'true' : 'false'}" data-payment-tier="${paymentTierForFilm(film) || ''}" data-subs="${film.hasSubtitles ? 'true' : 'false'}" data-director="${escapeHtml(film.director || '')}" data-confidence="${confNum}">
      <td><div class="table-year">${film.year || '—'}</div></td>
      <td><div class="title-cell"><a href="../${getFilmUrl(film)}" class="row-thumb" tabindex="-1" aria-hidden="true">${posterThumb(film, '../')}</a><div><a href="../${getFilmUrl(film)}" class="table-title">${escapeHtml(film.titleEnglish) || 'Untitled'}</a>${film.originalTitle ? `<div class="table-original">${renderOriginalTitle(film.originalTitle, film.country)}</div>` : ''}</div></div></td>
      <td class="table-meta">${directorHtml ? `<strong>${directorHtml}</strong><br>` : ''}${studioHtml}</td>
      <td class="table-country-cell hide-mobile"><span class="table-country-code">${getCountryCode(film.country)}</span><span class="table-country-name">${escapeHtml(film.country) || '—'}</span></td>
      <td class="table-technique hide-mobile">${escapeHtml(film.technique?.[0]) || '—'}</td>
      <td class="hide-mobile"><span class="confidence-pips">${confidenceToPips(film.confidence)}</span></td>
      <td class="watch-cell">${renderWatchCell(film)}</td>
    </tr>`;
  }).join('\n');
}

function generateDecadePage(decade, decadeFilms, presentDecades = []) {
  // Sort by year ascending, then by title
  decadeFilms.sort((a, b) => {
    const yearDiff = (a.year || 0) - (b.year || 0);
    if (yearDiff !== 0) return yearDiff;
    return (a.titleEnglish || '').localeCompare(b.titleEnglish || '');
  });

  // Calculate stats — both verified (strict) and watchable (loose) for the
  // verified gradient. Mirrors the country-page convention.
  const countries = {};
  const techniques = {};
  const formats = {};
  let watchable = 0;        // legacy: any visible link (Verified or Gated)
  let verified = 0;         // strict: at least one Verified link
  let withSubs = 0;

  for (const film of decadeFilms) {
    if (film.country) {
      countries[film.country] = (countries[film.country] || 0) + 1;
    }
    for (const t of film.technique || []) {
      techniques[t] = (techniques[t] || 0) + 1;
    }
    if (film.format) {
      formats[film.format] = (formats[film.format] || 0) + 1;
    }
    if (hasWatchLinks(film)) watchable++;
    if (isPlayable(film)) verified++;
    if (film.hasSubtitles) withSubs++;
  }

  const countriesSorted = Object.entries(countries).sort((a, b) => b[1] - a[1]);
  const techniquesSorted = Object.entries(techniques).sort((a, b) => b[1] - a[1]);
  const formatsSorted = Object.entries(formats).sort((a, b) => b[1] - a[1]);

  const decadeLabel = `${decade}s`;
  const decadeRange = `${decade}–${decade + 9}`;

  // Editorial metadata from data/decade-meta.json — falls back to the legacy
  // single-line `decadeDescriptions` if no meta file entry exists.
  const meta = decadeMeta.decades?.[String(decade)] || null;
  const tagline = meta?.tagline || decadeDescriptions[decade] || 'A decade in animation history';
  const intro = meta?.intro || '';
  const keyMovements = Array.isArray(meta?.keyMovements) ? meta.keyMovements : [];
  const description = `Explore ${decadeFilms.length} animated films from the ${decadeLabel}. ${tagline}`;

  // Prev/next navigation — only point at decades that actually have films.
  // If the present-decades list wasn't passed (defensive), prev/next are
  // omitted rather than 404-linking.
  const idx = presentDecades.indexOf(decade);
  const prevDecade = idx > 0 ? presentDecades[idx - 1] : null;
  const nextDecade = (idx >= 0 && idx < presentDecades.length - 1) ? presentDecades[idx + 1] : null;
  const prevTagline = prevDecade != null
    ? (decadeMeta.decades?.[String(prevDecade)]?.tagline || decadeDescriptions[prevDecade] || '')
    : '';
  const nextTagline = nextDecade != null
    ? (decadeMeta.decades?.[String(nextDecade)]?.tagline || decadeDescriptions[nextDecade] || '')
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${decadeLabel} Animation: Animated Films of the Decade</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/decades/${decade}s.html">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:title" content="${decadeLabel} Animation — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE_URL}/decades/${decade}s.html">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:locale" content="en_US">
<meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${decadeLabel} Animation">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${OG_IMAGE}">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${generateDecadeJsonLd(decade, decadeFilms)}</script>

${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'decades')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Decades', url: 'decades/index.html' },
  { label: decadeLabel }
], '../')}
<main class="decade-page" id="main-content">
  ${/* Unified .facet-hero pattern — fourth surface to adopt this convention
       (after country, platform, director/studio). Decade-specific bits:
       eyebrow shows year range; lede paragraph from decade-meta intro.
       Movement chips removed 2026-05-03 — they duplicated the lede prose
       (e.g. lede mentions "Norshteyn, Khitruk" and a chip says "Soviet
       experimental peak (Norshteyn, Khitruk)"). The lede paragraph carries
       the editorial weight on its own. keyMovements still lives in
       decade-meta.json so a future "navigational chips that link to
       techniques/studios/directors" iteration has the source data.

       Fluid stat sizing (rec #2, 2026-05-03): the 48px display is correct
       for 200+ film decades but reads as overstated when the count is in
       the single or double digits. .facet-hero-stat-value--small steps it
       down to 36px when the value is 99 or fewer. */ ''}
  <section class="facet-hero decade-hero">
    <div class="facet-hero-top">
      <div class="facet-hero-identity">
        <span class="facet-hero-type">${decadeRange}</span>
        <h1 class="facet-hero-name">${decadeLabel}</h1>
        ${tagline ? `<p class="facet-hero-tagline">${escapeHtml(tagline)}</p>` : ''}
      </div>
      <div class="facet-hero-stat">
        <span class="${facetStatClass(decadeFilms.length)}">${decadeFilms.length}</span>
        <span class="facet-hero-stat-label">${decadeFilms.length === 1 ? 'film catalogued' : 'films catalogued'}</span>
      </div>
    </div>
    ${intro ? `<p class="facet-hero-lede">${escapeHtml(intro)}</p>` : ''}
    ${posterStrip(decadeFilms)}
  </section>

  ${/* Watchability gradient — same verified/with-leads/floor framing as the
       homepage and country pages. Verified is the headline, watchable is the
       supporting context, totals come from techniques/formats clouds.

       Tiers come from the DENSITY_TIERS const at the top of this file —
       same boundaries used by .facet-hero-stat-value--small so the hero
       and the stats row can never disagree about the page's density
       (rec #2 alignment, 2026-05-03). The "zero watchable" override
       still applies even when count ≥ thin floor: a 25-film decade with
       no verified or with-leads links is not data-rich enough for the
       gradient cards to mean anything, so it also collapses to quickstats. */ ''}
  ${(() => {
    const tier = densityTier(decadeFilms.length);
    // Override: ≥10 films but zero watch links — gradient cards would be
    // four empty zeros + two cloud chips. Honest data, but useless UI.
    const isThin = tier === 'thin' || (verified + watchable === 0);
    const isMid = !isThin && tier === 'mid';
    if (!isThin) {
      const rowClass = isMid ? 'facet-stats-row facet-stats-row--mid' : 'facet-stats-row';
      return `<div class="${rowClass}">
    <div class="facet-stat-card facet-stat-card--headline">
      <div class="facet-stat-label">Verified Watchable</div>
      <div class="facet-stat-value">${verified}</div>
      <div class="facet-stat-detail">of ${decadeFilms.length} catalogued</div>
    </div>
    <div class="facet-stat-card">
      <div class="facet-stat-label">With Watch Leads</div>
      <div class="facet-stat-value">${watchable}</div>
      <div class="facet-stat-detail">${withSubs} with EN subs</div>
    </div>
    <div class="facet-stat-card facet-stat-card--cloud">
      <div class="facet-stat-label">Techniques</div>
      <div class="facet-stat-cloud">${techniquesSorted.slice(0, 5).map(([t, c]) => `<a href="../techniques/${slugify(t)}.html" class="stat-tag">${escapeHtml(t)} <span class="stat-tag-count">(${c})</span></a>`).join('')}</div>
    </div>
    <div class="facet-stat-card facet-stat-card--cloud">
      <div class="facet-stat-label">Formats</div>
      <div class="facet-stat-cloud">${formatsSorted.map(([f, c]) => `<span class="stat-tag stat-tag-static">${escapeHtml(f)} <span class="stat-tag-count">(${c})</span></span>`).join('')}</div>
    </div>
  </div>`;
    }
    // Thin decade — single-line quick-stats summary.
    const countriesCount = countriesSorted.length;
    const techniquesCount = techniquesSorted.length;
    const parts = [
      `<strong>${decadeFilms.length}</strong> ${decadeFilms.length === 1 ? 'film' : 'films'}`,
      `${countriesCount} ${countriesCount === 1 ? 'country' : 'countries'}`,
      `${techniquesCount} ${techniquesCount === 1 ? 'technique' : 'techniques'}`,
    ];
    if (verified > 0) parts.push(`<strong>${verified}</strong> verified watchable`);
    else if (watchable > 0) parts.push(`<strong>${watchable}</strong> with watch leads`);
    return `<div class="decade-quickstats" role="group" aria-label="Decade summary statistics">
    <span class="decade-quickstats-line">${parts.join(' <span class="decade-quickstats-sep" aria-hidden="true">·</span> ')}</span>
  </div>`;
  })()}

  ${/* "Decade context" wrapper — single H2 over Highlights (H3) and
       Most-catalogued countries (H3). Demoting these from sibling H2s
       restores proper heading hierarchy: H1 (decade) → H2 (context)
       → H3 sub-sections → H4 inside pick cards. The films table below
       is the OTHER H2 — context vs. data, two top-level sections.

       Wrapper-skip (rec #4, 2026-05-03): when only ONE child renders
       (typically when Highlights is suppressed for thin decades), the
       wrapper H2 + child H3 is two headings for one chart. Hoist the
       surviving child to H2 directly so the heading hierarchy stays
       meaningful. */ ''}
  ${(() => {
    // Build country-distribution as both H3 (nested under wrapper) and H2
    // (standalone) variants — pick the right one once we know whether
    // Highlights renders. Also build a countriesPanel renderer so we can
    // emit it at either heading level without duplicating template code.
    const renderCountriesPanel = (level) => {
      if (countriesSorted.length < 2) return '';
      const top = countriesSorted.slice(0, 8);
      const maxCount = top[0][1];
      const tag = level === 'h2' ? 'h2' : 'h3';
      const titleClass = level === 'h2'
        ? 'facet-section-title'
        : 'facet-section-title facet-section-title--nested';
      const wrapperClass = level === 'h2'
        ? 'country-distribution country-distribution--standalone'
        : 'country-distribution';
      // Heading text drops "this decade" when nested — parent "Decade
      // context" H2 already establishes the scope. Standalone keeps the
      // full label because there's no parent to inherit from. (Rec #3.)
      const headingText = level === 'h2'
        ? 'Most-catalogued countries this decade'
        : 'Most-catalogued countries';
      return `<section class="${wrapperClass}" aria-labelledby="country-distribution-title">
      <${tag} id="country-distribution-title" class="${titleClass}">${headingText}</${tag}>
      <p class="facet-section-subtitle">Cataloging volume reflects archive coverage, not historical influence — see the chapter intro for which traditions defined the era.</p>
      <ol class="country-bars" role="list">
        ${top.map(([c, n], i) => {
          const widthPct = (n / maxCount) * 100;
          return `<li class="country-bar-row">
          <a href="../countries/${slugify(c)}.html" class="country-bar-link" aria-label="${escapeHtml(c)}: ${n} ${n === 1 ? 'film' : 'films'}">
            <span class="country-bar-rank" aria-hidden="true">${i + 1}</span>
            <span class="country-bar-cc" aria-hidden="true">${getCountryCode(c)}</span>
            <span class="country-bar-name">${escapeHtml(c)}</span>
            <span class="country-bar-track" aria-hidden="true"><span class="country-bar-fill" style="width:${widthPct.toFixed(1)}%"></span></span>
            <span class="country-bar-count">${n}</span>
          </a>
        </li>`;
        }).join('')}
      </ol>
      ${countriesSorted.length > 8 ? `<p class="country-distribution-foot">+${countriesSorted.length - 8} more ${(countriesSorted.length - 8) === 1 ? 'country' : 'countries'} represented.</p>` : ''}
    </section>`;
    };

    const highlights = renderEntityHighlights({
      type: 'decade',
      entityFilms: decadeFilms,
      decade: decade,
      headingLevel: 'h3',
    });
    const hasHighlights = highlights !== '';
    const hasCountries = countriesSorted.length >= 2;

    if (!hasHighlights && !hasCountries) return '';

    // Both children present → wrap under "Decade context" H2 with H3 subs.
    // Side-by-side grid on ≥1024px (rec #5, 2026-05-03): the two H3 panels
    // are conceptually peer facets of the same context, and stacking them
    // pushes the films table further from the fold. The .decade-context--
    // two-up modifier triggers a 2-column grid on wide viewports; mobile
    // and tablet keep the original stacked layout.
    if (hasHighlights && hasCountries) {
      // Wrapper H2 was "Decade context" — renamed 2026-05-03 to drop the
      // meta-language. "About this decade" describes content, not the
      // section's structural role. Slug/aria-id stays (.decade-context*)
      // for CSS continuity; only the human-readable text changed.
      return `<section class="decade-context decade-context--two-up" aria-labelledby="decade-context-title">
    <h2 id="decade-context-title" class="facet-section-title decade-context-title">About this decade</h2>
    <div class="decade-context-grid">
      ${highlights}
      ${renderCountriesPanel('h3')}
    </div>
  </section>`;
    }
    // Only one child → hoist to H2 directly, no wrapper.
    if (hasHighlights) {
      // Re-render highlights at H2 since there's no wrapper above it.
      return renderEntityHighlights({
        type: 'decade',
        entityFilms: decadeFilms,
        decade: decade,
        headingLevel: 'h2',
      });
    }
    return renderCountriesPanel('h2');
  })()}

  <section class="entity-films-section">
    ${/* Films-section header bar — H2 title + compact jump strip on the
         same row (rec #3, 2026-05-03). Anchoring the jump strip to the
         table it serves disambiguates its purpose: it's a "before you
         dive into the table, here are adjacent decades" affordance, not
         a floating utility. Bottom card-style nav stays for the user
         who scrolls all the way through and wants editorial context. */ ''}
    <div class="films-section-header">
      <h2 class="section-title">All Films from the ${decadeLabel}</h2>
      ${(prevDecade != null || nextDecade != null) ? `<nav class="decade-jump" aria-label="Jump to adjacent decade">
        ${prevDecade != null ? `<a href="${prevDecade}s.html" class="decade-jump-link decade-jump-prev"><span aria-hidden="true">←</span> <span class="decade-jump-eyebrow">Prev</span> <span class="decade-jump-label">${prevDecade}s</span></a>` : '<span class="decade-jump-spacer" aria-hidden="true"></span>'}
        ${nextDecade != null ? `<a href="${nextDecade}s.html" class="decade-jump-link decade-jump-next"><span class="decade-jump-eyebrow">Next</span> <span class="decade-jump-label">${nextDecade}s</span> <span aria-hidden="true">→</span></a>` : '<span class="decade-jump-spacer" aria-hidden="true"></span>'}
      </nav>` : ''}
    </div>
    ${entityTableControls(decadeFilms.length)}
    <div class="table-wrapper" aria-live="polite" aria-atomic="false">
      <table class="film-table">
        <thead>
          <tr>
            <th scope="col" class="col-runtime sortable active" data-sort="year" tabindex="0" aria-sort="descending">Year <span class="sort-indicator" aria-hidden="true">▼</span></th>
            <th scope="col" class="sortable" data-sort="title" tabindex="0" aria-sort="none">Title <span class="sort-indicator" aria-hidden="true"></span></th>
            <th scope="col" class="sortable" data-sort="director" tabindex="0" aria-sort="none">Director / Studio <span class="sort-indicator" aria-hidden="true"></span></th>
            <th scope="col" class="col-country sortable hide-mobile" data-sort="country" tabindex="0" aria-sort="none">Country <span class="sort-indicator" aria-hidden="true"></span></th>
            <th scope="col" class="col-technique sortable hide-mobile" data-sort="technique" tabindex="0" aria-sort="none">Technique <span class="sort-indicator" aria-hidden="true"></span></th>
            <th scope="col" class="col-confidence sortable hide-mobile" data-sort="confidence" tabindex="0" aria-sort="none">Confidence <span class="sort-indicator" aria-hidden="true"></span></th>
            <th scope="col" class="col-watch"><span class="visually-hidden">Watch</span></th>
          </tr>
        </thead>
        <tbody>${generateDecadeTableRows(decadeFilms)}</tbody>
      </table>
    </div>
  </section>
  ${entityTableEnhanceScript(decadeFilms.length)}

  ${/* Bottom card-style prev/next nav removed 2026-05-03 (rec #4). Was
       redundant with: (a) the compact .decade-jump strip in the films-
       section header above, and (b) the /decades/ index page which
       already shows every decade with the same taglines. Removing it
       saves ~100px and makes the films table the page's terminal
       content — appropriate for a research surface. The prevTagline /
       nextTagline locals further up are now unused but kept since they
       cost nothing and are useful if a future iteration wants to surface
       the next decade's tagline elsewhere (e.g. a footer breadcrumb). */ ''}
</main>
${generateFooter('../')}
</body></html>`;
}

function generateDecadeIndexPage(decadesWithFilms) {
  const sortedDecades = Object.entries(decadesWithFilms)
    .sort((a, b) => parseInt(a[0]) - parseInt(b[0]));

  const totalDecades = sortedDecades.length;
  const totalFilms = sortedDecades.reduce((sum, [, films]) => sum + films.length, 0);
  const description = `Explore ${totalFilms} animated films across ${totalDecades} decades of animation history, from the pioneering 1900s to today.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Decades — Global Animation Archive</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/decades/">
${FAVICON}

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:title" content="Decades — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE_URL}/decades/">
<meta property="og:site_name" content="Global Animation Archive">
<meta property="og:locale" content="en_US">
<meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Decades — Global Animation Archive">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${OG_IMAGE}">

<!-- JSON-LD Structured Data -->
<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": "Decades — Global Animation Archive",
    "description": description,
    "url": `${SITE_URL}/decades/`,
    "numberOfItems": totalDecades,
    "publisher": {
      "@type": "Organization",
      "name": "Global Animation Archive"
    },
    "dateModified": BUILD_TIMESTAMP
  })}</script>

${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'decades')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Decades' }
], '../')}
<main class="decades-index entity-index" id="main-content">
  ${/* Rec #1 (2026-05-03): unified .entity-index-header pattern across the
       four "Sections" sidebar destinations (countries / decades / platforms
       / directors). Was .decades-header — promoted to the shared class so
       all four entity-index pages render the same H1 + subtitle treatment. */ ''}
  <div class="entity-index-header">
    <h1>Decades</h1>
    <p class="entity-index-subtitle">A timeline of animation history — ${totalDecades} decades, ${totalFilms} films</p>
  </div>

  ${/* Rec #4 (2026-05-03): sort toggle. Chronological is the default — the
       narrative reads naturally early-to-late — but a "Most films" toggle
       lets first-time visitors land on the densest decades (1980s 385,
       2000s 367, 2010s 350) rather than scrolling past the thin 1910s/1920s
       to reach them. Each card stamps both data-decade-year and
       data-decade-count so the toggle can re-sort the DOM client-side. */ ''}
  <div class="decades-sort-toggle" role="group" aria-label="Sort decades">
    <button type="button" class="decades-sort-btn is-active" data-sort="chronological" aria-pressed="true">Chronological</button>
    <button type="button" class="decades-sort-btn" data-sort="count" aria-pressed="false">Most films</button>
  </div>

  <div class="decades-timeline" id="decades-timeline">
    ${sortedDecades.map(([decade, decadeFilms]) => {
      const countries = {};
      for (const film of decadeFilms) {
        if (film.country) {
          countries[film.country] = (countries[film.country] || 0) + 1;
        }
      }
      const topCountry = Object.entries(countries).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Various';
      // Prefer per-decade-meta tagline; fall back to the legacy
      // `decadeDescriptions` const so smaller decades without rich meta
      // still render a one-liner.
      const desc = decadeMeta.decades?.[String(decade)]?.tagline
        || decadeDescriptions[parseInt(decade)]
        || '';

      return `<a href="${decade}s.html" class="decade-card" data-decade-year="${decade}" data-decade-count="${decadeFilms.length}">
      <div class="decade-card-year">${decade}s</div>
      <div class="decade-card-info">
        <h2 class="decade-card-title">${decade}–${parseInt(decade) + 9}</h2>
        <p class="decade-card-desc">${escapeHtml(desc)}</p>
        <div class="decade-card-meta">
          <span class="decade-card-count">${plural(decadeFilms.length, 'film')}</span>
          <span class="decade-card-country">Top: ${escapeHtml(topCountry)}</span>
        </div>
      </div>
    </a>`;
    }).join('\n    ')}
  </div>
  <script>
    (function(){
      const buttons = document.querySelectorAll('.decades-sort-btn');
      const timeline = document.getElementById('decades-timeline');
      if (!timeline || buttons.length === 0) return;
      const cards = Array.from(timeline.querySelectorAll('.decade-card'));
      function applySort(mode){
        cards.sort((a, b) => {
          if (mode === 'count'){
            return parseInt(b.dataset.decadeCount, 10) - parseInt(a.dataset.decadeCount, 10);
          }
          return parseInt(a.dataset.decadeYear, 10) - parseInt(b.dataset.decadeYear, 10);
        });
        const frag = document.createDocumentFragment();
        cards.forEach(c => frag.appendChild(c));
        timeline.appendChild(frag);
      }
      buttons.forEach(btn => btn.addEventListener('click', () => {
        const mode = btn.dataset.sort;
        buttons.forEach(b => {
          const active = b === btn;
          b.classList.toggle('is-active', active);
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        applySort(mode);
      }));
    })();
  </script>
</main>
${generateFooter('../')}
</body></html>`;
}

function generateDecadePages() {
  const decadesWithFilms = {};

  // Group films by decade
  for (const film of films) {
    if (!film.year) continue;
    const decade = Math.floor(film.year / 10) * 10;
    if (!decadesWithFilms[decade]) {
      decadesWithFilms[decade] = [];
    }
    decadesWithFilms[decade].push(film);
  }

  // Generate a page for each decade
  mkdirSync('./dist/decades', { recursive: true });

  // Sorted list of decades that actually have films — used by each page to
  // compute prev/next neighbors. Skip-decade gaps in this list (e.g. no 1900s
  // films in catalog) collapse correctly because we only navigate between
  // decades that actually exist.
  const presentDecades = Object.keys(decadesWithFilms)
    .map(d => parseInt(d))
    .sort((a, b) => a - b);

  let count = 0;
  for (const [decade, decadeFilms] of Object.entries(decadesWithFilms)) {
    writeFileSync(`./dist/decades/${decade}s.html`, generateDecadePage(parseInt(decade), [...decadeFilms], presentDecades));
    count++;
  }

  // Generate index page
  writeFileSync('./dist/decades/index.html', generateDecadeIndexPage(decadesWithFilms));

  return { count, decadesWithFilms };
}

// ===================== STUDIO PAGES =====================
/**
 * Shared `.facet-hero` renderer for director and studio detail pages.
 * Mirrors the platform/country page chrome — H1 + tagline + corner stat —
 * so all four taxonomy hub surfaces share the same visual idiom.
 *
 * @param {object} args
 * @param {object} args.entity        — director or studio object
 * @param {'director'|'studio'} args.type
 * @param {Array} args.entityFilms     — films associated with this entity
 * @param {string} [args.tagline]      — optional pre-computed tagline (lifespan · nationality · etc.)
 */
// ---- Facet hub template (site audit #13): the country page's hero, watchability row and decade histogram,
// shared so technique and series pages carry the same rich layout. Markup and classes match generateCountryPage.
function facetYearRange(list) {
  const ys = list.map(f => f.year).filter(Boolean); if (!ys.length) return '';
  const lo = Math.min(...ys), hi = Math.max(...ys); return lo === hi ? `${lo}` : `${lo}–${hi}`;
}
function facetHero({ typeHtml, name, tagline = '', intro = '', eraNote = '', list, countLabel }) {
  const yr = facetYearRange(list);
  return `<section class="facet-hero">
  <div class="facet-hero-top">
    <div class="facet-hero-identity">
      <span class="facet-hero-type">${typeHtml}</span>
      <h1 class="facet-hero-name">${escapeHtml(name)}</h1>
      ${tagline ? `<p class="facet-hero-tagline">${escapeHtml(tagline)}</p>` : ''}
    </div>
    <div class="facet-hero-stat">
      <span class="${facetStatClass(list.length)}">${list.length}</span>
      <span class="facet-hero-stat-label">${countLabel || (list.length === 1 ? 'film catalogued' : 'films catalogued')}${yr ? ` &middot; ${yr}` : ''}</span>
    </div>
  </div>
  ${intro ? `<p class="facet-hero-lede">${escapeHtml(intro)}</p>` : ''}
  ${eraNote ? `<p class="facet-hero-era">${escapeHtml(eraNote)}</p>` : ''}
  ${posterStrip(list)}
</section>`;
}
// cards: { label, value, detail, headline } | { label, html } | { label, cloud: [{ text, count, href }] }
function facetStatsRow(list, extraCards = []) {
  const verified = list.filter(isPlayable).length, leads = list.filter(hasWatchLinks).length, subs = list.filter(f => f.hasSubtitles).length;
  const cards = [
    { label: 'Verified Watchable', value: verified, detail: `of ${list.length} catalogued`, headline: true },
    { label: 'With Watch Leads', value: leads, detail: `${subs} with EN subs` },
    ...extraCards,
  ];
  return `<div class="facet-stats-row">
    ${cards.map(c => c.cloud
      ? `<div class="facet-stat-card facet-stat-card--cloud"><div class="facet-stat-label">${escapeHtml(c.label)}</div><div class="facet-stat-cloud">${c.cloud.map(t => t.href
          ? `<a href="${t.href}" class="stat-tag">${escapeHtml(t.text)} <span class="stat-tag-count">(${t.count})</span></a>`
          : `<span class="stat-tag stat-tag-static">${escapeHtml(t.text)} <span class="stat-tag-count">(${t.count})</span></span>`).join('')}</div></div>`
      : `<div class="facet-stat-card${c.headline ? ' facet-stat-card--headline' : ''}"><div class="facet-stat-label">${escapeHtml(c.label)}</div>${c.html ? `<div class="facet-stat-value facet-stat-value--text">${c.html}</div>` : `<div class="facet-stat-value">${c.value}</div>`}${c.detail ? `<div class="facet-stat-detail">${escapeHtml(c.detail)}</div>` : ''}</div>`).join('')}
  </div>`;
}
function countsOf(list, key) {
  const m = {}; for (const f of list) for (const v of [].concat(key(f) || [])) if (v) m[v] = (m[v] || 0) + 1;
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
}
function facetDecadeHistogram(list) {
  const counts = new Map(); for (const f of list) if (f.year) { const d = Math.floor(f.year / 10) * 10; counts.set(d, (counts.get(d) || 0) + 1); }
  if (counts.size < 2) return '';
  const ds = [...counts.keys()].sort((a, b) => a - b); const max = Math.max(...counts.values()); const bars = [];
  for (let d = ds[0]; d <= ds[ds.length - 1]; d += 10) { const c = counts.get(d) || 0; bars.push({ d, c, h: c === 0 ? 2 : Math.max(8, (c / max) * 100) }); }
  return `<section class="decade-histogram" aria-labelledby="decade-histogram-title">
  <h2 id="decade-histogram-title" class="facet-section-title">By the decade</h2>
  <div class="histogram-grid" role="list">
    ${bars.map(({ d, c, h }) => `<a href="../decades/${d}s.html" class="histogram-bar${c === 0 ? ' is-empty' : ''}" role="listitem" aria-label="${d}s: ${c} ${c === 1 ? 'film' : 'films'}">
      <span class="histogram-fill" style="height:${h.toFixed(1)}%"></span>
      <span class="histogram-count">${c || ''}</span>
      <span class="histogram-label">${String(d).slice(2)}s</span>
    </a>`).join('')}
  </div>
</section>`;
}

function renderEntityHero({ entity, type, entityFilms, tagline = '' }) {
  const isDirector = type === 'director';
  const name = entity.name;
  // Native-script name (Japanese / Russian / Korean / etc.) — wrap in lang
  // attribute so screen readers pronounce correctly.
  const nativeCountry = isDirector
    ? (Array.isArray(entity.nationality) ? entity.nationality[0] : entity.nationality)
    : entity.country;
  const native = entity.nativeName
    ? renderOriginalTitle(entity.nativeName, nativeCountry)
    : '';

  // Year range from filmography
  const years = entityFilms.map(f => f.year).filter(Boolean);
  const yearRange = years.length === 0 ? ''
    : (Math.min(...years) === Math.max(...years)
        ? `${years[0]}`
        : `${Math.min(...years)}–${Math.max(...years)}`);

  return `<section class="facet-hero entity-hero">
  <div class="facet-hero-top">
    <div class="facet-hero-identity">
      <span class="facet-hero-type">${isDirector ? 'Director' : 'Studio'}</span>
      <h1 class="facet-hero-name">${escapeHtml(name)}</h1>
      ${native ? `<p class="facet-hero-native">${native}</p>` : ''}
      ${tagline ? `<p class="facet-hero-tagline">${tagline}</p>` : ''}
    </div>
    <div class="facet-hero-stat">
      <span class="${facetStatClass(entityFilms.length)}">${entityFilms.length}</span>
      <span class="facet-hero-stat-label">${entityFilms.length === 1 ? 'film catalogued' : 'films catalogued'}${yearRange ? ` &middot; ${yearRange}` : ''}</span>
    </div>
  </div>
  ${posterStrip(entityFilms)}
</section>`;
}

/**
 * "Highlights" / "Notable productions" picks panel for director, studio, and
 * decade pages. Auto-selects 3-4 highest-confidence Verified films. Reuses the
 * .pick-card visual idiom from homepage and platform curator picks. Returns ''
 * when fewer than 3 candidates exist (panel doesn't earn its space at smaller
 * scales).
 *
 * Selection algorithms:
 *   - director / studio: pure confidence DESC + year DESC, slice 4. Career
 *     filmographies are usually small enough that this returns a meaningful
 *     career-spanning sample.
 *   - decade: bucket-sample by year-thirds (early/mid/late) so a rich decade
 *     doesn't collapse to a single year. The 1970s pre-fix behavior surfaced
 *     four 1979 films because pure confidence-DESC then year-DESC can cluster.
 *
 * Heading level:
 *   - default: <h2 class="featured-picks-title"> (panel is a top-level section)
 *   - headingLevel: 'h3': <h3 class="featured-picks-title featured-picks-title--nested">
 *     (panel is nested under an outer "Context" H2 — used by decade pages)
 */
function renderEntityHighlights({ type, entityFilms, basePath = '../', decade = null, headingLevel = 'h2' }) {
  const candidates = entityFilms
    .filter(f => Array.isArray(f.watchLinks) && f.watchLinks.some(l =>
      l && l.url && l.status === 'Verified'))
    .map(f => ({
      film: f,
      link: f.watchLinks.find(l => l && l.url && l.status === 'Verified'),
      confidence: (f.confidence || '').length,
    }))
    .filter(p => p.confidence >= 4);

  if (candidates.length < 3) return '';

  const isDirector = type === 'director';
  const isDecade = type === 'decade';

  // Pick 4 films. For decades, bucket by year-thirds to guarantee temporal
  // spread across the decade; otherwise fall back to confidence + year.
  let picks;
  if (isDecade && decade != null) {
    const buckets = [
      { from: decade,     to: decade + 2 },  // early third
      { from: decade + 3, to: decade + 6 },  // mid third
      { from: decade + 7, to: decade + 9 },  // late third
    ];
    const remaining = [...candidates];
    const chosen = [];
    const sortByConfThenYear = (a, b) =>
      (b.confidence - a.confidence) || ((b.film.year || 0) - (a.film.year || 0));

    for (const b of buckets) {
      const inBucket = remaining
        .filter(p => p.film.year >= b.from && p.film.year <= b.to)
        .sort(sortByConfThenYear);
      if (inBucket.length > 0) {
        chosen.push(inBucket[0]);
        const idx = remaining.indexOf(inBucket[0]);
        if (idx >= 0) remaining.splice(idx, 1);
      }
    }
    // Fill remaining slots (up to 4) with top-confidence wildcards from
    // anywhere in the decade. Handles thin early/mid/late buckets gracefully.
    remaining.sort(sortByConfThenYear);
    while (chosen.length < 4 && remaining.length > 0) {
      chosen.push(remaining.shift());
    }
    // Display order: chronological — reads as "early → late" so the
    // temporal spread is visually obvious.
    picks = chosen
      .sort((a, b) => (a.film.year || 0) - (b.film.year || 0))
      .slice(0, 4);
  } else {
    picks = [...candidates]
      .sort((a, b) => (b.confidence - a.confidence) || ((b.film.year || 0) - (a.film.year || 0)))
      .slice(0, 4);
  }

  if (picks.length < 3) return '';

  // When this panel is nested under "Decade context" (headingLevel='h3'),
  // the parent H2 already says "Decade …", so the H3 drops the prefix. When
  // standalone (headingLevel='h2'), the heading carries the full label
  // because there's no parent context to inherit from. (Rec #3, 2026-05-03)
  const isNested = headingLevel === 'h3';
  const heading = isDirector ? 'Highlights'
    : isDecade ? (isNested ? 'Highlights' : 'Decade highlights')
    : 'Notable productions';
  const subtitle = isDirector
    ? `${picks.length} highest-confidence films from this director's filmography.`
    : isDecade
      ? `${picks.length} verified-watchable picks spread across the early, mid, and late decade.`
      : `${picks.length} highest-confidence films from this studio's catalog.`;

  // Pick-title heading level steps down from the panel heading. When the
  // panel is H2 (director/studio default) the pick-title is H3. When the
  // panel is H3 (decade nested under "Context" H2) the pick-title is H4.
  // Keeping the hierarchy contiguous matters for screen-reader skim order
  // and for our WCAG 2.4.10 heading-order audit.
  const pickTitleTag = headingLevel === 'h3' ? 'h4' : 'h3';

  const cards = picks.map(({ film, link }) => {
    const title = escapeHtml(film.titleEnglish || film.title || 'Untitled');
    const year = film.year || '';
    const cc = getCountryCode(film.country);
    const platform = escapeHtml(link.platform || '');
    return `<article class="pick-card pick-card--poster">
      <a href="${basePath}${getFilmUrl(film)}" class="pick-poster" tabindex="-1" aria-hidden="true">${posterThumb(film, basePath, { sizes: '84px' })}</a>
      <div class="pick-body">
      <div class="pick-meta"><span class="pick-year">${year}</span><span class="pick-divider">·</span><span class="pick-country">${cc}</span><span class="pick-divider">·</span><span class="pick-platform">${platform}</span></div>
      <${pickTitleTag} class="pick-title"><a href="${basePath}${getFilmUrl(film)}">${title}</a></${pickTitleTag}>
      <a href="${escapeHtml(link.url)}" class="pick-watch-btn" target="_blank" rel="noopener" aria-label="Watch ${title} on ${platform} (opens in new tab)">▶ Watch</a>
      </div>
    </article>`;
  }).join('');

  // Heading-level variant. When nested (h3) we add the modifier class so the
  // visual weight matches H3 conventions elsewhere on the site (smaller type,
  // muted underline). Default h2 keeps the original featured-picks-title look.
  const tag = headingLevel === 'h3' ? 'h3' : 'h2';
  const titleId = headingLevel === 'h3' ? 'decade-picks-title' : 'entity-picks-title';
  const nestedClass = headingLevel === 'h3' ? ' featured-picks-title--nested' : '';
  const sectionNestedClass = headingLevel === 'h3' ? ' featured-picks--nested' : '';

  return `<section class="featured-picks entity-picks${sectionNestedClass}" aria-labelledby="${titleId}">
  <div class="featured-picks-header">
    <${tag} id="${titleId}" class="featured-picks-title${nestedClass}">${heading}</${tag}>
    <p class="featured-picks-subtitle">${subtitle}</p>
  </div>
  <div class="featured-picks-grid">${cards}</div>
</section>`;
}

function generateStudioPage(studio) {
  // Token-exact match (was substring 2026-04-26): the previous
  // `.toLowerCase().includes(studio.name.toLowerCase())` over-collected
  // for any studio whose name was a substring of another (e.g. "Pixar"
  // matching "Pixar Reborn"). Splits the comma-separated studio string,
  // trims, and matches whole tokens. Entity-array path is unchanged
  // (id-based; never had the bug).
  const studioNameLower = studio.name.toLowerCase();
  const studioFilms = films.filter(f =>
    (f.studioEntities && f.studioEntities.some(s => s.id === studio.id)) ||
    filmMatchesStudio(f, studio)
  ).sort((a, b) => (a.year || 0) - (b.year || 0));

  const filmCount = studioFilms.length;
  const yearRange = studioFilms.length > 0 ?
    `${Math.min(...studioFilms.filter(f => f.year).map(f => f.year))}–${Math.max(...studioFilms.filter(f => f.year).map(f => f.year))}` : '';

  const statusText = studio.closed ? `${studio.founded || '?'} – ${studio.closed}` :
    studio.active ? `${studio.founded || '?'} – Present (Active)` :
    studio.founded ? `Founded ${studio.founded}` : '';

  const description = `${studio.name} animation studio from ${studio.country || 'Unknown'}. ${plural(filmCount, 'film')} in the archive.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(studio.name)} — Animation Studio Filmography</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/${getStudioUrl(studio)}">
${FAVICON}
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(studio.name)} — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
${socialTags({ title: `${studio.name} — Global Animation Archive`, description, url: `${SITE_URL}/${getStudioUrl(studio)}`, list: studioFilms })}
${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'studios')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Studios', url: 'studios/index.html' },
  { label: studio.name }
], '../')}
<main class="entity-page studio-page" id="main-content">
  ${(() => {
    // Tagline assembly — country · status · primary technique
    const parts = [];
    if (studio.country) parts.push(countryLink(studio.country));
    if (statusText) parts.push(escapeHtml(statusText));
    if (studio.notableTechniques?.length) parts.push(escapeHtml(studio.notableTechniques[0]));
    return renderEntityHero({ entity: studio, type: 'studio', entityFilms: studioFilms, tagline: parts.join(' &middot; ') });
  })()}

  ${/* Bio prose — editorialized H3 sub-labels (was H4 before; promoted for
        WCAG heading-order compliance and editorial voice). For studios we
        only have `significance` populated; render as "Studio identity". */ ''}
  ${studio.significance ? `<section class="entity-bio" aria-labelledby="entity-bio-heading">
    <h2 id="entity-bio-heading" class="entity-bio-title">About</h2>
    <div class="entity-bio-block"><h3 class="entity-bio-label">Studio identity</h3><p>${escapeHtml(studio.significance)}</p></div>
    ${studio.sourcesNote ? `<p class="entity-sources">Sources: ${escapeHtml(studio.sourcesNote)}</p>` : ''}
  </section>` : ''}

  ${/* Highlights panel — auto-derive 3-4 highest-confidence Verified films
        from this studio's filmography. Same .pick-card idiom as homepage
        and platform pages. */ ''}
  ${renderEntityHighlights({ type: 'studio', entityFilms: studioFilms })}

  ${/* Notable techniques moved here — was buried in old meta-grid. */ ''}
  ${studio.notableTechniques && studio.notableTechniques.length > 0 ? `
  <div class="entity-techniques">
    <h3 class="entity-section-label">Notable techniques</h3>
    <div class="meta-card-tags">${studio.notableTechniques.map(t => techniqueLink(t)).join('')}</div>
  </div>` : ''}

  ${(() => {
    // Get directors who've worked with this studio
    const workedWithDirectors = new Map();
    studioFilms.forEach(film => {
      if (film.directorEntities) {
        film.directorEntities.forEach(d => {
          const director = directorMap.get(d.id);
          if (director && !workedWithDirectors.has(d.id)) {
            workedWithDirectors.set(d.id, { director, count: 0 });
          }
          if (workedWithDirectors.has(d.id)) {
            workedWithDirectors.get(d.id).count++;
          }
        });
      } else if (film.director) {
        splitCredits(film.director).forEach(name => {
          const matchedDirector = resolveDirector(name);
          if (matchedDirector && !workedWithDirectors.has(matchedDirector.id)) {
            workedWithDirectors.set(matchedDirector.id, { director: matchedDirector, count: 0 });
          }
          if (matchedDirector && workedWithDirectors.has(matchedDirector.id)) {
            workedWithDirectors.get(matchedDirector.id).count++;
          }
        });
      }
    });
    const directorsList = [...workedWithDirectors.values()].sort((a, b) => b.count - a.count);
    if (directorsList.length === 0) return '';
    return `
  <section class="entity-collaborators" aria-labelledby="entity-directors-heading">
    <h3 id="entity-directors-heading" class="entity-section-label">Directors at ${escapeHtml(studio.name)}</h3>
    <div class="collaborator-tags">
      ${directorsList.map(({ director, count }) => `<a href="../${getDirectorUrl(director)}" class="collaborator-tag">${escapeHtml(director.name)} <span class="collab-count">(${count})</span></a>`).join('')}
    </div>
  </section>`;
  })()}

  ${studioFilms.length > 0 ? `
  <section class="entity-films-section">
    <h2 class="section-title">Filmography (${plural(filmCount, 'film')})</h2>
    ${entityTableControls(filmCount)}
    <div class="table-wrapper" aria-live="polite" aria-atomic="false">
      <table class="film-table">
        <thead><tr>
          <th scope="col" class="col-year sortable active" data-sort="year" tabindex="0" aria-sort="descending">Year <span class="sort-indicator" aria-hidden="true">▼</span></th>
          <th scope="col" class="sortable" data-sort="title" tabindex="0" aria-sort="none">Title <span class="sort-indicator" aria-hidden="true"></span></th>
          <th scope="col">Director</th>
          <th scope="col" class="col-technique sortable hide-mobile" data-sort="technique" tabindex="0" aria-sort="none">Technique <span class="sort-indicator" aria-hidden="true"></span></th>
          <th scope="col" class="col-runtime hide-mobile">Runtime</th>
          <th scope="col" class="col-confidence hide-mobile">Confidence</th>
          <th scope="col" class="col-watch"><span class="visually-hidden">Watch</span></th>
        </tr></thead>
        <tbody>${generateTableRows(studioFilms, { basePath: '../', omitMeta: 'studio' })}</tbody>
      </table>
    </div>
  </section>
  ${entityTableEnhanceScript(filmCount)}` : `
  <section class="entity-films-section">
    <div class="empty-state">
      <p class="empty-state-message">We have ${escapeHtml(studio.name)} cataloged but no films linked yet.</p>
      <a href="mailto:${CORRECTIONS_EMAIL}?subject=${encodeURIComponent('Filmography for ' + studio.name)}&body=${encodeURIComponent('Hi — I have films to contribute for studio ' + studio.name + ':\n\nFilm 1: \nFilm 2: \n\nThanks!')}" class="empty-state-cta">Help us add their filmography →</a>
    </div>
  </section>`}

  ${/* External links pushed to bottom (post-critique reorder) — escape hatches
        belong AFTER the user has seen the catalog content, not before. */ ''}
  ${(studio.wikipedia || studio.website) ? `
  <section class="entity-links" aria-labelledby="entity-links-heading">
    <h3 id="entity-links-heading" class="entity-section-label">External links</h3>
    <div class="entity-links-row">
      ${studio.wikipedia ? `<a href="${escapeHtml(studio.wikipedia)}" class="entity-link-chip" target="_blank" rel="noopener">Wikipedia &nearr;</a>` : ''}
      ${studio.website ? `<a href="${escapeHtml(studio.website)}" class="entity-link-chip" target="_blank" rel="noopener">Official site &nearr;</a>` : ''}
    </div>
  </section>` : ''}
</main>
${generateFooter('../')}
${/* Round 10 #1: removed generateEntityTableSort() — replaced by entityTableEnhanceScript() emitted inside the section. */ ''}
</body></html>`;
}

function generateStudioIndexPage() {
  // Compute filmography size using both entity relation AND text-token
  // match (same logic as generateStudioPage), then exclude entries with
  // zero films from the index. Keeps the data file untouched but stops
  // the index from advertising entries with no destination content.
  const countCache = new Map();
  const studioFilmCount = (studio) => {
    if (!countCache.has(studio.id)) countCache.set(studio.id, films.filter(f => filmMatchesStudio(f, studio)).length);
    return countCache.get(studio.id);
  };
  const livingStudios = studios.filter(s => studioFilmCount(s) > 0);
  const sortedStudios = [...livingStudios].sort((a, b) => studioFilmCount(b) - studioFilmCount(a));

  const description = `Browse ${livingStudios.length} animation studios from around the world in the Global Animation Archive.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Studios — Global Animation Archive</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/studios/">
${FAVICON}
<meta property="og:type" content="website">
<meta property="og:title" content="Studios — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
${socialTags({ title: 'Studios — Global Animation Archive', description, url: `${SITE_URL}/studios/` })}
${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'studios')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Studios' }
], '../')}
<main class="entity-index studios-index" id="main-content">
  <div class="entity-index-header">
    <h1>Studios</h1>
    <p class="entity-index-subtitle">Browse ${studios.length} animation studios from around the world</p>
  </div>

  ${/* Round 12 #3: Top-10 most-prolific studios. sortedStudios already sorted by film count desc. */ ''}
  ${entityIndexTopChips(
    sortedStudios.map(s => ({ name: s.name, slug: s.id, _filmCount: films.filter(f => f.studioEntities?.some(se => se.id === s.id)).length, _id: s.id })),
    s => `${slugify(s.name)}-${s._id.slice(0,8)}.html`,
    s => s._filmCount,
    { label: 'Most prolific' }
  )}

  ${/* Round 12 #1: search filters .entity-card by name. */ ''}
  ${entityIndexControls(livingStudios.length, 'studios')}

  ${(() => {
    // A–Z sections with a sticky letter bar (site audit #14); the biggest
    // studios stay one click away as a link row (links, not cards, so the
    // index search doesn't list them twice).
    const card = studio => {
      const filmCount = films.filter(f => f.studioEntities?.some(s => s.id === studio.id)).length;
      return `<a href="${slugify(studio.name)}-${studio.id.slice(0,8)}.html" class="entity-card">
      <div class="entity-card-info">
        <h2 class="entity-card-name">${escapeHtml(studio.name)}</h2>
        <div class="entity-card-meta">
          ${studio.country ? `<span class="entity-card-country">${escapeHtml(studio.country)}</span>` : ''}
          <span class="entity-card-count">${plural(filmCount, 'film')}</span>
        </div>
        ${studio.founded ? `<div class="entity-card-dates">${studio.founded}${studio.closed ? `–${studio.closed}` : studio.active ? '–Present' : ''}</div>` : ''}
      </div>
    </a>`;
    };
    const top = sortedStudios.slice(0, 12).map(st => `<a href="${slugify(st.name)}-${st.id.slice(0,8)}.html" class="stat-tag">${escapeHtml(st.name)} <span class="stat-tag-count">(${studioFilmCount(st)})</span></a>`).join('');
    const byLetter = {};
    for (const st of [...sortedStudios].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))) {
      const ch = st.name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').charAt(0).toUpperCase();
      const letter = /[A-Z]/.test(ch) ? ch : '#';
      (byLetter[letter] = byLetter[letter] || []).push(st);
    }
    const letters = Object.keys(byLetter).sort((a, b) => a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b));
    return `<div class="studio-top-row"><span class="studio-top-label">Most films:</span> ${top}</div>
  <nav class="directors-alphabet" aria-label="Jump to letter">${letters.map(l => `<a href="#letter-${l}" class="alphabet-link">${l}</a>`).join('')}</nav>
  ${letters.map(l => `<section class="directors-letter-section" id="letter-${l}"><h2 class="letter-heading">${l}</h2><div class="entity-grid">
    ${byLetter[l].map(card).join('\n    ')}
  </div></section>`).join('\n  ')}`;
  })()}
  </div>
</main>
${generateFooter('../')}
${entityIndexEnhanceScript(livingStudios.length, 'studios')}
</body></html>`;
}

function generateStudioPages() {
  if (studios.length === 0) {
    console.log('  ⚠ No studios data, skipping studio pages');
    return { count: 0 };
  }

  // BUILD_SKIP_FILMS=1 also short-circuits the studio detail-page loop
  // (~700 studios × per-page generation). See build() comment.
  if (process.env.BUILD_SKIP_FILMS === '1') {
    console.log('  ⊘ BUILD_SKIP_FILMS=1 — skipping studio detail-page loop');
    return { count: 0 };
  }

  mkdirSync('./dist/studios', { recursive: true });

  // Filter out orphan studios (zero films via entity relation OR
  // text-token name match). 91 studios in the current data are speculative
  // curator additions — outsourcing houses, VFX studios, etc. — that
  // aren't credited in any film.studio yet. Same fix pattern as
  // generateDirectorDetailPages.
  // Single-pass precompute (see generateDirectorDetailPages): O(1) orphan
  // check per studio instead of O(studios × films).
  const linkedStudioIds = new Set();
  const linkedStudioNames = new Set();
  for (const f of films) {
    if (f.studioEntities) {
      for (const se of f.studioEntities) {
        if (se && se.id) linkedStudioIds.add(se.id);
      }
    }
    if (f.studio) {
      for (const id of filmTextStudioIds(f)) linkedStudioIds.add(id);
    }
  }
  const isOrphanStudio = (studio) =>
    !linkedStudioIds.has(studio.id) &&
    !linkedStudioNames.has(studio.name.toLowerCase());

  let count = 0;
  let skipped = 0;
  for (const studio of studios) {
    if (isOrphanStudio(studio)) { skipped++; continue; }
    const filename = `${slugify(studio.name)}-${studio.id.slice(0,8)}.html`;
    writeFileSync(`./dist/studios/${filename}`, generateStudioPage(studio));
    count++;
  }
  if (skipped > 0) console.log(`     ↳ ${skipped} orphan studio entries skipped (zero-film stubs)`);

  writeFileSync('./dist/studios/index.html', generateStudioIndexPage());
  return { count };
}

// ===================== DIRECTOR DETAIL PAGES =====================
function generateDirectorDetailPage(director) {
  // Token-exact match (was substring 2026-04-26): the previous
  // `.toLowerCase().includes(director.name.toLowerCase())` was a silent
  // bug for common surnames. "Lee" matched every film with any "Lee" in
  // the director string (Spike Lee, Bruce Lee, Lee Unkrich, etc).
  // Splits comma-separated director names and matches whole tokens.
  const directorNameLower = director.name.toLowerCase();
  const directorFilms = films.filter(f =>
    (f.directorEntities && f.directorEntities.some(d => d.id === director.id)) ||
    (f.director && filmTextDirectorIds(f).has(director.id)) ||
    (f.director && splitCredits(f.director).some(n => n.toLowerCase() === directorNameLower))
  ).sort((a, b) => (a.year || 0) - (b.year || 0));

  const filmCount = directorFilms.length;
  // For living directors, "Born 1934" reads warmer than "1934 – Present"
  // (which implies measuring against a future death year).
  const lifespan = director.birthYear
    ? (director.deathYear ? `${director.birthYear} – ${director.deathYear}` : `Born ${director.birthYear}`)
    : '';

  const nationalities = Array.isArray(director.nationality) ? director.nationality.join(', ') : (director.nationality || '');
  const description = `${director.name}${director.nativeName ? ` (${director.nativeName})` : ''} — ${nationalities ? nationalities + ' ' : ''}animator and director. ${plural(filmCount, 'film')} in the archive.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(director.name)} — Animated Films & Filmography</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/${getDirectorUrl(director)}">
${FAVICON}
<meta property="og:type" content="profile">
<meta property="og:title" content="${escapeHtml(director.name)} — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
${socialTags({ title: `${director.name} — Global Animation Archive`, description, url: `${SITE_URL}/${getDirectorUrl(director)}`, list: directorFilms })}
${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'directors')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Directors', url: 'directors/index.html' },
  { label: director.name }
], '../')}
<main class="entity-page director-page" id="main-content">
  ${(() => {
    // Tagline assembly: lifespan · nationality · primary technique
    const parts = [];
    if (lifespan) parts.push(escapeHtml(lifespan));
    const natList = (Array.isArray(director.nationality) ? director.nationality : [director.nationality]).filter(Boolean);
    if (natList.length) {
      parts.push([...new Set(natList.map(normCountry))].map(n => countryLink(n)).join(', '));
    }
    if (director.primaryTechnique) parts.push(escapeHtml(director.primaryTechnique));
    return renderEntityHero({ entity: director, type: 'director', entityFilms: directorFilms, tagline: parts.join(' &middot; ') });
  })()}

  ${/* Bio prose — editorialized H3 sub-labels. Was H4 before (broken hierarchy
        H1→H4) and used Notion field labels verbatim. Now H3 with editorial
        sub-headings that read as commentary, not data labels. */ ''}
  ${(director.bio || director.significance || director.signatureStyle) ? `
  <section class="entity-bio" aria-labelledby="entity-bio-heading">
    <h2 id="entity-bio-heading" class="entity-bio-title">About</h2>
    ${director.bio ? `<div class="entity-bio-block"><h3 class="entity-bio-label">Biography</h3><p>${escapeHtml(director.bio)}</p></div>` : ''}
    ${director.significance ? `<div class="entity-bio-block"><h3 class="entity-bio-label">Why they matter</h3><p>${escapeHtml(director.significance)}</p></div>` : ''}
    ${director.signatureStyle ? `<div class="entity-bio-block"><h3 class="entity-bio-label">How you'd recognize the work</h3><p>${escapeHtml(director.signatureStyle)}</p></div>` : ''}
    ${director.sourcesNote ? `<p class="entity-sources">Sources: ${escapeHtml(director.sourcesNote)}</p>` : ''}
  </section>` : ''}

  ${/* Highlights — auto-derive 3-4 highest-confidence Verified films from
        this director's filmography. Tells the user "of N films, watch these
        first." Skipped for directors with <3 such films. */ ''}
  ${renderEntityHighlights({ type: 'director', entityFilms: directorFilms })}

  ${(() => {
    // Studios this director has worked with — moved up (was below Awards).
    // The studio network is editorially more revealing than the awards list
    // for most directors.
    const workedWithStudios = new Map();
    directorFilms.forEach(film => {
      if (film.studioEntities) {
        film.studioEntities.forEach(s => {
          const studio = studioMap.get(s.id);
          if (studio && !workedWithStudios.has(s.id)) {
            workedWithStudios.set(s.id, { studio, count: 0 });
          }
          if (workedWithStudios.has(s.id)) {
            workedWithStudios.get(s.id).count++;
          }
        });
      } else if (film.studio) {
        for (const { studio: matchedStudio } of studioCredits(film)) {
          if (!matchedStudio) continue;
          if (!workedWithStudios.has(matchedStudio.id)) workedWithStudios.set(matchedStudio.id, { studio: matchedStudio, count: 0 });
          workedWithStudios.get(matchedStudio.id).count++;
        }
      }
    });
    const studiosList = [...workedWithStudios.values()].sort((a, b) => b.count - a.count);
    if (studiosList.length === 0) return '';
    return `
  <section class="entity-collaborators" aria-labelledby="entity-studios-heading">
    <h3 id="entity-studios-heading" class="entity-section-label">Studios collaborated with</h3>
    <div class="collaborator-tags">
      ${studiosList.map(({ studio, count }) => `<a href="../${getStudioUrl(studio)}" class="collaborator-tag">${escapeHtml(studio.name)} <span class="collab-count">(${count})</span></a>`).join('')}
    </div>
  </section>`;
  })()}

  ${directorFilms.length > 0 ? `
  <section class="entity-films-section">
    <h2 class="section-title">Filmography (${plural(filmCount, 'film')})</h2>
    ${entityTableControls(filmCount)}
    <div class="table-wrapper" aria-live="polite" aria-atomic="false">
      <table class="film-table">
        <thead><tr>
          <th scope="col" class="col-year sortable active" data-sort="year" tabindex="0" aria-sort="descending">Year <span class="sort-indicator" aria-hidden="true">▼</span></th>
          <th scope="col" class="sortable" data-sort="title" tabindex="0" aria-sort="none">Title <span class="sort-indicator" aria-hidden="true"></span></th>
          <th scope="col">Studio</th>
          <th scope="col" class="col-technique sortable hide-mobile" data-sort="technique" tabindex="0" aria-sort="none">Technique <span class="sort-indicator" aria-hidden="true"></span></th>
          <th scope="col" class="col-runtime hide-mobile">Runtime</th>
          <th scope="col" class="col-confidence hide-mobile">Confidence</th>
          <th scope="col" class="col-watch"><span class="visually-hidden">Watch</span></th>
        </tr></thead>
        <tbody>${generateTableRows(directorFilms, { basePath: '../', omitMeta: 'director' })}</tbody>
      </table>
    </div>
  </section>
  ${entityTableEnhanceScript(filmCount)}` : `
  <section class="entity-films-section">
    <div class="empty-state">
      <p class="empty-state-message">We have ${escapeHtml(director.name)} cataloged but no films linked yet.</p>
      <a href="mailto:${CORRECTIONS_EMAIL}?subject=${encodeURIComponent('Filmography for ' + director.name)}&body=${encodeURIComponent('Hi — I have films to contribute for director ' + director.name + ':\n\nFilm 1: \nFilm 2: \n\nThanks!')}" class="empty-state-cta">Help us add their filmography →</a>
    </div>
  </section>`}

  ${/* Awards + External links pushed below the filmography (post-critique
        reorder). Encyclopedic completeness lives at the bottom; the user
        gets bio prose → highlights → studios → filmography first. */ ''}
  ${director.awards ? `<section class="entity-awards" aria-labelledby="entity-awards-heading">
    <h3 id="entity-awards-heading" class="entity-section-label">Awards</h3>
    <p>${escapeHtml(director.awards)}</p>
  </section>` : ''}
  ${(director.wikipedia || director.imdb) ? `
  <section class="entity-links" aria-labelledby="entity-links-heading">
    <h3 id="entity-links-heading" class="entity-section-label">External links</h3>
    <div class="entity-links-row">
      ${director.wikipedia ? `<a href="${escapeHtml(director.wikipedia)}" class="entity-link-chip" target="_blank" rel="noopener">Wikipedia &nearr;</a>` : ''}
      ${director.imdb ? `<a href="${escapeHtml(director.imdb)}" class="entity-link-chip" target="_blank" rel="noopener">IMDb &nearr;</a>` : ''}
    </div>
  </section>` : ''}
</main>
${generateFooter('../')}
${/* Round 10 #1: removed generateEntityTableSort() — replaced by entityTableEnhanceScript() emitted inside the section. */ ''}
</body></html>`;
}

function generateDirectorDetailPages() {
  if (directorsData.length === 0) {
    console.log('  ⚠ No directors data from Notion, using legacy director index only');
    return { count: 0, legacyOnly: true };
  }

  // Same short-circuit as the film-page loop — skip the 1,600-director
  // detail-page loop when BUILD_SKIP_FILMS=1. Existing dist/directors/
  // pages from a prior full build remain in place. See build() comment.
  if (process.env.BUILD_SKIP_FILMS === '1') {
    console.log('  ⊘ BUILD_SKIP_FILMS=1 — skipping director detail-page loop');
    return { count: 0, legacyOnly: false };
  }

  // Skip director entries with 0 films linked. These are speculative
  // curator additions that haven't been connected to a film yet (via
  // either entity relation or text-token name match in film.director).
  // Generating detail pages for them produces empty stubs that dilute
  // the index and harm credibility. Data stays in directors.json so the
  // curator can reconnect later when films get added.
  // Precompute the set of directors linked to at least one film in a
  // single pass over films, so the orphan check below is O(1) per director
  // instead of O(films). Was O(directors × films) ≈ 2.7M iterations (plus
  // per-film string splitting) on a full build — a major slow-build cause.
  const linkedDirectorIds = new Set();
  const linkedDirectorNames = new Set();
  for (const f of films) {
    if (f.directorEntities) {
      for (const de of f.directorEntities) {
        if (de && de.id) linkedDirectorIds.add(de.id);
      }
    }
    if (f.director) {
      for (const name of splitCredits(f.director)) {
        linkedDirectorNames.add(name.toLowerCase());
        const d = resolveDirector(name);
        if (d) linkedDirectorIds.add(d.id);
      }
    }
  }
  const isOrphanDirector = (director) =>
    !linkedDirectorIds.has(director.id) &&
    !linkedDirectorNames.has(director.name.toLowerCase());

  let count = 0;
  let skipped = 0;
  for (const director of directorsData) {
    if (isOrphanDirector(director)) { skipped++; continue; }
    const filename = `${slugify(director.name)}-${director.id.slice(0,8)}.html`;
    writeFileSync(`./dist/directors/${filename}`, generateDirectorDetailPage(director));
    count++;
  }
  if (skipped > 0) console.log(`     ↳ ${skipped} orphan director entries skipped (zero-film stubs)`);

  return { count };
}

// ===================== SERIES PAGES =====================
function generateSeriesPage(series) {
  // Get films for this series
  const seriesFilms = films.filter(f =>
    f.seriesEntities && f.seriesEntities.some(s => s.id === series.id)
  ).sort((a, b) => (a.year || 0) - (b.year || 0));

  const filmCount = seriesFilms.length;
  const typeLabel = series.type || 'Series';

  // Get studio info
  let studioInfo = '';
  if (series.studioRelation && series.studioRelation.length > 0) {
    const studio = studioMap.get(series.studioRelation[0]);
    if (studio) {
      studioInfo = `<a href="../${getStudioUrl(studio)}">${escapeHtml(studio.name)}</a>`;
    }
  }

  const description = `${series.name} — ${typeLabel}. ${series.description ? series.description.substring(0, 150) : `${plural(filmCount, 'film')} in the archive.`}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(series.name)} — Animated Series & Films</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/${getSeriesUrl(series)}">
${FAVICON}
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(series.name)} — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
${socialTags({ title: `${series.name} — Global Animation Archive`, description, url: `${SITE_URL}/${getSeriesUrl(series)}`, list: seriesFilms })}
${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'series')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Series', url: 'series/index.html' },
  { label: series.name }
], '../')}
<main class="entity-page series-page" id="main-content">
  ${facetHero({
    typeHtml: `${escapeHtml(typeLabel)}${series.country ? ` &middot; ${countryLink(series.country)}` : ''}`,
    name: series.name,
    tagline: series.yearsActive ? `Years active: ${series.yearsActive}` : '',
    intro: series.description || '',
    list: seriesFilms,
    // "10 of 15 entries catalogued": the franchise has 15 entries, 10 of them are in the archive.
    countLabel: series.totalEntries && series.totalEntries > filmCount ? `of ${series.totalEntries} entries catalogued` : `${filmCount === 1 ? 'entry' : 'entries'} in the archive`,
  })}
  ${facetStatsRow(seriesFilms, [
    ...(studioInfo ? [{ label: 'Studio', html: studioInfo }] : []),
    { label: 'Techniques', cloud: countsOf(seriesFilms, f => f.technique).slice(0, 5).map(([t, n]) => ({ text: t, count: n, href: `../techniques/${slugify(t)}.html` })) },
  ].filter(c => !c.cloud || c.cloud.length))}
  ${facetDecadeHistogram(seriesFilms)}

  ${series.watchOrder ? `
  <div class="entity-watch-order">
    <h3>Watch Order</h3>
    <div class="watch-order-content">${formatWatchOrder(series.watchOrder)}</div>
  </div>` : ''}

  ${seriesFilms.length > 0 ? `
  <section class="entity-films-section">
    <h2 class="section-title">Films in this ${escapeHtml(typeLabel)} (${filmCount})</h2>
    <div class="table-wrapper">
      <table class="film-table">
        <thead><tr>
          <th scope="col" class="col-year sortable active" data-col="year" tabindex="0" aria-sort="ascending">Year <span class="sort-indicator" aria-hidden="true">▲</span></th>
          <th scope="col" class="sortable" data-col="title" tabindex="0" aria-sort="none">Title <span class="sort-indicator" aria-hidden="true">⇅</span></th>
          <th scope="col">Director</th>
          <th scope="col" class="col-technique hide-mobile">Technique</th>
          <th scope="col" class="col-watch"><span class="visually-hidden">Watch</span></th>
        </tr></thead>
        <tbody>${seriesFilms.map(film => `
          <tr>
            <td><div class="table-year">${film.year || '—'}</div><div class="table-country">${getCountryCode(film.country)}</div></td>
            <td><a href="../${getFilmUrl(film)}" class="table-title">${escapeHtml(film.titleEnglish) || 'Untitled'}</a></td>
            <td class="table-meta">${getDirectorLink(film, '../') || '—'}</td>
            <td class="table-technique hide-mobile">${escapeHtml(film.technique?.[0]) || '—'}</td>
            <td class="watch-cell">${renderWatchCell(film, { compact: true })}</td>
          </tr>`).join('')}</tbody>
      </table>
    </div>
  </section>` : ''}
</main>
${generateFooter('../')}
${seriesFilms.length > 0 ? generateEntityTableSort() : ''}
</body></html>`;
}

function generateSeriesIndexPage() {
  const sortedSeries = [...seriesData].sort((a, b) => a.name.localeCompare(b.name));
  const description = `Browse ${seriesData.length} animation series, franchises, and shared universes in the Global Animation Archive.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Series & Universes — Global Animation Archive</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${SITE_URL}/series/">
${FAVICON}
<meta property="og:type" content="website">
<meta property="og:title" content="Series & Universes — Global Animation Archive">
<meta property="og:description" content="${escapeHtml(description)}">
${socialTags({ title: 'Series & Universes — Global Animation Archive', description, url: `${SITE_URL}/series/` })}
${fontHead('../')}
<link rel="stylesheet" href="../${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="../index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title"><a href="../index.html" class="masthead-home">Global Animation Archive</a></p></div>
</header>
${siteNav('../', 'series')}
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Series' }
], '../')}
<main class="entity-index series-index" id="main-content">
  <div class="entity-index-header">
    <h1>Series & Universes</h1>
    <p class="entity-index-subtitle">Browse ${seriesData.length} animation series, franchises, and shared universes</p>
  </div>
  <div class="entity-grid">
    ${sortedSeries.map(series => {
      const filmCount = films.filter(f => f.seriesEntities?.some(s => s.id === series.id)).length;
      return `<a href="${slugify(series.name)}-${series.id.slice(0,8)}.html" class="entity-card">
      <div class="entity-card-info">
        <span class="entity-type-badge small">${escapeHtml(series.type || 'Series')}</span>
        <h2 class="entity-card-name">${escapeHtml(series.name)}</h2>
        <div class="entity-card-meta">
          ${series.country ? `<span class="entity-card-country">${escapeHtml(series.country)}</span>` : ''}
          <span class="entity-card-count">${plural(filmCount, 'film')}</span>
        </div>
      </div>
    </a>`;
    }).join('\n    ')}
  </div>
</main>
${generateFooter('../')}
</body></html>`;
}

function generateSeriesPages() {
  if (seriesData.length === 0) {
    console.log('  ⚠ No series data, skipping series pages');
    return { count: 0 };
  }

  mkdirSync('./dist/series', { recursive: true });

  let count = 0;
  for (const series of seriesData) {
    const filename = `${slugify(series.name)}-${series.id.slice(0,8)}.html`;
    writeFileSync(`./dist/series/${filename}`, generateSeriesPage(series));
    count++;
  }

  writeFileSync('./dist/series/index.html', generateSeriesIndexPage());
  return { count };
}

// ===================== GENRE PAGES =====================
// Migrated to generic facet builder (scripts/lib/facet-builder.js) in Batch C.
function generateGenrePages() {
  const { count, valuesWithFilms } = generateTagFacetPages({
    name: 'Genre',
    slug: 'genres',
    label: 'Genres',
    extract: (film) => film.genres || [],
    films,
    // Preserve pre-refactor wording exactly
    detailTitle: (value) => `${value} Films — Global Animation Archive`,
    indexSubtitle: (sorted) => `Browse ${sorted.length} animation genres`,
    describeIndex: (sorted, total) =>
      `Browse ${sorted.length} animation genres from around the world. ${total} films categorized in the Global Animation Archive.`,
    deps: {
      slugify, escapeHtml, generateTableRows, generateBreadcrumb, generateFooter, posterStrip,
      SITE_URL, FAVICON, BUILD_DATE, FONT_HEAD: fontHead('../'), CSS_HREF: ASSET_URLS.css,
      writeFileSync, mkdirSync,
      entityIndexControls, entityIndexEnhanceScript, entityIndexTopChips,
    },
  });
  return { count, genresWithFilms: valuesWithFilms };
}

// ===================== KEYWORD PAGES =====================
// Migrated to generic facet builder (scripts/lib/facet-builder.js) in Batch C.
// Keyword distributions are flatter than Genre, so uses tighter size thresholds.
function generateKeywordPages() {
  const { count, valuesWithFilms } = generateTagFacetPages({
    name: 'Keyword',
    slug: 'keywords',
    label: 'Keywords',
    extract: (film) => film.keywords || [],
    films,
    sizeThresholds: [
      { min: 51, size: 'xl' },
      { min: 26, size: 'lg' },
      { min: 11, size: 'md' },
      { min: 6,  size: 'sm' },
      { min: 0,  size: 'xs' },
    ],
    indexHeading: 'Keywords & Themes',
    indexSubtitle: (sorted) => `Browse ${sorted.length} keywords and themes`,
    describe: (value, sorted) =>
      `Explore ${sorted.length} animated films tagged with "${value}" in the Global Animation Archive.`,
    describeIndex: (sorted, total) =>
      `Browse ${sorted.length} animation keywords and themes. ${total} films tagged in the Global Animation Archive.`,
    deps: {
      slugify, escapeHtml, generateTableRows, generateBreadcrumb, generateFooter, posterStrip,
      SITE_URL, FAVICON, BUILD_DATE, FONT_HEAD: fontHead('../'), CSS_HREF: ASSET_URLS.css,
      writeFileSync, mkdirSync,
      entityIndexControls, entityIndexEnhanceScript, entityIndexTopChips,
    },
  });
  return { count, keywordsWithFilms: valuesWithFilms };
}

// ===================== PLATFORM PAGES =====================
// Batch B: watch-link platform facet — enables "What can I watch on Netflix?"
// filtering. Extracts unique, reachable platforms from each film's embedded
// watchLinks (skipping Dead entries and entries with empty URLs).
function generatePlatformPages() {
  const { count, valuesWithFilms } = generateTagFacetPages({
    name: 'Platform',
    slug: 'platforms',
    label: 'Streaming Platforms',
    extract: (film) => {
      const links = Array.isArray(film.watchLinks) ? film.watchLinks : [];
      const set = new Set();
      for (const l of links) {
        if (!l || !l.platform) continue;
        // Use the partitioned status helpers so a platform appears in the
        // facet only when at least one of its links is actually surfaced
        // to users (Watchable or Gated). Hidden statuses — Broken, Dead
        // (legacy), Unavailable, Redirect (legacy) — would otherwise
        // populate platform pages with films that show no working link.
        if (!isVisible(l)) continue;
        set.add(l.platform);
      }
      return [...set];
    },
    films,
    // Platform distribution is skewed — YouTube dominates, long tail of niche sources.
    sizeThresholds: [
      { min: 300, size: 'xl' },
      { min: 100, size: 'lg' },
      { min: 40,  size: 'md' },
      { min: 15,  size: 'sm' },
      { min: 0,   size: 'xs' },
    ],
    detailTitle: (value, sorted) => {
      const meta = platformMeta.platforms[value];
      // SEO-target: "free animated films on Internet Archive — Global Animation Archive"
      // Tier prefix in the title so search results lead with the cost answer.
      const prefix = meta?.tier === 'free' ? 'Free animated films'
                  : meta?.tier === 'paid' ? 'Animated films'
                  : 'Animated films';
      return `${prefix} on ${value} (${sorted.length}) — Global Animation Archive`;
    },
    describe: (value, sorted) => {
      const meta = platformMeta.platforms[value];
      const tag = meta?.tagline ? ` ${meta.tagline}.` : '';
      return `${sorted.length} animated films you can watch on ${value} — verified entries from the Global Animation Archive.${tag}`;
    },
    detailOgDescription: (value, sorted) => {
      const meta = platformMeta.platforms[value];
      if (meta?.intro) return meta.intro.length > 280 ? meta.intro.slice(0, 277) + '...' : meta.intro;
      return `${sorted.length} animated films you can watch on ${value} — verified entries from the Global Animation Archive.`;
    },
    detailHero: (value, sorted) => {
      // Unified hero: combines what was three separate components (tag-header,
      // tag-badges, platform-intro). Single newspaper-masthead block — H1 with
      // badges inline, film count as corner stat, intro flowing as a lede,
      // outbound link at the bottom rule. Replaces the default tag-header.
      const meta = platformMeta.platforms[value];
      const tierLabel = meta?.tier
        ? ({ free: 'Free', paid: 'Paid', mixed: 'Mixed', library: 'Library' }[meta.tier] || meta.tier)
        : null;
      const regionLabel = meta?.region
        ? (meta.region === 'global'
            ? 'Global'
            : ({ US: 'US-only', EU: 'EU-only', JP: 'Japan-only', CN: 'China-only',
                 KR: 'Korea-only', RU: 'Russia-only', MENA: 'MENA-only', library: 'Library card' }[meta.region] || meta.region))
        : null;
      const tierBadge = tierLabel
        ? `<span class="tag-badge tag-badge--tier-${meta.tier}">${escapeHtml(tierLabel)}</span>`
        : '';
      const regionBadge = regionLabel
        ? `<span class="tag-badge tag-badge--region">${escapeHtml(regionLabel)}</span>`
        : '';
      const linkOut = meta?.url
        ? `<a href="${escapeHtml(meta.url)}" target="_blank" rel="noopener" class="facet-hero-link">${escapeHtml(meta.url.replace(/^https?:\/\//, '').replace(/\/$/, ''))} &nearr;</a>`
        : '';
      const intro = meta?.intro
        ? `<p class="facet-hero-lede">${escapeHtml(meta.intro)}</p>`
        : '';
      const tagline = meta?.tagline ? `<p class="facet-hero-tagline">${escapeHtml(meta.tagline)}</p>` : '';
      return `<section class="facet-hero facet-hero--platform">
  <div class="facet-hero-top">
    <div class="facet-hero-identity">
      <span class="facet-hero-type">Streaming Platform</span>
      <h1 class="facet-hero-name">${escapeHtml(value)}</h1>
      ${(tierBadge || regionBadge) ? `<div class="facet-hero-badges">${tierBadge}${regionBadge}</div>` : ''}
      ${tagline}
    </div>
    <div class="facet-hero-stat">
      <span class="${facetStatClass(sorted.length, 'facet-hero-stat-value')}">${sorted.length}</span>
      <span class="facet-hero-stat-label">${sorted.length === 1 ? 'film catalogued' : 'films catalogued'}</span>
    </div>
  </div>
  ${intro}
  ${linkOut ? `<div class="facet-hero-meta">${linkOut}</div>` : ''}
  ${posterStrip(sorted)}
</section>`;
    },
    detailCuratorPicks: (value, sorted) => {
      // For platforms with ≥30 films catalogued, surface 3-4 highest-confidence
      // Verified picks as a discovery anchor. Mirrors the homepage Featured
      // Picks pattern. Skipped for smaller platforms — picking 3 from 5 doesn't
      // earn its space.
      if (sorted.length < 30) return '';
      const verifiedHere = sorted
        .filter(f => Array.isArray(f.watchLinks) && f.watchLinks.some(l =>
          l && l.url && l.platform === value && l.status === 'Verified'))
        .map(f => ({
          film: f,
          link: f.watchLinks.find(l => l && l.url && l.platform === value && l.status === 'Verified'),
          confidence: (f.confidence || '').length,
        }))
        .filter(p => p.confidence >= 4)
        .sort((a, b) => {
          if (b.confidence !== a.confidence) return b.confidence - a.confidence;
          return (b.film.year || 0) - (a.film.year || 0);
        })
        .slice(0, 4);
      if (verifiedHere.length < 3) return '';
      const cards = verifiedHere.map(({ film, link }) => {
        const title = escapeHtml(film.titleEnglish || film.title || 'Untitled');
        const year = film.year || '';
        const cc = getCountryCode(film.country);
        const director = film.director ? escapeHtml(splitCredits(film.director)[0] || '') : '';
        return `<article class="pick-card">
          <div class="pick-meta"><span class="pick-year">${year}</span><span class="pick-divider">·</span><span class="pick-country">${cc}</span><span class="pick-divider">·</span><span class="pick-platform">★ ${'★'.repeat((film.confidence || '').length - 1)}</span></div>
          <h3 class="pick-title"><a href="../${getFilmUrl(film)}">${title}</a></h3>
          ${director ? `<div class="pick-credit">${director}</div>` : ''}
          <a href="${escapeHtml(link.url)}" class="pick-watch-btn" target="_blank" rel="noopener" aria-label="Watch ${title} on ${escapeHtml(value)} (opens in new tab)">▶ Watch</a>
        </article>`;
      }).join('');
      return `<section class="featured-picks platform-picks" aria-labelledby="platform-picks-title">
  <div class="featured-picks-header">
    <h2 id="platform-picks-title" class="featured-picks-title">Curator's picks on <em>${escapeHtml(value)}</em></h2>
    <p class="featured-picks-subtitle">${verifiedHere.length} highest-confidence films from this platform's verified catalog.</p>
  </div>
  <div class="featured-picks-grid">${cards}</div>
</section>`;
    },
    detailJsonLd: (value, sorted) => {
      const meta = platformMeta.platforms[value];
      const totalRuntime = sorted.reduce((acc, f) => acc + (parseInt(f.runtime) || 0), 0);
      return JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: `Animated films on ${value}`,
        description: meta?.intro || `${sorted.length} animated films available on ${value}.`,
        url: `${SITE_URL}/platforms/${slugify(value)}.html`,
        about: { '@type': 'Service', name: value, ...(meta?.url ? { url: meta.url } : {}) },
        numberOfItems: sorted.length,
        isPartOf: { '@type': 'CollectionPage', name: 'Global Animation Archive', url: SITE_URL },
      });
    },
    indexHeading: 'Streaming Platforms',
    indexSubtitle: () => 'Where to watch world animation — sorted by catalog size.',
    describeIndex: (sorted, total) =>
      `Browse ${sorted.length} streaming platforms. ${total} animated films with verified watch links in the Global Animation Archive.`,
    deps: {
      slugify, escapeHtml, generateTableRows, generateBreadcrumb, generateFooter, posterStrip,
      SITE_URL, FAVICON, BUILD_DATE, FONT_HEAD: fontHead('../'), CSS_HREF: ASSET_URLS.css,
      writeFileSync, mkdirSync,
      // Rec #2 (2026-05-03): pass the search/chips helpers so the
      // tag-cloud index gets the same affordances as country/director
      // indexes. Without these the index degrades to plain tag cloud.
      entityIndexControls, entityIndexEnhanceScript, entityIndexTopChips,
    },
  });
  return { count, platformsWithFilms: valuesWithFilms };
}

/**
 * RSS 2.0 feed of the most recently added films.
 *
 * pubDate uses film.dateAdded (Notion's "Date Added" timestamp), so the
 * feed reflects when an entry entered the catalog rather than when the
 * film was made — which is what subscribers actually want to follow.
 *
 * Item count capped at 30: enough to fill a feed reader, small enough
 * to keep the file under 50KB even with full descriptions. Tune via
 * RSS_ITEM_COUNT if you need a longer scroll-back window.
 */
function generateRssFeed() {
  const RSS_ITEM_COUNT = 30;
  const FEED_URL = `${SITE_URL}/feed.xml`;
  const xmlEscape = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const sorted = films
    .filter(f => f.dateAdded)
    .sort((a, b) => (b.dateAdded || '').localeCompare(a.dateAdded || ''))
    .slice(0, RSS_ITEM_COUNT);

  const lastBuildDate = sorted.length > 0
    ? new Date(sorted[0].dateAdded).toUTCString()
    : new Date().toUTCString();

  const items = sorted.map(film => {
    const url = `${SITE_URL}/${getFilmUrl(film)}`;
    const title = film.titleEnglish || film.title || 'Untitled';
    const meta = [
      film.year && `${film.year}`,
      film.country,
      film.director,
      film.technique?.[0],
    ].filter(Boolean).join(' · ');
    const synopsis = film.synopsis
      ? (film.synopsis.length > 320 ? film.synopsis.slice(0, 317) + '…' : film.synopsis)
      : '';
    const description = `<p><strong>${xmlEscape(meta)}</strong></p>${synopsis ? `<p>${xmlEscape(synopsis)}</p>` : ''}<p><a href="${xmlEscape(url)}">View in archive</a></p>`;
    const pubDate = new Date(film.dateAdded).toUTCString();
    return `    <item>
      <title>${xmlEscape(title)}${film.year ? ` (${film.year})` : ''}</title>
      <link>${xmlEscape(url)}</link>
      <guid isPermaLink="true">${xmlEscape(url)}</guid>
      <pubDate>${pubDate}</pubDate>
      ${film.country ? `<category>${xmlEscape(film.country)}</category>` : ''}
      ${(film.technique || []).map(t => `<category>${xmlEscape(t)}</category>`).join('\n      ')}
      <description>${xmlEscape(description)}</description>
    </item>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Global Animation Archive — New Additions</title>
    <link>${SITE_URL}/</link>
    <atom:link href="${FEED_URL}" rel="self" type="application/rss+xml" />
    <description>Recently added animated films in the Global Animation Archive — international focus, verified watch links, ${RSS_ITEM_COUNT} most recent entries.</description>
    <language>en</language>
    <lastBuildDate>${lastBuildDate}</lastBuildDate>
    <generator>animation-archive build-site.js</generator>
    <ttl>1440</ttl>
${items}
  </channel>
</rss>
`;
}

function generateSitemap(countriesWithFilms, techniquesWithFilms, decadesWithFilms, genresWithFilms, keywordsWithFilms, platformsWithFilms) {
  const urls = [
    { loc: `${SITE_URL}/`, priority: '1.0', changefreq: 'daily' },
    { loc: `${SITE_URL}/countries/`, priority: '0.9', changefreq: 'weekly' },
    { loc: `${SITE_URL}/techniques/`, priority: '0.9', changefreq: 'weekly' },
    { loc: `${SITE_URL}/studios/`, priority: '0.9', changefreq: 'weekly' },
    { loc: `${SITE_URL}/directors/`, priority: '0.9', changefreq: 'weekly' },
    { loc: `${SITE_URL}/series/`, priority: '0.9', changefreq: 'weekly' },
    { loc: `${SITE_URL}/decades/`, priority: '0.9', changefreq: 'weekly' },
    { loc: `${SITE_URL}/genres/`, priority: '0.9', changefreq: 'weekly' },
    { loc: `${SITE_URL}/keywords/`, priority: '0.9', changefreq: 'weekly' },
    { loc: `${SITE_URL}/platforms/`, priority: '0.9', changefreq: 'daily' }
  ];

  // Add country pages
  if (countriesWithFilms) {
    for (const country of Object.keys(countriesWithFilms)) {
      urls.push({
        loc: `${SITE_URL}/countries/${slugify(country)}.html`,
        priority: '0.8',
        changefreq: 'weekly'
      });
    }
  }

  // Add technique pages
  if (techniquesWithFilms) {
    for (const technique of Object.keys(techniquesWithFilms)) {
      urls.push({
        loc: `${SITE_URL}/techniques/${slugify(technique)}.html`,
        priority: '0.8',
        changefreq: 'weekly'
      });
    }
  }

  // Add decade pages
  if (decadesWithFilms) {
    for (const decade of Object.keys(decadesWithFilms)) {
      urls.push({
        loc: `${SITE_URL}/decades/${decade}s.html`,
        priority: '0.8',
        changefreq: 'weekly'
      });
    }
  }

  // Add studio pages
  for (const studio of studios) {
    urls.push({
      loc: `${SITE_URL}/${getStudioUrl(studio)}`,
      priority: '0.8',
      changefreq: 'weekly'
    });
  }

  // Add director detail pages
  for (const director of directorsData) {
    urls.push({
      loc: `${SITE_URL}/${getDirectorUrl(director)}`,
      priority: '0.8',
      changefreq: 'weekly'
    });
  }

  // Add series pages
  for (const series of seriesData) {
    urls.push({
      loc: `${SITE_URL}/${getSeriesUrl(series)}`,
      priority: '0.8',
      changefreq: 'weekly'
    });
  }

  // Add genre pages
  if (genresWithFilms) {
    for (const genre of Object.keys(genresWithFilms)) {
      urls.push({
        loc: `${SITE_URL}/genres/${slugify(genre)}.html`,
        priority: '0.7',
        changefreq: 'weekly'
      });
    }
  }

  // Add keyword pages
  if (keywordsWithFilms) {
    for (const keyword of Object.keys(keywordsWithFilms)) {
      urls.push({
        loc: `${SITE_URL}/keywords/${slugify(keyword)}.html`,
        priority: '0.6',
        changefreq: 'weekly'
      });
    }
  }

  // Add platform pages (Batch B)
  if (platformsWithFilms) {
    for (const platform of Object.keys(platformsWithFilms)) {
      urls.push({
        loc: `${SITE_URL}/platforms/${slugify(platform)}.html`,
        priority: '0.8',
        changefreq: 'daily'
      });
    }
  }

  // Add film pages
  for (const film of films) {
    urls.push({
      loc: `${SITE_URL}/${getFilmUrl(film)}`,
      priority: '0.7',
      changefreq: 'weekly',
      lastmod: film.lastUpdated?.split('T')[0] || BUILD_DATE
    });
  }
  // Only list pages that were actually written: orphan studios/directors (no credited film) get no page,
  // and a sitemap entry for them is a 404 to search engines.
  const written = u => { const p = u.loc.slice(SITE_URL.length).replace(/^\//, '').replace(/\.html$/, '');
    return !p || existsSync(`./dist/${p}.html`) || existsSync(`./dist/${p}/index.html`) || existsSync(`./dist/${p}`); };
  const listed = [...urls.filter(written), { loc: `${SITE_URL}/about.html`, priority: '0.5', changefreq: 'monthly' }];   // about.html is written after the sitemap
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${listed.map(u => `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${u.lastmod || BUILD_DATE}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`).join('\n')}
</urlset>`;
}

function generateAboutPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>About — Global Animation Archive</title>
<meta name="description" content="Why the Global Animation Archive exists, how entries are researched and verified, and what the confidence ratings mean.">
<link rel="canonical" href="${SITE_URL}/about.html">
<meta property="og:title" content="About — Global Animation Archive"><meta property="og:url" content="${SITE_URL}/about.html"><meta property="og:image" content="${OG_IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Global Animation Archive">
<meta name="twitter:card" content="summary_large_image">
${FAVICON}
${fontHead('')}
<link rel="stylesheet" href="${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title">Global Animation Archive</p></div>
</header>
${siteNav('', 'about')}
<main id="main-content">
${aboutSectionHtml().replace('<h2', '<h1').replace(/<\/h2>/, '</h1>')}
</main>
${generateFooter('')}
</body></html>`;
}

function generate404Page() {
  // Pre-pick a pool of random film URLs so the click-handler can rotate
  // without loading the full 1.85MB films-index.js on a 404. Pool size 50
  // gives plenty of variety per page-load while keeping the inline script
  // payload tiny (~3KB). The fallback href on the Random link uses the
  // first candidate so users with JS disabled still get a working button.
  const POOL_SIZE = 50;
  const pool = [];
  const seen = new Set();
  while (pool.length < Math.min(POOL_SIZE, films.length) && seen.size < films.length) {
    const idx = Math.floor(Math.random() * films.length);
    if (seen.has(idx)) continue;
    seen.add(idx);
    pool.push('/' + getFilmUrl(films[idx]));
  }

  // Round 16 #2: server-render a slim slug→title map so the 404 can do
  // fuzzy-match suggestions without loading the 1.85MB catalog. Format is
  // [[slug-without-hash, full-url, title], ...]. Per-film payload is ~50
  // bytes; 2,330 films ≈ 117KB raw, ~30-35KB gzipped — acceptable for the
  // recovery surface. Slug-without-hash is the part the user is most likely
  // to typo (the 8-char content hash is rarely typed by hand).
  const fuzzyMap = films.map(f => {
    const url = getFilmUrl(f);
    // Strip the trailing -XXXXXXXX.html hash to get the human-readable slug
    const slug = url.replace(/^films\//, '').replace(/-[a-f0-9]{8}\.html$/, '');
    return [slug, '/' + url, f.titleEnglish || ''];
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>This entry isn't in our archive — Global Animation Archive</title>
<meta name="description" content="The page you're looking for doesn't exist in the Global Animation Archive. Browse the collection or search for what you were trying to find.">
${FAVICON}
<meta name="robots" content="noindex">

${FONT_HEAD}
<style>
/* Inline error-page styles — ~3KB. Replaces a full styles.css fetch (48KB)
   on what should be the lightest page on the site. Keeps in sync with the
   .error-* + .empty-state + .breadcrumb + .masthead + .footer rules in
   the main CSS — if those change, mirror here. */
*{margin:0;padding:0;box-sizing:border-box}
/* Round 16 #1: was a stale hand-mirrored copy of the :root token block — Round 15's --ink-faint deletion silently failed to propagate here. Now consumes the shared coreDesignTokens() helper. Any token change in coreDesignTokens flows here automatically. */
${coreDesignTokens()}
html{scroll-behavior:smooth}
body{font-family:var(--font-prose);background:var(--cream);color:var(--ink);font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased}
.breadcrumb-list{display:flex;flex-wrap:wrap;align-items:center;list-style:none;gap:6px;font-family:var(--mono);font-size:12px;color:var(--ink-muted)}.breadcrumb-list a{color:inherit}
a{color:inherit}
.skip-link{position:absolute;top:-40px;left:0;background:var(--ink);color:var(--cream);padding:var(--space-2) var(--space-4);z-index:1000;font-family:var(--mono);font-size:12px;text-decoration:none}
.skip-link:focus{top:0}
.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.masthead{background:var(--paper);border-bottom:1px solid var(--rule)}
.masthead-top{display:flex;justify-content:space-between;align-items:center;padding:10px var(--space-6);border-bottom:1px solid var(--rule);font-family:var(--mono);font-size:12px;color:var(--ink-muted)}
.masthead-main{text-align:center;padding:28px var(--space-6) var(--space-5)}
.masthead-title{font-family:'Playfair Display',serif;font-size:36px;font-weight:400;letter-spacing:.02em;margin-bottom:var(--space-1)}
.breadcrumb{padding:var(--space-3) var(--space-6);background:var(--paper);border-bottom:1px solid var(--rule);font-family:var(--mono);font-size:12px;color:var(--ink-muted);letter-spacing:.05em}
.breadcrumb a{color:var(--ink-muted);text-decoration:none;transition:color .15s}
.breadcrumb a:hover,.breadcrumb a:focus{color:var(--accent)}
.breadcrumb-sep{margin:0 var(--space-2);color:var(--ink-muted)}
.error-page{display:flex;align-items:center;justify-content:center;min-height:60vh;padding:var(--space-7) var(--space-6)}
.error-content{text-align:center;max-width:500px}
.error-code{font-family:var(--mono);font-size:120px;font-weight:600;color:var(--rule);line-height:1;margin-bottom:var(--space-4)}
.error-title{font-family:'Playfair Display',serif;font-size:var(--type-page-hero);font-weight:400;margin-bottom:var(--space-4)}
.error-message{font-family:'Source Serif 4',serif;font-size:18px;color:var(--ink-muted);margin-bottom:var(--space-5)}
.error-path{font-family:var(--mono);font-size:12px;color:var(--ink-muted);margin-bottom:var(--space-5);word-break:break-all}
.error-path code{background:var(--data-bg);padding:2px 6px;color:var(--ink);border-radius:2px}
/* Round 16 #3: hide the row when its <code> is empty (no JS / not a typo'd path). :has(:empty) keeps the no-JS empty state from rendering "You tried: " with nothing after it. */
.error-path:has(code:empty){display:none}
/* Round 16 #2: fuzzy-match suggestion line above the search box. Hidden when empty (no match found OR JS hasn't loaded). The accent left-border signals "we found something for you". */
.error-suggestion{font-family:'Source Serif 4',serif;font-size:15px;color:var(--ink);margin-bottom:var(--space-5);padding:var(--space-3) var(--space-4);background:var(--paper);border:1px solid var(--rule);border-left:3px solid var(--accent);text-align:left}
.error-suggestion:empty{display:none}
.error-suggestion a{color:var(--accent);font-weight:600;text-decoration:none}
.error-suggestion a:hover,.error-suggestion a:focus{text-decoration:underline}
.error-search{display:flex;gap:0;justify-content:center;margin:0 auto var(--space-5);max-width:min(380px,100%)}
.error-search-input{flex:1;padding:var(--space-3) var(--space-4);border:1px solid var(--rule);border-right:none;background:var(--paper);font-family:var(--mono);font-size:13px;min-height:44px;box-sizing:border-box}
.error-search-input:focus{outline:2px solid var(--accent);outline-offset:-2px;border-color:var(--ink)}
.error-search-btn{padding:var(--space-3) 20px;border:1px solid var(--ink);background:var(--ink);color:var(--cream);font-family:var(--mono);font-size:12px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;cursor:pointer;min-height:44px;box-sizing:border-box;transition:background .2s}
.error-search-btn:hover,.error-search-btn:focus{background:var(--accent);border-color:var(--accent);outline:none}
.error-actions{display:flex;gap:var(--space-4);justify-content:center;flex-wrap:wrap}
.error-btn{font-family:var(--mono);font-size:12px;font-weight:500;padding:14px var(--space-5);min-height:44px;box-sizing:border-box;display:inline-flex;align-items:center;text-decoration:none;transition:all .2s}
.error-btn-primary{background:var(--ink);color:var(--cream)}
.error-btn-primary:hover,.error-btn-primary:focus{background:var(--accent);outline:none}
.error-btn-secondary{background:var(--paper);color:var(--ink);border:1px solid var(--rule)}
.error-btn-secondary:hover,.error-btn-secondary:focus{border-color:var(--ink);outline:none}
.footer{background:var(--ink);color:var(--cream);padding:var(--space-6)}
.footer-inner{max-width:1400px;margin:0 auto;display:flex;justify-content:space-between;align-items:center;gap:var(--space-5);flex-wrap:wrap}
.footer-logo{font-family:'Playfair Display',serif;font-size:18px}
.footer-links{display:flex;gap:var(--space-5)}
.footer-random,.footer-report{font-family:var(--mono);font-size:12px;color:rgba(255,255,255,.6);text-decoration:none;transition:color .2s}
.footer-random:hover,.footer-report:hover{color:var(--cream)}
.footer-timestamp{font-family:var(--mono);font-size:12px;color:rgba(255,255,255,.7)}
@media(max-width:600px){.error-code{font-size:72px}.error-title{font-size:28px}.error-message{font-size:16px}.error-actions{flex-direction:column}.error-btn{width:100%;justify-content:center}}
</style>
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="/" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><p class="masthead-title">Global Animation Archive</p></div>
</header>
${generateBreadcrumb([
  { label: 'Home', url: 'index.html' },
  { label: 'Not in archive' }
], '/')}
<main class="error-page" id="main-content">
  <div class="error-content">
    <div class="error-code" aria-hidden="true">404</div>
    <h1 class="error-title">This entry isn't in our archive</h1>
    <p class="error-message">It may have been moved, mistyped, or never cataloged. Try a search, or recover via the options below.</p>
    ${/* Round 16 #3: dropped hidden attribute. Visibility now CSS-driven via :has(code:empty){display:none} so JS-disabled users see "You tried: " (label only) instead of nothing — at minimum signals the system noticed their request. */ ''}
    <p class="error-path" id="error-path">You tried: <code id="error-path-value"></code></p>
    ${/* Round 16 #2: fuzzy-match suggestion slot. JS populates from fuzzyMap if it finds a slug within Levenshtein distance ≤3 of the typed path. Hidden by CSS (:empty) when no match. */ ''}
    <p class="error-suggestion" id="error-suggestion"></p>
    <form class="error-search" action="/" method="get" role="search" aria-label="Search the archive">
      <label for="error-search-input" class="visually-hidden">Search films, directors, studios</label>
      <input type="search" name="q" id="error-search-input" class="error-search-input" placeholder="Search films, directors, studios…" autocomplete="off" />
      <button type="submit" class="error-search-btn">Search</button>
    </form>
    <nav class="error-actions" aria-label="Recovery options">
      <a href="/" class="error-btn error-btn-primary">Back to Collection</a>
      <a href="${escapeHtml(pool[0] || '/')}" class="error-btn error-btn-secondary" id="error-random-btn">Random Film</a>
    </nav>
  </div>
</main>
${generateFooter('/')}
<script>
// Random Film click rotation — picks fresh from a pre-rendered pool on
// every click instead of locking everyone to the build-time pick.
// Same architectural fix as the FotD client rotation (see generateJS()
// rotateFilmOfDay block). Pool is server-rendered into the constant
// below so we don't need to load films-index.js (1.85MB) on a 404.
(function(){
  var pool = ${JSON.stringify(pool)};
  var btn = document.getElementById('error-random-btn');
  if (btn && pool.length > 0) {
    btn.addEventListener('click', function(e){
      e.preventDefault();
      var pick = pool[Math.floor(Math.random() * pool.length)];
      window.location.href = pick;
    });
  }
  // Round 16 #3: echo the URL the user actually tried to reach. Row's
  // visibility is now CSS-driven via :has(code:empty){display:none} —
  // we just populate the code element; CSS handles show/hide.
  var pathVal = document.getElementById('error-path-value');
  if (pathVal && window.location.pathname && window.location.pathname !== '/404.html') {
    pathVal.textContent = window.location.pathname + (window.location.search || '');
  }
  // Round 16 #2: fuzzy-match suggestion. If the user typed a path that
  // looks like a film slug (e.g. /films/akira-the-movie/), find the
  // closest known slug within Levenshtein distance ≤3 and offer it.
  // Most missed-film 404s are typos or out-of-date links; this converts
  // them into successful page-finds.
  var fuzzyMap = ${JSON.stringify(fuzzyMap)};
  function levenshtein(a, b) {
    if (a === b) return 0;
    if (a.length === 0) return b.length;
    if (b.length === 0) return a.length;
    var prev = []; var i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      var curr = [i];
      for (j = 1; j <= b.length; j++) {
        curr[j] = Math.min(curr[j-1]+1, prev[j]+1, prev[j-1] + (a.charAt(i-1) === b.charAt(j-1) ? 0 : 1));
      }
      prev = curr;
    }
    return prev[b.length];
  }
  var sugEl = document.getElementById('error-suggestion');
  var path = (window.location.pathname || '').toLowerCase();
  // Extract the slug-like segment from /films/<slug>(-<hash>)?(.html)?(/)?
  var m = path.match(/\\/films\\/([a-z0-9-]+?)(?:-[a-f0-9]{8})?(?:\\.html)?\\/?$/);
  if (sugEl && m) {
    var typedSlug = m[1];
    var best = null, bestDist = Infinity;
    for (var k = 0; k < fuzzyMap.length; k++) {
      var entry = fuzzyMap[k];
      var d = levenshtein(typedSlug, entry[0]);
      if (d < bestDist) { bestDist = d; best = entry; if (d === 0) break; }
    }
    // Threshold: ≤3 characters off, or up to 30% of the typed slug length
    // (whichever is larger). Prevents short slugs from being too forgiving.
    var threshold = Math.max(3, Math.floor(typedSlug.length * 0.3));
    if (best && bestDist <= threshold) {
      sugEl.innerHTML = 'Did you mean <a href="' + best[1] + '">' + best[2].replace(/[<>&"]/g, function(c){return {'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[c]}) + '</a>?';
    }
  }
})();
</script>
</body></html>`;
}

/**
 * Standalone /license.html page — full text of the catalog data license,
 * scoped to what it does and does NOT cover. Linked from every page's
 * footer + the About section. Researchers and journalists land here when
 * they need to verify they can quote the data, embed a screenshot of the
 * catalog, or include extracts in academic publications.
 */
function generateLicensePage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>License &amp; Usage — Global Animation Archive</title>
<meta name="description" content="Catalog data licensed under ${LICENSE.shortName}. Free to reuse with attribution. Films are © their respective rights-holders.">
<link rel="canonical" href="${SITE_URL}/license.html">
${FAVICON}
<meta property="og:type" content="website">
<meta property="og:title" content="License &amp; Usage — Global Animation Archive">
<meta property="og:description" content="Catalog data licensed under ${LICENSE.shortName}. Free to reuse with attribution.">
${socialTags({ title: 'License & Usage — Global Animation Archive', description: `Catalog data licensed under ${LICENSE.shortName}. Free to reuse with attribution.`, url: `${SITE_URL}/license.html` })}
${FONT_HEAD}
<link rel="stylesheet" href="${ASSET_URLS.css}">
</head>
<body>
<a href="#main-content" class="skip-link">Skip to main content</a>
<header class="masthead">
  <div class="masthead-top"><span><a href="index.html" class="masthead-back">← BACK TO COLLECTION</a></span><span>A Living Research Collection</span><span>UPDATED: ${BUILD_DATE}</span></div>
  <div class="masthead-main"><h1 class="masthead-title">License &amp; Usage</h1></div>
</header>
${siteNav('', null)}
<main class="static-page" id="main-content">
  <div class="static-page-inner">
    <h2>Catalog data &mdash; ${LICENSE.shortName}</h2>
    <p>The data in this archive &mdash; including film descriptions, historical context notes, methodology, classifications (country, technique, decade, genre), curated watch-link compilations, and confidence ratings &mdash; is licensed under the <a href="${LICENSE.url}" target="_blank" rel="noopener"><strong>${LICENSE.fullName}</strong></a> license.</p>

    <h3>What you can do</h3>
    <ul>
      <li>Quote, cite, and excerpt freely &mdash; for academic papers, journalism, blog posts, video essays, podcasts, anything.</li>
      <li>Build derivative works &mdash; remix the data, combine with other sources, train models, host extracts elsewhere.</li>
      <li>Use commercially or non-commercially, no permission needed.</li>
      <li>Modify the data and redistribute the modified version.</li>
    </ul>

    <h3>What you must do</h3>
    <ul>
      <li>Credit &ldquo;${LICENSE.attribution}&rdquo; somewhere visible.</li>
      <li>Link back to <a href="${SITE_URL}/">${SITE_URL.replace(/^https?:\/\//, '')}</a> when the medium supports links.</li>
      <li>Indicate if you modified the data.</li>
      <li>Don&rsquo;t imply this archive endorses your use.</li>
    </ul>

    <h3>What this license does <em>not</em> cover</h3>
    <p>The <strong>films themselves</strong> remain the copyright of their respective creators, studios, and rights-holders. The CC BY 4.0 license here applies to the catalog metadata about those films &mdash; it does not grant any right to redistribute, copy, or modify the films. Watch links surface third-party hosting; we don&rsquo;t own the hosting and can&rsquo;t license what the platforms host.</p>

    <h3>Citation example</h3>
    <p>If you&rsquo;re writing for a publication or academic journal, a citation like this works:</p>
    <blockquote>
      <p><em>Global Animation Archive</em> (animationarchive.netlify.app), CC BY 4.0. Accessed <span class="citation-date">${BUILD_DATE}</span>.</p>
    </blockquote>

    <h3>Questions</h3>
    <p>If your use case doesn&rsquo;t obviously fit any of the above &mdash; or you want to verify a specific quote, screenshot, or extract is in scope &mdash; email <a href="mailto:${CORRECTIONS_EMAIL}?subject=${encodeURIComponent('Animation Archive — license question')}">${CORRECTIONS_EMAIL}</a>. The default answer is yes.</p>
  </div>
</main>
${generateFooter()}
</body></html>`;
}

function generateRobotsTxt() {
  return `# Global Animation Archive
User-agent: *
Allow: /

Sitemap: ${SITE_URL}/sitemap.xml
`;
}

// Batch D2: module-level holder populated at the top of build() before
// generateIndexPage() runs. index.html reads these as content-hashed
// script URLs so we can serve the JS with immutable cache headers.
const ASSET_URLS = { filmsIndex: 'films-index.js', app: 'app.js', css: 'styles.css', keywords: 'keywords-index.json' };

// 240x360 thumbnails of every poster card for lists and grids (a full card
// is ~45 KB; a thumbnail ~14 KB). Generated per build from the committed
// cards rather than committed themselves, which would add ~27 MB per art
// refresh. ~16 s locally with 8 workers.
async function buildPosterThumbs(dir) {
  const { default: sharp } = await import('sharp');
  const out = `${dir}/thumbs`;
  mkdirSync(out, { recursive: true });
  const queue = readdirSync(dir).filter(f => f.endsWith('.webp'));
  const total = queue.length;
  let failed = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const f = queue.pop();
      try {
        await sharp(`${dir}/${f}`).resize(POSTER_THUMB_W, POSTER_THUMB_H).webp({ quality: 72, effort: 4 }).toFile(`${out}/${f}`);
      } catch { failed++; }
    }
  }));
  console.log(`  ✓ ${total - failed} poster thumbnails in ${((Date.now() - t0) / 1000).toFixed(1)}s${failed ? ` (${failed} failed)` : ''}`);
}

// Canonical URLs are extensionless, matching the links Netlify's pretty-URL
// rewriting serves (/films/slug, not /films/slug.html). This pass rewrites
// every absolute site URL in pages, the sitemap and the feed: canonical,
// og:url, JSON-LD and <loc>. Relative links stay .html in source because
// Netlify rewrites them, and the local preview needs the real file names.
function canonicalizeSiteUrls(dir = './dist') {
  const esc = SITE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${esc}(?:/[^"'<>\\s]*?)??)(/index)?\\.html(?=["'<\\s#?])`, 'g');
  let files = 0, changed = 0;
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = `${d}/${e.name}`;
      if (e.isDirectory()) { if (e.name !== 'posters') walk(f); continue; }
      if (!/\.(html|xml)$/.test(e.name)) continue;
      const src = fs.readFileSync(f, 'utf8');
      const out = src.replace(re, (m, base, idx) => (idx ? `${base}/` : base));
      files++; if (out !== src) { fs.writeFileSync(f, out); changed++; }
    }
  };
  walk(dir);
  console.log(`  ✓ canonical URLs extensionless in ${changed} of ${files} files`);
}

// 301s from the old letter-dropping slugs to the transliterated ones, for
// every page whose file name changed (Netlify _redirects; both the
// extensionless URL Netlify serves and the .html form).
function writeSlugRedirects(dir = './dist') {
  const lines = [];
  const pairs = [...slugChanges.entries()];
  for (const sub of fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && e.name !== 'posters' && e.name !== 'fonts')) {
    for (const f of fs.readdirSync(`${dir}/${sub.name}`)) {
      if (!f.endsWith('.html')) continue;
      const base = f.slice(0, -5);
      for (const [old, now] of pairs) {
        if (base === now || base.startsWith(now + '-')) {
          const oldBase = old + base.slice(now.length);
          if (oldBase === base) continue;
          lines.push(`/${sub.name}/${oldBase} /${sub.name}/${base} 301`, `/${sub.name}/${oldBase}.html /${sub.name}/${base} 301`);
        }
      }
    }
  }
  // Pages merged into another (duplicate films/directors/studios; scripts/research/merge-entities.mjs records
  // them): the old URL goes to the kept page, or to the section index if the kept page has no page of its own.
  const MERGED = './scripts/research/merged-pages.json';
  let merged = 0;
  if (fs.existsSync(MERGED)) for (const m of JSON.parse(fs.readFileSync(MERGED, 'utf8'))) {
    const page = e => `${slugify(e.name)}-${e.id.slice(0, 8)}`;
    const from = page(m.from); if (fs.existsSync(`${dir}/${m.kind}/${from}.html`)) continue;   // restored: page is back
    const to = fs.existsSync(`${dir}/${m.kind}/${page(m.to)}.html`) ? `/${m.kind}/${page(m.to)}` : `/${m.kind}/`;
    lines.push(`/${m.kind}/${from} ${to} 301`, `/${m.kind}/${from}.html ${to} 301`); merged++;
  }
  const unique = [...new Set(lines)];
  fs.writeFileSync(`${dir}/_redirects`, `# Generated by build-site.js: transliterated slugs (site audit #17) and merged duplicate pages\n${unique.join('\n')}\n`);
  console.log(`  ✓ _redirects: ${unique.length / 2} renamed or merged pages redirected (301), ${merged} merged`);
}

async function build() {
  console.log('🔨 Building static site...');

  // Version the stylesheet URL by content (styles.css?v=<hash>). styles.css is
  // cached for an hour (netlify.toml), so without this, a deploy that adds CSS
  // serves new HTML with the old stylesheet to returning visitors.
  ASSET_URLS.css = `styles.css?v=${contentHash(generateCSS())}`;
  // Start from an empty dist/. Netlify restores the previous build's output, and a
  // leftover page shadows its redirect (renamed slugs) or outlives its entity.
  fs.rmSync('./dist', { recursive: true, force: true });
  mkdirSync('./dist', { recursive: true });
  mkdirSync('./dist/films', { recursive: true });

  // Copy self-hosted fonts (added 2026-04-26 perf round). Source dir
  // `./fonts/` is checked into the repo so the build is self-contained
  // — no Google Fonts CDN dependency at runtime. See FONT_HEAD constant
  // and netlify.toml /fonts/* immutable cache headers.
  const fontsSrc = './fonts';
  const fontsDst = './dist/fonts';
  if (fs.existsSync(fontsSrc)) {
    mkdirSync(fontsDst, { recursive: true });
    // Only copy the fonts actually referenced by @font-face rules. The
    // -500 / -600 weight files are byte-identical duplicates of the
    // variable font binary (verified via md5) — copying them would
    // bloat dist/fonts/ from ~239KB to ~470KB for nothing. iCloud
    // duplicate files (with " 2.woff2" or ".woff2" pairs) are also
    // filtered. Keep this list in sync with FONT_HEAD's @font-face declarations.
    const FONTS_USED = new Set([
      'inter.woff2',
      'jetbrains-mono.woff2',
      'playfair-display.woff2',
      'playfair-display-italic.woff2',
      'source-serif-4.woff2',
      'source-serif-4-italic.woff2',
    ]);
    let fontCount = 0;
    let fontSkipped = 0;
    for (const file of fs.readdirSync(fontsSrc)) {
      if (!file.endsWith('.woff2')) continue;
      if (!FONTS_USED.has(file)) { fontSkipped++; continue; }
      try {
        fs.copyFileSync(`${fontsSrc}/${file}`, `${fontsDst}/${file}`);
        fontCount++;
      } catch (e) { /* file may already exist with same content */ }
    }
    console.log(`  ✓ ${fontCount} fonts copied to dist/fonts/${fontSkipped ? ` (${fontSkipped} unused weight duplicates skipped)` : ''}`);
  }

  // Copy the prebuilt OG card into dist. Every page references
  // ${SITE_URL}/og-image.png (see OG_IMAGE), so it must exist in dist on
  // every deploy. The image is generated by scripts/generate-og-image.py
  // (Python + Pillow) and committed at ./assets/og-image.png so the
  // Netlify build — which is Node-only and has no Python/Pillow — can ship
  // it without running the generator. Run `npm run og` locally to refresh
  // the committed asset when the homepage stats change.
  const ogSrc = './assets/og-image.png';
  if (fs.existsSync(ogSrc)) {
    fs.copyFileSync(ogSrc, './dist/og-image.png');
    console.log('  ✓ og-image.png copied to dist/');
  } else {
    console.warn('  ⚠ assets/og-image.png missing — social cards will 404. Run `npm run og`.');
  }

  // Copy self-hosted poster images. fetch-notion.js downloads Notion's
  // "Poster images" into data/posters/ (Notion's own URLs expire), and each
  // film carries a `poster` object referencing a file here. Detail pages and
  // the homepage showcase render from dist/posters/.
  const posterSrc = './data/posters';
  if (fs.existsSync(posterSrc)) {
    // Start clean so cards removed or renamed upstream don't linger in dist/.
    fs.rmSync('./dist/posters', { recursive: true, force: true });
    mkdirSync('./dist/posters', { recursive: true });
    let posterCount = 0;
    for (const file of fs.readdirSync(posterSrc)) {
      try { fs.copyFileSync(`${posterSrc}/${file}`, `./dist/posters/${file}`); posterCount++; }
      catch { /* skip unreadable */ }
    }
    console.log(`  ✓ ${posterCount} posters copied to dist/posters/`);
    await buildPosterThumbs('./dist/posters');
  }

  // ----- Batch D2: hash + emit JS assets BEFORE index.html -----
  // We need hashed filenames baked into the <script src> tags, so build
  // the catalog + app bundle strings first, hash them, write hashed
  // filenames, and stash the URLs in ASSET_URLS for generateIndexPage().
  cleanHashedAssets('./dist', 'films-index', 'js');
  cleanHashedAssets('./dist', 'app', 'js');

  const currentYear = new Date().getFullYear();
  const sortedFilmsForIndex = [...films].sort((a, b) => {
    const aFuture = (a.year || 0) > currentYear ? 1 : 0;
    const bFuture = (b.year || 0) > currentYear ? 1 : 0;
    if (aFuture !== bFuture) return aFuture - bFuture;
    return (b.year || 0) - (a.year || 0);
  });
  const filmsIndexSource = buildFilmsIndexJs(sortedFilmsForIndex, studios, directorsData);
  // Lazy-loaded keywords map (perf trim 2026-04-26): keywords pulled out
  // of the slim catalog (~111 KB raw / ~30 KB gz off the critical path)
  // and emitted as a separate JSON the client fetches on first interaction
  // that needs them (search keystroke OR keyword filter open). Keyed by
  // the same 8-char id used elsewhere on the client.
  const keywordsIndex = {};
  for (const f of sortedFilmsForIndex) {
    if (Array.isArray(f.keywords) && f.keywords.length > 0) {
      keywordsIndex[f.id] = f.keywords;   // full id: 8-char prefixes collide
    }
  }
  // Content-hashed like the bundles: the client fetches it with cache:'force-cache', so a fixed
  // URL would keep serving returning visitors last month's keywords after a data refresh.
  const keywordsSource = JSON.stringify(keywordsIndex);
  ASSET_URLS.keywords = `keywords-index-${contentHash(keywordsSource)}.json`;
  writeFileSync(`./dist/${ASSET_URLS.keywords}`, keywordsSource);
  console.log(`  ✓ ${ASSET_URLS.keywords} (${Object.keys(keywordsIndex).length} films, lazy-loaded, immutable)`);

  const appJsSource      = generateJS();

  const filmsIndexHash = contentHash(filmsIndexSource);
  const appJsHash      = contentHash(appJsSource);
  ASSET_URLS.filmsIndex = `films-index-${filmsIndexHash}.js`;
  ASSET_URLS.app        = `app-${appJsHash}.js`;

  writeFileSync(`./dist/${ASSET_URLS.filmsIndex}`, filmsIndexSource);
  writeFileSync(`./dist/${ASSET_URLS.app}`, appJsSource);
  console.log(`  ✓ ${ASSET_URLS.filmsIndex} (immutable, external catalog)`);
  console.log(`  ✓ ${ASSET_URLS.app} (immutable)`);


  writeFileSync('./dist/index.html', applyDefaultFacetCounts(generateIndexPage()));
  console.log('  ✓ index.html (paginated, first ' + FILMS_PER_PAGE + ' films)');

  // BUILD_SKIP_FILMS=1 short-circuits the per-film page loop. Used by the
  // standalone surface regenerators (build-decades-only.js,
  // build-platforms-only.js) so they can hit the cheap surfaces (decade,
  // country, platform pages) without paying the 2,300-film loop cost.
  // Existing dist/films/ pages from a prior full build remain in place.
  const SKIP_FILMS = process.env.BUILD_SKIP_FILMS === '1';
  let count = 0;
  let filmFailures = 0;
  if (SKIP_FILMS) {
    console.log('  ⊘ BUILD_SKIP_FILMS=1 — skipping film-page loop');
  } else for (const film of films) {
    const slug = slugify(film.titleEnglish);
    const filename = `${slug}-${film.id.slice(0,8)}.html`;
    try {
      writeFileSync(`./dist/films/${filename}`, generateFilmPage(film));
      count++;
    } catch (err) {
      // EDEADLK / EAGAIN from iCloud sync coordination on macOS — skip
      // the offending file rather than aborting the whole pipeline. The
      // existing on-disk page (from a prior build) remains usable.
      if (err.code === 'EAGAIN' || err.errno === -35 || /deadlock/i.test(err.message)) {
        filmFailures++;
        if (filmFailures <= 3) console.warn(`  ⚠ skipped ${filename} (filesystem lock — likely iCloud)`);
      } else {
        throw err;
      }
    }
  }
  console.log(`  ✓ ${count} film pages (with OG tags + JSON-LD)${filmFailures ? ` — ${filmFailures} skipped due to filesystem locks` : ''}`);

  // Generate country pages
  const { count: countryCount, countriesWithFilms } = generateCountryPages();
  console.log(`  ✓ ${countryCount} country pages + index (with OG tags + JSON-LD)`);

  // Generate technique pages
  const { count: techniqueCount, techniquesWithFilms } = generateTechniquePages();
  console.log(`  ✓ ${techniqueCount} technique pages + index (with OG tags + JSON-LD)`);

  // Generate director index (legacy alphabetical index)
  const { count: directorCount } = generateDirectorPages();
  console.log(`  ✓ directors index (${directorCount} directors)`);

  // Generate director detail pages (from Notion Directors database)
  const { count: directorDetailCount } = generateDirectorDetailPages();
  if (directorDetailCount > 0) {
    console.log(`  ✓ ${directorDetailCount} director detail pages`);
  }

  // Generate decade pages
  const { count: decadeCount, decadesWithFilms } = generateDecadePages();
  console.log(`  ✓ ${decadeCount} decade pages + index (with OG tags + JSON-LD)`);

  // Generate studio pages
  const { count: studioCount } = generateStudioPages();
  if (studioCount > 0) {
    console.log(`  ✓ ${studioCount} studio pages + index`);
  }

  // Generate series pages
  const { count: seriesCount } = generateSeriesPages();
  if (seriesCount > 0) {
    console.log(`  ✓ ${seriesCount} series pages + index`);
  }

  // Generate genre pages
  const { count: genreCount, genresWithFilms } = generateGenrePages();
  if (genreCount > 0) {
    console.log(`  ✓ ${genreCount} genre pages`);
  }

  // Generate keyword pages
  const { count: keywordCount, keywordsWithFilms } = generateKeywordPages();
  if (keywordCount > 0) {
    console.log(`  ✓ ${keywordCount} keyword pages`);
  }

  // Generate platform pages (Batch B: streaming source facet)
  const { count: platformCount, platformsWithFilms } = generatePlatformPages();
  if (platformCount > 0) {
    console.log(`  ✓ ${platformCount} platform pages`);
  }

  writeFileSync('./dist/styles.css', generateCSS());
  console.log('  ✓ styles.css (with all page styles)');

  // Note: app.js is now emitted at the top of build() as a content-hashed
  // asset (see ASSET_URLS) so index.html can reference the immutable URL.

  writeFileSync('./dist/sitemap.xml', generateSitemap(countriesWithFilms, techniquesWithFilms, decadesWithFilms, genresWithFilms, keywordsWithFilms, platformsWithFilms));
  const totalUrls = films.length + countryCount + techniqueCount + decadeCount + studioCount + directorDetailCount + seriesCount + genreCount + keywordCount + platformCount + 8;
  console.log(`  ✓ sitemap.xml (${totalUrls} URLs)`);

  writeFileSync('./dist/robots.txt', generateRobotsTxt());
  writeFileSync(`./dist/${INDEXNOW_KEY}.txt`, INDEXNOW_KEY);
  console.log('  ✓ robots.txt');

  writeFileSync('./dist/feed.xml', generateRssFeed());
  console.log('  ✓ feed.xml (RSS 2.0, 30 most recent additions)');

  writeFileSync('./dist/license.html', generateLicensePage());
  console.log('  ✓ license.html (CC BY 4.0)');

  writeFileSync('./dist/404.html', generate404Page());
  writeFileSync('./dist/about.html', generateAboutPage());
  console.log('  ✓ about.html');
  console.log('  ✓ 404.html');

  canonicalizeSiteUrls();
  writeSlugRedirects();
  console.log(`\n✅ Build complete! Output in ./dist/`);
  console.log(`\n📊 Features:`);
  console.log(`   • Pagination: Initial load ${FILMS_PER_PAGE} films`);
  console.log(`   • Country pages: ${countryCount} countries with dedicated pages`);
  console.log(`   • Technique pages: ${techniqueCount} techniques with dedicated pages`);
  console.log(`   • Studio pages: ${studioCount} studios with dedicated pages`);
  console.log(`   • Director pages: ${directorCount} directors (index) + ${directorDetailCount} detail pages`);
  console.log(`   • Series pages: ${seriesCount} series with dedicated pages`);
  console.log(`   • Decade pages: ${decadeCount} decades with dedicated pages`);
  console.log(`   • Genre pages: ${genreCount} genres with dedicated pages`);
  console.log(`   • Keyword pages: ${keywordCount} keywords with dedicated pages`);
  console.log(`   • Platform pages: ${platformCount} streaming platforms (Batch B)`);
  console.log(`   • SEO: sitemap.xml, robots.txt, OG tags, JSON-LD on all pages`);
  console.log(`   • Accessibility: Skip links, ARIA labels, keyboard navigation`);
}

build().catch(err => { console.error(err); process.exit(1); });
