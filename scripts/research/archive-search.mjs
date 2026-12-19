#!/usr/bin/env node
/**
 * archive-search.mjs — query national archives directly, in the work's own language.
 *   node scripts/research/archive-search.mjs "Flåklypa Grand Prix" --with Caprino --country Norway
 *   node scripts/research/archive-search.mjs "Kurt blir grusom" --year 2008 --country Norway
 *   node scripts/research/archive-search.mjs "Le Roi et l'oiseau" --with Grimault --archives bnf,ia [--limit 5] [--json]
 *
 * General web search favours English pages and rarely surfaces these records. The title is matched as a
 * phrase; --with adds a loose term (director, studio) to narrow it.
 * --year limits Norwegian books and newspapers to the year before through two years after, which matters when
 * the title is also a book or a common phrase (film records are always searched undated). Results are leads: open and read the
 * record before citing it. An archive that fails prints ERROR, never "0 hits", so a failure is not
 * mistaken for absence of evidence. Internet Archive hits are evidence only: most uploads are not legitimate
 * watch links.
 *
 * Only archives with an open API whose robots.txt permits it are used. Hosts that refuse automated access
 * are in OFF_LIMITS, which the briefs print. Checked 2026-12-18; don't work around a bot check.
 */
import { pathToFileURL } from 'url';

const UA = 'GlobalAnimationArchive/1.0 (https://animationarchive.netlify.app)';
const EUROPE = ['Germany', 'East Germany', 'Netherlands', 'Belgium', 'Sweden', 'Denmark', 'Norway', 'Finland', 'Iceland', 'Poland', 'Czechoslovakia', 'Czech Republic', 'Slovakia', 'Hungary',
  'Romania', 'Bulgaria', 'Yugoslavia', 'Croatia', 'Serbia', 'Montenegro', 'Estonia', 'Latvia', 'Lithuania', 'Ukraine', 'France', 'Italy', 'Spain', 'Portugal', 'Greece', 'Austria', 'Switzerland', 'Luxembourg', 'Ireland'];

/** Hosts whose robots.txt blocks Claude or all robots, or that answer with a bot check. */
export const OFF_LIMITS = {
  Denmark: 'dfi.dk', Poland: 'filmpolski.pl', Czechoslovakia: 'filmovyprehled.cz', 'Czech Republic': 'filmovyprehled.cz',
  Netherlands: 'delpher.nl', Iceland: 'timarit.is', Sweden: 'svenskfilmdatabas.se', France: 'gallica.bnf.fr',
  Finland: 'finna.fi (including Elonet)', Germany: 'deutsche-digitale-bibliothek.de', 'East Germany': 'deutsche-digitale-bibliothek.de',
  Australia: 'trove.nla.gov.au', Spain: 'hemerotecadigital.bne.es',
};

const strip = s => String(s ?? '').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const phrase = s => `"${s.replace(/"/g, ' ').trim()}"`;
async function get(url, type = 'json') {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r[type]();
}

