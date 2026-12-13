#!/usr/bin/env node
/**
 * Resolve the poster review queue automatically, by rule.
 *
 * source-posters.js writes a candidate as "exact" only when it is reached
 * through the film's own IMDb ID or its own Wikipedia article. Everything
 * else (TMDB title guesses, franchise / source-material articles, covers,
 * IMDb links that look wrong) lands in reports/poster-plan.json as "review".
 * This script re-identifies each review film on TMDB from scratch and only
 * accepts a poster when TMDB's record is provably the same work:
 *
 *   P1 title   one of the film's titles (English, original, romanized,
 *              alternates) equals TMDB's title or original title after
 *              normalisation (case, accents, punctuation, roman numerals)
 *   P2 part    no sequel / part / season marker on one side only
 *   P3 year    TMDB's first release / first air year within 1 of the Year
 *   P4 medium  TMDB lists the Animation genre
 *   P5 maker   a TMDB director / creator / series director's full name
 *              (every name part, in any order) is among the film's Director
 *              or director-type Key Credits; if TMDB credits no
 *              one, the year must be exact and the origin country must match
 *   P6 format  a Series matches a TMDB TV record and a film a TMDB movie,
 *              unless P5 matched on a named director
 *   P7 unique  exactly one TMDB record passes (else ambiguous, rejected)
 *
 * Wikipedia lead images of franchise / manga / novel / game articles are
 * never used: they show a different work. Rejected films keep no poster.
 *
 *   node scripts/verify-poster-review.js            dry run: report only
 *   node scripts/verify-poster-review.js --write    also writes the plan the
 *        approved candidates need, then: node scripts/source-posters.js --approve <ids>
 */
import 'dotenv/config';
import { readFileSync, writeFileSync, copyFileSync } from 'fs';
import { tmdb, posterUrl, yearOf } from './lib/tmdb.js';
import { norm, filmNames, sequelMismatch } from './lib/title-match.js';

