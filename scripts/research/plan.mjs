#!/usr/bin/env node
/**
 * plan.mjs — propose the next research batch, with reasons (Research Engine: planner).
 *
 *   node scripts/research/plan.mjs                 # top countries and the suggested 10-work batch
 *   node scripts/research/plan.mjs --size 10 --show 15
 *   node scripts/research/plan.mjs --country USA --size 20 --per 5   # one country's Queue only, mainstream penalty off
 *
 * Ranks New Queue items by the archive's priority rule (Research Rules: "Prioritise works whose real-world
 * documentation is scattered or missing"):
 *   coverage gap      countries with few Films entries rise (log-scaled)
 *   scarcity          works with no or few Wikipedia articles rise; mainstream US/JP TV sinks
 *   priority          Queue High/Medium/Low
 *   provenance        Queue batches whose notes research keeps overturning are flagged (not hidden)
 *   yield             works from source batches that research mostly discarded or found duplicated rank lower
 *                     (score × 0.7–1.0 by the batch's validated share, once 10+ of its items are decided)
 * When the top countries' Queues run short, it also recommends the discovery step to take next, ordered by
 * each strategy's measured yield × gap value (per country when it has history there).
 * Batches are one country per brief (native-language research depends on it): the top country fills
 * the batch, two briefs of 5; if it has fewer than the batch size, the next country fills the rest.
 * Prints the brief.mjs command to run. Writes nothing to Notion.
 */
import { readdirSync, readFileSync, existsSync } from 'fs';
import { queryAll } from '../lib/notion.js';
import { loadEnv, DB, WORK_DIR, plain, filmsIndex, rulesIndex, queueReliability, batchOf, discoveryYield, AUTOMATED, gapValue, discoveryRuns, countrySlug, DRY_DAYS } from './lib.mjs';

loadEnv();
const a = process.argv.slice(2); const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
const SIZE = Number(opt('--size', 10)), SHOW = Number(opt('--show', 12));
// --country targets one country's Queue (e.g. the parked US/Japanese items). The mainstream-TV penalty exists to keep
// the default planner on under-documented work; an explicit --country run is a decision to research that country, so
// it is off there. --per sets works per brief (well-documented batches can take more).
const ONLY = opt('--country', null), PER_OPT = Number(opt('--per', 5));
// Kill switch: an Active rule titled "PAUSE …" in Research Rules stops every cycle at the planning step.
const pause = (await rulesIndex()).find(r => r.status === 'Active' && /^PAUSE/i.test(r.rule));
if (pause) { console.log(`Automation paused by Research Rules: "${pause.rule}". Set it to Retired to resume.`); process.exit(3); }
const films = await filmsIndex();
const have = {}; for (const f of films) have[f.country || '?'] = (have[f.country || '?'] || 0) + 1;
const queue = (await queryAll(DB.queue)).map(p => ({ id: p.id, title: plain(p.properties.Title), status: p.properties.Status?.select?.name, country: p.properties.Country?.select?.name,
  format: p.properties.Format?.select?.name, prio: p.properties.Priority?.select?.name, src: plain(p.properties['Source Found']), notes: plain(p.properties['Research Notes']),
  created: p.created_time.slice(0, 10), linked: (p.properties['Film DB Entry']?.relation || []).length }));
// Items already briefed in a session folder (research in progress, not yet promoted) are skipped.
const inProgress = new Set(existsSync(WORK_DIR) ? readdirSync(WORK_DIR).filter(x => /^session\d+$/.test(x) && existsSync(`${WORK_DIR}/${x}/precheck.json`))
  .flatMap(x => JSON.parse(readFileSync(`${WORK_DIR}/${x}/precheck.json`, 'utf8')).map(p => p.queue?.id)).filter(Boolean) : []);
const fresh = queue.filter(q => q.status === 'New' && !q.linked && !inProgress.has(q.id) && !/session 46/i.test(q.src) && q.country && (!ONLY || q.country === ONLY));

// Provenance: Queue-note accuracy per creation date, from review stats of past sessions (queue deltas per work).
const deltasByQueueTitle = new Map();
if (existsSync(WORK_DIR)) for (const d of readdirSync(WORK_DIR).filter(x => /^session\d+$/.test(x)))
  for (const f of readdirSync(`${WORK_DIR}/${d}`).filter(x => /^review-\d+\.json$/.test(x)))
    for (const s of JSON.parse(readFileSync(`${WORK_DIR}/${d}/${f}`, 'utf8')).stats || []) deltasByQueueTitle.set(s.work, s.queueDeltas || 0);

const PRIO = { High: 1, Medium: 0.6, Low: 0.3 };
const yields = discoveryYield(queue, have);
const yieldFactor = src => { const y = yields.get(batchOf(src)); return y && y.decided >= 10 ? 0.7 + 0.3 * y.yield : 1; };
const MAINSTREAM = q => !ONLY && q.format === 'Series' && ['USA', 'Japan'].includes(q.country);
const scored = fresh.map(q => {
  const links = Number((q.notes.match(/(\d+) Wikipedia\(s\)/) || [])[1] ?? NaN);   // discovery notes record sitelinks
  const gap = gapValue(have[q.country]);                                               // 0 films → 1.0, 10 → .28, 800 → .10
  const scarcity = MAINSTREAM(q) ? 0 : Number.isFinite(links) ? 1 / (1 + links / 3) : 0.5;
  const yf = yieldFactor(q.src);
  const score = (0.5 * gap + 0.3 * scarcity + 0.2 * (PRIO[q.prio] ?? 0.5)) * yf;
  return { ...q, links, gap, scarcity, yf, score };
}).sort((x, y) => y.score - x.score);

