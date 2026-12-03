#!/usr/bin/env node
/**
 * discover-sources.mjs — discovery beyond Wikidata (Research Engine, phase 3).
 *
 *   node scripts/research/discover-sources.mjs --filmography --country Bulgaria      # other animated works by the archive's Bulgarian directors (TMDB)
 *   node scripts/research/discover-sources.mjs --filmography --director "Todor Dinov"
 *   node scripts/research/discover-sources.mjs --from reports/research/discovery/cuba-icaic.json --country Cuba
 *   …then add the chosen ones:  --add 1,4,7   (numbers from the printed list)  or  --add all
 *
 * Filmography: for directors already in the archive (with an IMDb nm-ID), TMDB's directing credits tagged
 * Animation that are in neither Films nor the Queue. Good for countries where Wikidata is thin but the
 * archive already knows the people (Cuba, Vietnam, Romania, Indonesia…).
 *
 * From a file: candidates a discovery agent collected from festival award lists or national archives in the
 * Sources DB, as a JSON array of { title, original?, year?, format?, directors?, country?, source, sourceUrl?, note? }.
 *
 * Both write nothing without --add. Added items enter the Queue as Status New with Source Found naming
 * where they came from, and go through brief → lint → review → promote like any Queue item.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { getNotion, queryAll } from '../lib/notion.js';
import { loadEnv, DB, DS, WORK_DIR, plain, filmsIndex, findDuplicates, stamp, today } from './lib.mjs';
import { tmdb, hasTmdb, yearOf } from '../lib/tmdb.js';

loadEnv();
const a = process.argv.slice(2); const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
const country = opt('--country'); const oneDirector = opt('--director'); const fromFile = opt('--from');
const FILMOGRAPHY = a.includes('--filmography');
if (!FILMOGRAPHY && !fromFile) { console.error('usage: discover-sources.mjs --filmography (--country X | --director "Name") | --from file.json --country X  [--add 1,2|all]'); process.exit(2); }

const films = await filmsIndex();
const queue = (await queryAll(DB.queue)).map(p => ({ title: plain(p.properties.Title), orig: plain(p.properties['Original Title']), src: plain(p.properties['Source Found']), notes: plain(p.properties['Research Notes']) }));
const norm = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const qTitles = new Set(queue.flatMap(q => [norm(q.title), norm(q.orig)]).filter(Boolean));
const inQueue = c => [c.title, c.original].some(t => t && qTitles.has(norm(t))) || (c.key && queue.some(q => q.src.includes(c.key) || q.notes.includes(c.key)));

let candidates = [];
if (FILMOGRAPHY) {
  if (!hasTmdb()) { console.error('TMDB_TOKEN is not set.'); process.exit(2); }
  const dirs = (await queryAll(DB.directors)).map(p => ({ id: p.id, name: plain(p.properties.Name), nationality: p.properties.Nationality?.select?.name, imdb: (String(p.properties.IMDB?.url || '').match(/nm\d+/) || [])[0] }))
    .filter(d => d.imdb && (oneDirector ? d.name === oneDirector : d.nationality === country));
  if (!dirs.length) { console.error(`No archive directors with an IMDb ID for ${oneDirector || country}.`); process.exit(1); }
  for (const d of dirs) {
    const found = await tmdb(`/find/${d.imdb}`, { external_source: 'imdb_id' });
    const person = found?.person_results?.[0]; if (!person) continue;
    const credits = await tmdb(`/person/${person.id}/combined_credits`);
    for (const c of credits?.crew || []) {
      if (c.job !== 'Director' || !(c.genre_ids || []).includes(16)) continue;   // TMDB genre 16 = Animation
      candidates.push({ key: `tmdb:${c.media_type}:${c.id}`, title: c.title || c.name, original: c.original_title || c.original_name, year: yearOf(c.release_date || c.first_air_date),
        format: c.media_type === 'tv' ? 'Series' : 'Unknown', directors: d.name, country: country || d.nationality, votes: c.vote_count || 0,
        source: `Filmography discovery (TMDB, ${d.name})`, note: `TMDB ${c.media_type} ${c.id}; director already in archive (${d.name}).` });
    }
  }
} else {
  const rows = JSON.parse(readFileSync(fromFile, 'utf8'));
  if (!Array.isArray(rows)) { console.error('--from file must be a JSON array'); process.exit(2); }
  // Source Found 'List discovery (…)': batchOf groups these as one strategy for yield tracking
  candidates = rows.filter(r => r && r.title && r.source).map((r, i) => ({ key: r.key || null, title: r.title, original: r.original || '', year: r.year ? Number(r.year) : null, format: r.format || 'Unknown',
    directors: r.directors || '', country: r.country || country, votes: 0, source: `List discovery (${r.source})`, note: [r.note, r.sourceUrl].filter(Boolean).join(' ') }));
}

// Format from runtime for TMDB movies (credits don't say short or feature): one lookup each.
if (FILMOGRAPHY) for (const c of candidates.filter(c => c.key?.startsWith('tmdb:movie:'))) {
  const m = await tmdb(`/movie/${c.key.split(':')[2]}`); const rt = m?.runtime;
  if (rt) { c.format = rt < 60 ? 'Short' : 'Feature'; c.runtime = rt; }
}
// Likely episodes: a title that extends an existing Films title ("Elpidio Valdés and the rifle", "Quinoscopio 3",
// "Three Fools as Pedagogues") belongs under that series entry (one entry per series), so it is listed apart.
const filmTitles = films.flatMap(f => f.names.map(n => ({ n: norm(n), title: f.title, format: f.format, director: f.director || '' }))).filter(x => x.n.length >= 6);
const surnames = s => new Set(String(s || '').split(/,|&|\band\b/).map(x => norm(x).split(' ').pop()).filter(x => x && x.length > 2));
const stem = s => norm(s).replace(/\b(the|a|an|el|la|los|las|le|les)\b/g, ' ').replace(/\s+/g, ' ').trim();
const episodeOf = c => { const t = stem(c.title), o = stem(c.original);
  const mine = surnames(c.directors);   // a continuation shares its director (rules out 'Little Anna' ~ 'The Littles')
  return filmTitles.find(x => { const xs = stem(x.title); if (xs.length < 6 || ![...surnames(x.director)].some(n => mine.has(n))) return false;
    return [t, o].some(v => v && v !== xs && (v.startsWith(xs + ' ') || v.startsWith(xs.replace(/s$/, '') + ' '))); }); };

// de-duplicate: against Films (same matcher as brief.mjs), against the Queue, and within the list
const seen = new Set(); const fresh = [], known = [], episodes = [];
for (const c of candidates) {
  const k = `${norm(c.title)}|${c.year || ''}`; if (seen.has(k)) continue; seen.add(k);
  const dup = findDuplicates(films, { titles: [c.title, c.original].filter(Boolean), year: c.year, director: c.directors }).filter(x => x.strength !== 'director-year')[0];
  const ep = !dup && episodeOf(c);
  if (ep) { episodes.push({ ...c, episodeOf: ep.title }); continue; }
  (dup || inQueue(c) ? known : fresh).push({ ...c, dup: dup?.title });
}
fresh.sort((x, y) => (x.votes - y.votes) || ((x.year || 9999) - (y.year || 9999)));   // least-documented first (fewest TMDB votes)

const dir = `${WORK_DIR}/discovery`; mkdirSync(dir, { recursive: true });
const base = `${dir}/${(country || oneDirector || 'list').toLowerCase().replace(/\s+/g, '-')}-${FILMOGRAPHY ? 'filmography' : 'list'}-${stamp()}`;
writeFileSync(`${base}.json`, JSON.stringify({ country, strategy: FILMOGRAPHY ? 'filmography' : 'file', fresh, episodes, known }, null, 1));
const pick = opt('--add');
if (!pick) {
  console.log(`${fresh.length} new candidates, ${episodes.length} likely episodes of existing series entries, ${known.length} already in Films or the Queue.`);
  if (episodes.length) console.log('Likely episodes (not offered; note them on the series entry instead): ' + [...new Set(episodes.map(e => e.episodeOf))].map(t => `${t} (${episodes.filter(e => e.episodeOf === t).length})`).join(', '));
  fresh.forEach((c, i) => console.log(`${String(i + 1).padStart(3)}. ${String(c.year || '').padEnd(5)} ${c.format.padEnd(7)} ${c.title}${c.original && c.original !== c.title ? ` / ${c.original}` : ''} — ${c.directors}${FILMOGRAPHY ? ` [${c.votes} TMDB votes]` : ` [${c.source}]`}`));
  console.log(`\nList saved: ${base}.json. Add with --add 1,3,…  or  --add all`);
  process.exit(0);
}

// add to the Queue (Status New)
const chosen = pick === 'all' ? fresh : pick.split(',').map(s => fresh[Number(s) - 1]).filter(Boolean);
const n = getNotion(); const t = s => ({ rich_text: [{ type: 'text', text: { content: String(s || '').slice(0, 1900) } }] }); const log = [];
const FORMATS = ['Feature', 'Short', 'Series', 'Segment', 'Unknown'];
for (const c of chosen) {
  if (!c.country) { log.push({ title: c.title, skipped: 'no country (pass --country)' }); continue; }
  const p = await n.pages.create({ parent: { type: 'data_source_id', data_source_id: DS.queue }, properties: {
    Title: { title: [{ type: 'text', text: { content: c.title } }] }, 'Original Title': t(c.original && c.original !== c.title ? c.original : 'N/A'),
    Year: { number: c.year || null }, Country: { select: { name: c.country } }, Format: { select: { name: FORMATS.includes(c.format) ? c.format : 'Unknown' } }, Director: t(c.directors),
    Status: { select: { name: 'New' } }, Priority: { select: { name: 'Medium' } }, 'Release Status': { select: { name: 'Released' } }, 'Content Type': { select: { name: 'Animation' } },
    'Films DB Checked': { checkbox: true }, 'Source Found': t(c.source),
    'Research Notes': t(`Discovered ${today()} via discover-sources.mjs. ${c.note || ''} Leads only: verify every field in research.`) } });
  log.push({ title: c.title, key: c.key, queue: p.id });
}
writeFileSync(`${base}-added.json`, JSON.stringify(log, null, 1));
for (const l of log) console.log(l.queue ? `added   ${l.title} → ${l.queue}` : `skip    ${l.title}: ${l.skipped}`);