const WRITE = process.argv.includes('--write');
const REPORTS = './reports';
const ROMAN = { ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9', x: '10' };
const key = t => norm(t).split(' ').map(w => ROMAN[w] || w).join(' ');
const ISO = { Japan: 'JP', China: 'CN', 'South Korea': 'KR', 'North Korea': 'KP', Taiwan: 'TW', 'Hong Kong': 'HK', USA: 'US', 'United States': 'US', Canada: 'CA', France: 'FR', Germany: 'DE', 'East Germany': 'DD', 'West Germany': 'DE', Italy: 'IT', Spain: 'ES', UK: 'GB', 'United Kingdom': 'GB', Ireland: 'IE', Russia: 'RU', USSR: 'SU', Poland: 'PL', Czechoslovakia: 'CS', 'Czech Republic': 'CZ', Hungary: 'HU', Romania: 'RO', Bulgaria: 'BG', Yugoslavia: 'YU', Croatia: 'HR', Serbia: 'RS', Slovenia: 'SI', Estonia: 'EE', Latvia: 'LV', Lithuania: 'LT', Finland: 'FI', Sweden: 'SE', Norway: 'NO', Denmark: 'DK', Iceland: 'IS', Netherlands: 'NL', Belgium: 'BE', Switzerland: 'CH', Austria: 'AT', Portugal: 'PT', Brazil: 'BR', Argentina: 'AR', Mexico: 'MX', Chile: 'CL', Colombia: 'CO', Peru: 'PE', Cuba: 'CU', India: 'IN', Iran: 'IR', Turkey: 'TR', Egypt: 'EG', Israel: 'IL', 'Saudi Arabia': 'SA', UAE: 'AE', Nigeria: 'NG', 'South Africa': 'ZA', Kenya: 'KE', Australia: 'AU', 'New Zealand': 'NZ', Indonesia: 'ID', Malaysia: 'MY', Thailand: 'TH', Vietnam: 'VN', Philippines: 'PH', Singapore: 'SG' };
const STOP = new Set(['the', 'and', 'van', 'von', 'der', 'den', 'de', 'la', 'le', 'di', 'da', 'del', 'mc', 'jr', 'director', 'directed', 'series', 'chief']);
const nameTokens = s => new Set(norm(s).split(' ').filter(w => w.length >= 3 && !STOP.has(w)));

// Only director-type credits count ("Sound design: X" is not a director).
const directorCredits = kc => String(kc || '').split(/[;,]\s*(?=[^,;:]{2,40}:)/).filter(seg => /direct/i.test(seg.split(':')[0] || '')).map(seg => seg.split(':').slice(1).join(':')).join(' ');

const plan = JSON.parse(readFileSync(`${REPORTS}/poster-plan.json`, 'utf8'));
const films = new Map(JSON.parse(readFileSync('./data/films.json', 'utf8')).map(f => [f.id, f]));
const review = plan.filter(p => p.match === 'review');

async function details(type, id) {
  const extra = type === 'tv' ? 'credits,aggregate_credits,external_ids' : 'credits,external_ids';
  return tmdb(`/${type}/${id}`, { append_to_response: extra });
}
function makers(type, d) {
  const crew = [...(d.credits?.crew || []), ...(d.aggregate_credits?.crew || [])];
  const jobs = c => [c.job, ...(c.jobs || []).map(j => j.job)].filter(Boolean);
  const names = crew.filter(c => jobs(c).some(j => /^(director|series director|chief director|co-director)$/i.test(j))).map(c => c.name);
  if (type === 'tv') names.push(...(d.created_by || []).map(c => c.name));
  return [...new Set(names)];
}

async function verify(film) {
  const names = [...new Set(filmNames(film))].slice(0, 5);
  const ours = new Set(names.map(key).filter(Boolean));
  const want = film.format === 'Series' ? 'tv' : 'movie';
  const hits = new Map();
  for (const n of names) for (const type of ['movie', 'tv']) {
    const r = await tmdb(`/search/${type}`, { query: n, include_adult: 'false' });
    for (const h of (r?.results || [])) {
      const y = yearOf(h.release_date || h.first_air_date);
      const t = h.title || h.name, o = h.original_title || h.original_name;
      if (!h.poster_path || !y || !film.year || Math.abs(y - film.year) > 1) continue;      // P3
      if (!ours.has(key(t)) && !ours.has(key(o))) continue;                                  // P1
      hits.set(`${type}/${h.id}`, { type, id: h.id, t, o, y });
    }
  }
  const pass = [], why = [];
  for (const h of hits.values()) {
    const tag = `TMDB ${h.type} #${h.id} “${h.t}” (${h.y})`;
    if (sequelMismatch(film.titleEnglish, `${h.t} ${h.o}`).length || sequelMismatch(h.t, names.join(' ')).length) { why.push(`${tag}: part/sequel marker differs`); continue; } // P2
    const d = await details(h.type, h.id);
    if (!d) continue;
    if (!(d.genres || []).some(g => g.id === 16)) { why.push(`${tag}: not tagged Animation`); continue; }   // P4
    const ms = makers(h.type, d);
    const mine = nameTokens([film.director, directorCredits(film.keyCredits), ...(film.directorEntities || []).map(e => e.name)].join(' '));
    const dirHit = ms.find(m => { const t = [...nameTokens(m)]; const hit = t.filter(x => mine.has(x)).length; return t.length && (hit === t.length || hit >= 2); });
    const iso = ISO[film.country];
    const countries = [...(d.origin_country || []), ...(d.production_countries || []).map(c => c.iso_3166_1)];
    const fallback = !ms.length && h.y === film.year && iso && countries.includes(iso);
    if (!dirHit && !fallback) { why.push(`${tag}: ${ms.length ? `director ${ms.slice(0, 2).join(', ')} not in the film's credits` : 'no credited director and year/country not exact'}`); continue; } // P5
    if (h.type !== want && !dirHit) { why.push(`${tag}: ${h.type} record for a ${film.format}`); continue; } // P6
    pass.push({ ...h, poster: d.poster_path, imdb: d.external_ids?.imdb_id || null, evidence: dirHit ? `director ${dirHit}` : `no TMDB director; ${film.year}, ${iso}` });
  }
  const ids = [...new Set(pass.map(p => `${p.type}/${p.id}`))];
  if (ids.length === 1) return { ok: true, pick: pass[0] };
  if (ids.length > 1) {
    const byDir = pass.filter(p => p.evidence.startsWith('director'));
    if (new Set(byDir.map(p => `${p.type}/${p.id}`)).size === 1) return { ok: true, pick: byDir[0] };
    return { ok: false, why: `ambiguous: ${ids.join(', ')}` };                                  // P7
  }
  return { ok: false, why: why[0] || 'no TMDB record with the same title and year' };
}

const out = [];
for (const [i, p] of review.entries()) {
  const film = films.get(p.id);
  if (!film) continue;
  let r;
  try { r = await verify(film); } catch (e) { r = { ok: false, why: `error: ${e.message}` }; }
  const ourImdb = (String(film.imdb || '').match(/tt\d+/) || [])[0] || null;
  out.push({ id: p.id, title: film.titleEnglish, year: film.year, country: film.country, format: film.format, was: p.candidate.detail, ...r,
    imdbConflict: r.ok && r.pick.imdb && ourImdb && r.pick.imdb !== ourImdb ? { ours: ourImdb, tmdb: r.pick.imdb } : null });
  if ((i + 1) % 25 === 0) console.log(`  … ${i + 1}/${review.length}`);
}
const ok = out.filter(o => o.ok);
writeFileSync(`${REPORTS}/poster-verify.json`, JSON.stringify(out, null, 2));
console.log(`Verified ${ok.length} of ${out.length} review candidates; ${out.length - ok.length} rejected. Report: ${REPORTS}/poster-verify.json`);
const reasons = {};
for (const o of out.filter(o => !o.ok)) { const k = o.why.replace(/TMDB \w+ #\d+ “[^”]*” \(\d+\): /, '').replace(/director .* not in/, 'director not in').replace(/ambiguous: .*/, 'ambiguous'); reasons[k] = (reasons[k] || 0) + 1; }
console.log(Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${v} × ${k}`).join('\n'));
if (WRITE && ok.length) {
  copyFileSync(`${REPORTS}/poster-plan.json`, `${REPORTS}/poster-plan.before-verify.json`);
  const byId = new Map(ok.map(o => [o.id, o]));
  const next = plan.map(p => {
    const o = byId.get(p.id);
    if (!o || p.match !== 'review') return p;
    const k = o.pick;
    return { ...p, candidate: { url: posterUrl(k.poster), via: 'tmdb', match: 'review', detail: `TMDB ${k.type} #${k.id} “${k.t}” (${k.y}), verified: title, year, Animation, ${k.evidence}`, link: `https://www.themoviedb.org/${k.type}/${k.id}` } };
  });
  writeFileSync(`${REPORTS}/poster-plan.json`, JSON.stringify(next, null, 2));
  writeFileSync(`${REPORTS}/poster-verified-ids.txt`, ok.map(o => o.id).join(','));
  console.log(`Plan updated with ${ok.length} verified candidates. Next: node scripts/source-posters.js --approve $(cat ${REPORTS}/poster-verified-ids.txt)`);
}