const byCountry = new Map(); for (const q of scored) byCountry.set(q.country, [...(byCountry.get(q.country) || []), q]);
const countries = [...byCountry.entries()].map(([c, items]) => ({ c, n: items.length, films: have[c] || 0, top: items[0].score, mean: items.reduce((s, x) => s + x.score, 0) / items.length }))
  .sort((x, y) => y.top - x.top);
console.log(`New Queue items considered: ${fresh.length} across ${countries.length} countries (${inProgress.size} in briefed sessions skipped).\n`);
console.log('Country            Films  New  Top score');
for (const c of countries.slice(0, SHOW)) console.log(`${c.c.padEnd(18)} ${String(c.films).padStart(5)} ${String(c.n).padStart(4)}  ${c.top.toFixed(2)}`);

// One country per brief: fill briefs of up to 5 from the top-ranked countries until the batch is full.
const PER = PER_OPT; const briefs = [];
for (const c of countries) {
  const items = [...byCountry.get(c.c)];
  while (items.length && briefs.reduce((n, b) => n + b.length, 0) < SIZE && briefs.length < Math.ceil(SIZE / PER) + 1) briefs.push(items.splice(0, PER));
  if (briefs.length >= Math.ceil(SIZE / PER) + 1 || briefs.reduce((n, b) => n + b.length, 0) >= SIZE) break;
}
const batch = briefs.flat();
console.log(`\nSuggested batch (${batch.length}), one country per brief: ${briefs.map((b, i) => `brief ${i + 1} = ${b[0].country} (${b.length})`).join(', ')}`);
for (const q of batch) console.log(`  ${q.score.toFixed(2)}  ${q.country.padEnd(14)} ${(q.format || '?').padEnd(7)} ${q.title}${Number.isFinite(q.links) ? `  [${q.links} wiki]` : ''}`);
// Queue reliability per import batch (from past review stats): shown so the lead knows which notes to distrust.
const rel = queueReliability(); const batches = [...new Set(batch.map(q => batchOf(q.src)))];
console.log('\nQueue-note reliability for these batches (researched works with a fact overturned):');
for (const b of batches) { const r = rel.get(b); console.log(`  ${b}: ${r ? `${Math.round(100 * r.overturned / r.works)}% of ${r.works}` : 'no history yet'}`); }

// Discovery: strategies ranked by what their Queue items actually became (yield × gap value).
const pct = v => v == null ? '  —' : `${String(Math.round(100 * v)).padStart(3)}%`;
console.log('\nDiscovery yield (Queue items once researched):  strategy  decided  validated  duplicate  gap value  open');
for (const name of AUTOMATED) { const y = yields.get(name);
  console.log(`  ${name.padEnd(22)} ${String(y?.decided || 0).padStart(4)}   ${pct(y?.yield)}      ${pct(y?.dup)}      ${y?.gap != null ? y.gap.toFixed(2) : '  —'}     ${y?.open || 0}`); }
const LADDER = { 'Wikidata discovery': c => `node scripts/research/discover.mjs --country "${c}"`,
  'Filmography discovery': c => `node scripts/research/discover-sources.mjs --filmography --country "${c}"`,
  'List discovery': c => `node scripts/research/discovery-brief.mjs --country "${c}"   (then a discovery agent; then discover-sources.mjs --from <file> --country "${c}")` };
// Expected value of a strategy for a country: 0 if it ran dry there within DRY_DAYS; above all others if an unreviewed
// list is waiting; else its yield there (5+ decided), else overall (5+ decided), else a neutral 0.5 prior (worth trying).
const runs = discoveryRuns(); const ageDays = d => (Date.now() - Date.parse(d)) / 864e5;
const ev = (name, c) => { const run = runs.get(`${countrySlug(c)}|${name}`);
  if (run && !run.dry) return { v: 2, why: `${run.fresh} candidates waiting since ${run.date}: review ${run.file} and --add` };
  if (run && ageDays(run.date) < DRY_DAYS) return { v: 0, why: `ran dry ${run.date}` };
  const y = yields.get(name); const here = y?.byCountry.get(c);
  const v = here && here.decided >= 5 ? here.validated / here.decided : y && y.decided >= 5 ? y.yield : 0.5;
  return { v, why: `${Math.round(100 * v)}%${run ? `, last run ${run.date}` : ', not tried here'}` }; };
const short = [...new Set([...countries.slice(0, SHOW).filter(c => c.n < 5).map(c => c.c),
  ...Object.entries(have).filter(([c]) => c !== '?' && !byCountry.has(c)).sort((x, y) => x[1] - y[1]).slice(0, 3).map(([c]) => c)])].slice(0, 5);
if (short.length) {
  console.log('\nQueues running short (fewer than 5 New items, or none, in a gap country): discovery to run next, best expected yield first');
  for (const c of short) { const order = AUTOMATED.map(n => ({ n, ...ev(n, c) })).sort((x, y) => y.v - x.v);
    console.log(`  ${c} (${have[c] || 0} films, ${byCountry.get(c)?.length || 0} New): ${order.map(o => `${o.n.split(' ')[0]} [${o.why}]`).join(' > ')}`);
    console.log(order[0].v > 0 ? `    ${order[0].v === 2 ? `review ${order[0].why.split('review ')[1]}` : LADDER[order[0].n](c)}` : '    every strategy ran dry recently: research the remaining Queue, or widen List discovery to new sources'); }
}
console.log(`\nRun:\n  node scripts/research/brief.mjs --batch session<N> --groups ${briefs.map(b => b.length).join(',')} ${batch.map(q => JSON.stringify(q.title)).join(' ')}`);
