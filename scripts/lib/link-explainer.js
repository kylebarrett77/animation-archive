/**
 * link-explainer.js — say plainly where a watch link leads (roadmap stage 3: link clarity).
 *
 *   explainLink(link) → { name, host, cost, costKey, where, whereKnown, subs, quality, summary, title }
 *
 * name   the platform as a person knows it: the Notion Platform value, or for "Other" the site's own
 *        name (from HOSTS) or its domain. Never "Other".
 * cost   from Access Type: Free / Free with ads / Subscription / Rent / Buy / Disc / Region-locked;
 *        library platforms say "Free with a library card".
 * where  from the link's own Region when it was recorded, otherwise the platform's usual reach,
 *        worded as typical ("Mainly US", "Catalogue varies by country"); whereKnown says which.
 * subs   plain subtitle wording ("English subtitles", "Auto-generated subtitles", "No subtitles").
 *
 * Notion's link Notes are research notes (dates, sessions, "needs verification", other languages),
 * not reader copy, so nothing here reads them and the site no longer shows them.
 */

// Sites filed under Platform "Other": the name readers know, and the usual reach.
const HOSTS = {
  'player.bfi.org.uk': ['BFI Player', 'Mainly UK'],
  'therokuchannel.roku.com': ['The Roku Channel', 'Mainly US'],
  'adultswim.com': ['Adult Swim', 'US only'],
  'easterneuropeanmovies.com': ['Eastern European Movies', 'Worldwide'],
  'hidive.com': ['HIDIVE', 'Mainly North America'],
  'retrocrush.tv': ['RetroCrush', 'Mainly North America'],
  'ninateka.pl': ['Ninateka', 'Poland; some titles worldwide'],
  'ivi.tv': ['ivi', 'Mainly Russia'],
  'ivi.ru': ['ivi', 'Mainly Russia'],
  'filmio.hu': ['Filmio', 'Mainly Hungary'],
  'kinopoisk.ru': ['Kinopoisk', 'Mainly Russia'],
  'hd.kinopoisk.ru': ['Kinopoisk', 'Mainly Russia'],
  'viki.com': ['Viki', 'Varies by country'],
  'vix.com': ['ViX', 'Mainly the Americas'],
  'shortoftheweek.com': ['Short of the Week', 'Worldwide'],
  'hoopladigital.com': ['Hoopla', 'Depends on your library'],
  'arte.tv': ['ARTE', 'Mainly Europe'],
  'mubi.com': ['MUBI', 'Catalogue varies by country'],
  'kanopy.com': ['Kanopy', 'Depends on your library'],
  'tv.apple.com': ['Apple TV', 'Catalogue varies by country'],
  'bilibili.com': ['Bilibili', 'Mainly China'],
  'nicovideo.jp': ['Niconico', 'Mainly Japan'],
};

// Usual reach per Notion Platform value, used only when the link has no Region recorded.
const VARIES = 'Catalogue varies by country';
const REACH = {
  'Internet Archive': 'Worldwide', 'NFB': 'Worldwide', 'Animatsiya.net': 'Worldwide', 'Short of the Week': 'Worldwide',
  'UNIT9 Archive': 'Worldwide', 'YouTube': 'Worldwide, unless the uploader limits it', 'Vimeo': 'Worldwide, unless the uploader limits it',
  'Dailymotion': 'Worldwide, unless the uploader limits it',
  'Netflix': VARIES, 'Disney+': VARIES, 'Amazon Prime': VARIES, 'Apple TV': VARIES, 'Crunchyroll': VARIES, 'MUBI': VARIES,
  'Google Play': VARIES, 'Plex': VARIES, 'Giloo': VARIES,
  'Tubi': 'Mainly US', 'Pluto TV': 'Mainly US', 'Hulu': 'US only', 'HBO Max': VARIES, 'Paramount+': VARIES, 'Peacock': 'US only',
  'HIDIVE': 'Mainly North America', 'Criterion Channel': 'US and Canada', 'RetroCrush': 'Mainly North America', 'Fawesome': 'Mainly US', 'Vudu': 'US only',
  'Kanopy': 'Depends on your library', 'Hoopla': 'Depends on your library',
  'Bilibili': 'Mainly China', 'iQIYI': 'Mainly Asia', 'Tencent Video': 'Mainly China', 'Youku': 'Mainly China',
  'Niconico': 'Mainly Japan', 'ABEMA': 'Mainly Japan', 'U-NEXT': 'Japan only', 'dアニメストア': 'Japan only', 'Bandai Channel': 'Japan only', 'FOD': 'Japan only',
  'Korean Streaming': 'Mainly Korea', 'Shahid': 'Mainly Middle East and North Africa', 'Kinopoisk': 'Mainly Russia', 'ivi': 'Mainly Russia', 'ARTE': 'Mainly Europe',
};
const LIBRARY = new Set(['Kanopy', 'Hoopla']);
const REGION_NAMES = { US: 'US', JP: 'Japan', CN: 'China', EU: 'Europe', UK: 'UK', KR: 'Korea', RU: 'Russia', CA: 'Canada', FR: 'France', DE: 'Germany' };

const COST = {
  FREE: 'Free', ADS: 'Free with ads', SUB: 'Subscription', RENT: 'Rent', BUY: 'Buy', DISC: 'Disc', REGION: 'Region-locked',
};

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}

function hostEntry(host) {
  if (!host) return null;
  if (HOSTS[host]) return HOSTS[host];
  const parent = Object.keys(HOSTS).find(h => host.endsWith('.' + h));
  return parent ? HOSTS[parent] : null;
}

export function explainLink(link = {}) {
  const host = hostOf(link.url);
  const known = hostEntry(host);
  const platform = link.platform && link.platform !== 'Other' ? link.platform : null;
  const name = platform || (known && known[0]) || host || 'External site';

  const costKey = link.accessType || '';
  let cost = COST[costKey] || '';
  if (LIBRARY.has(name) && (!costKey || costKey === 'FREE')) cost = 'Free with a library card';

  const regions = [].concat(link.region || []).filter(Boolean);
  let where = ''; let whereKnown = false;
  if (regions.includes('Global')) { where = 'Worldwide'; whereKnown = true; }
  else {
    const named = regions.map(r => REGION_NAMES[r]).filter(Boolean);
    if (named.length) { where = `${named.join(', ')} only`; whereKnown = true; }
  }
  if (!where) where = (platform && REACH[platform]) || (known && known[1]) || 'Availability not checked';

  const s = [].concat(link.subtitles || []).filter(Boolean);
  let subs = '';
  if (s.includes('English')) subs = 'English subtitles';
  else if (s.includes('Auto-Generated')) subs = 'Auto-generated subtitles';
  else if (s.includes('Hardcoded')) subs = 'Burned-in subtitles';
  else if (s.includes('None')) subs = 'No subtitles';
  else if (s.length && !s.includes('Other')) subs = `${s.join(', ')} subtitles`;

  const quality = /^(unknown|n\/?a|none)$/i.test(link.videoQuality || '') ? '' : (link.videoQuality || '');   // "Unknown" says nothing to a visitor
  const parts = [cost, where, subs].filter(Boolean);
  const summary = parts.join(' · ');
  const title = `${name}${summary ? ` — ${summary}` : ''}. Opens ${host || 'an external site'} in a new tab.`;
  return { name, host, cost, costKey, where, whereKnown, subs, quality, summary, title };
}