/** Parse a BnF SRU response (Dublin Core). */
export function parseBnf(xml) {
  const err = xml.match(/<(?:\w+:)?message>([\s\S]*?)<\//); if (err) throw new Error(strip(err[1]));
  const total = Number(xml.match(/<srw:numberOfRecords>(\d+)/)?.[1] ?? NaN);
  if (!Number.isFinite(total)) throw new Error('unexpected response');
  const hits = [...xml.matchAll(/<srw:recordData>([\s\S]*?)<\/srw:recordData>/g)].map(([, rec]) => {
    const all = k => [...rec.matchAll(new RegExp(`<dc:${k}(?:\\s[^>]*)?>([\\s\\S]*?)</dc:${k}>`, 'g'))].map(m => strip(m[1]));
    return { title: all('title')[0] || '', date: all('date')[0] || '', url: all('identifier').find(x => /^https?:/.test(x)) || '',
      text: [...all('format'), [...all('creator'), ...all('contributor')].slice(0, 6).join('; '), ...all('description')].filter(Boolean).join(' · ').slice(0, 900) };
  });
  return { total, hits };
}

export const ARCHIVES = {
  nb: { name: 'Nasjonalbiblioteket (Norwegian books, newspapers, journals)', countries: ['Norway'],
    async search(q, extra, limit, year) {
      const term = [phrase(q), extra].filter(Boolean).join(' ');
      const dated = year ? [`date:[${year - 1}0101 TO ${year + 2}1231]`] : [];
      // newspapers separately: they hold the contemporary press, but rank below catalogue entries
      // film records (DVDs, prints) first, by title alone: the API treats extra words as optional anyway
      const page = (text, filters) => get(`https://api.nb.no/catalog/v1/items?${new URLSearchParams([['q', text], ['size', limit], ...filters.map(f => ['filter', f])])}`);
      const [film, j, news] = [await page(phrase(q), ['mediatype:film']), await page(term, dated), await page(term, ['mediatype:aviser', ...dated])];
      const items = new Map([film, j, news].flatMap(r => r._embedded?.items || []).map(i => [i.id, i]));
      const hits = [];
      for (const i of items.values()) {
        // the text around the match; many items allow this even when the page itself can't be viewed
        let text = '';
        try { const f = await get(`https://api.nb.no/catalog/v1/items/${i.id}/contentfragments?${new URLSearchParams({ q: phrase(q) })}`);
          text = (f.contentFragments || []).slice(0, 2).map(x => `p. ${x.pageNumber}: ${strip(x.text)}`).join(' … ').slice(0, 500); } catch { text = '(text excerpt unavailable)'; }
        const m = i.metadata || {};
        const about = [(m.mediaTypes || []).join('/'), (m.creators || []).slice(0, 6).join('; '), m.originInfo?.publisher].filter(Boolean).join(' · ');
        hits.push({ title: m.title || '', date: m.originInfo?.issued || '', url: `https://www.nb.no/items/${i.id}`, text: [about, text].filter(Boolean).join(' | ') });
      }
      return { total: j.page?.totalElements ?? 0, hits, note: 'the total counts loose matches' };
    } },
  bnf: { name: 'BnF Catalogue général (France; also holds European coproductions and festival DVDs)', countries: EUROPE,
    async search(q, extra, limit) {
      const term = [q, extra].filter(Boolean).join(' ').replace(/"/g, ' ');
      return parseBnf(await get(`https://catalogue.bnf.fr/api/SRU?${new URLSearchParams({ version: '1.2', operation: 'searchRetrieve', query: `bib.anywhere all "${term}"`, maximumRecords: limit, recordSchema: 'dublincore' })}`, 'text'));
    } },
  europeana: { name: 'Europeana (European film archives and museums, incl. filmportal/DFF)', countries: EUROPE, key: 'EUROPEANA_API_KEY',
    async search(q, extra, limit) {
      const j = await get(`https://api.europeana.eu/record/v2/search.json?${new URLSearchParams({ wskey: process.env.EUROPEANA_API_KEY, query: [phrase(q), extra].filter(Boolean).join(' AND '), rows: limit, profile: 'standard' })}`);
      if (!j.success) throw new Error(j.error || 'request refused');
      return { total: j.totalResults, hits: (j.items || []).map(i => ({ title: i.title?.[0] || i.dcDescription?.[0] || '', date: i.year?.[0] || '', url: i.edmIsShownAt?.[0] || String(i.guid || '').split('?')[0],
        text: [i.dataProvider?.[0], ...(i.dcDescription || [])].filter(Boolean).join(' · ').slice(0, 400) })) };
    } },
  ia: { name: 'Internet Archive', countries: null,
    async search(q, extra, limit) {
      const p = new URLSearchParams({ q: [phrase(q), extra].filter(Boolean).join(' AND '), rows: limit, output: 'json' });
      for (const f of ['identifier', 'title', 'date', 'description']) p.append('fl[]', f);
      const j = await get(`https://archive.org/advancedsearch.php?${p}`);
      if (!j.response) throw new Error('unexpected response');
      // the longest media file: evidence for a runtime even when the upload itself can't be linked
      const length = async id => { try { const files = (await get(`https://archive.org/metadata/${encodeURIComponent(id)}/files`)).result || [];
        const sec = Math.max(0, ...files.map(x => String(x.length || '').split(':').reduce((t, v) => t * 60 + Number(v), 0)).filter(Number.isFinite));
        return sec ? `longest file ${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}` : ''; } catch { return 'file length unavailable'; } };
      return { total: j.response.numFound, hits: await Promise.all(j.response.docs.map(async d => ({ title: strip([d.title].flat()[0]), date: String(d.date || '').slice(0, 10), url: `https://archive.org/details/${d.identifier}`,
        text: [await length(d.identifier), strip([d.description].flat().join(' ')).slice(0, 300)].filter(Boolean).join(' · ') }))) };
    } },
};

/** Archive ids worth querying for a country (no country: all). The Internet Archive is always included. */
export const archivesFor = country => Object.keys(ARCHIVES).filter(k => !country || !ARCHIVES[k].countries || ARCHIVES[k].countries.includes(country));

/** Off-limits note for the briefs, or '' when none of these countries has one. */
export const offLimitsFor = countries => [...new Set(countries.map(c => OFF_LIMITS[c]).filter(Boolean))].join(', ');

export async function searchArchives(q, { extra = '', country = '', ids = archivesFor(country), limit = 5, year = 0 } = {}) {
  return Promise.all(ids.map(async id => {
    const a = ARCHIVES[id]; if (!a) return { id, name: id, status: 'error', error: 'unknown archive', hits: [] };
    if (a.key && !process.env[a.key]) return { id, name: a.name, status: 'skipped', error: `${a.key} not set`, hits: [] };
    try { return { id, name: a.name, status: 'ok', ...await a.search(q, extra, limit, year) }; }
    catch (e) { return { id, name: a.name, status: 'error', error: e.message, hits: [] }; }
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2); const opt = (k, d = '') => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] ?? d : d; };
  const q = a[0]?.startsWith('--') ? '' : a[0];
  if (!q) { console.error('usage: archive-search.mjs "<title in its own language>" [--with "<director>"] [--year 2008] [--country X | --archives nb,bnf,europeana,ia] [--limit 5] [--json]'); process.exit(2); }
  const limit = Math.min(Math.max(Number(opt('--limit', 5)) || 5, 1), 20);
  const res = await searchArchives(q, { extra: opt('--with'), country: opt('--country'), ids: opt('--archives') ? opt('--archives').split(',') : undefined, limit, year: Number(opt('--year')) || 0 });
  if (a.includes('--json')) console.log(JSON.stringify(res, null, 1));
  else for (const r of res) {
    console.log(`\n## ${r.name}: ${r.status === 'ok' ? `${r.total} hit(s)${r.total > r.hits.length ? `, first ${r.hits.length}` : ''}${r.note ? ` (${r.note})` : ''}` : `${r.status.toUpperCase()} (${r.error})`}`);
    for (const h of r.hits) console.log(`- ${h.date || 'n.d.'} | ${h.title}\n  ${h.url}${h.text ? `\n  ${h.text}` : ''}`);
  }
  if (res.length && res.every(r => r.status === 'error')) process.exitCode = 1;
}
