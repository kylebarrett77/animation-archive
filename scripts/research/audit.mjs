#!/usr/bin/env node
/**
 * audit.mjs — pick previously entered works and brief independent verifiers (the pipeline catching its own mistakes).
 *
 *   node scripts/research/audit.mjs [--size 6] [--per 3]
 *   → reports/research/audits/<stamp>/audit-brief-K.md   (one per verifier agent; each writes audit-K.json)
 *
 * Picks works the pipeline entered (from promote logs) that were never audited, skipping the most recent session,
 * weighted towards high-confidence entries (they make the strongest claims) and spread across countries. Each
 * brief lists the core facts to re-verify and the hosts the original researcher used: the verifier must confirm
 * or contradict each fact from OTHER sources, native-language first. audit-apply.mjs then acts on the verdicts.
 */
import { readdirSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'fs';
import { getNotion } from '../lib/notion.js';
import { loadEnv, WORK_DIR, plain, hostOf, stamp } from './lib.mjs';
import { offLimitsFor } from './archive-search.mjs';

loadEnv();
const a = process.argv.slice(2); const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
const SIZE = Number(opt('--size', 6)), PER = Number(opt('--per', 3));
const AUD = `${WORK_DIR}/audits`; mkdirSync(AUD, { recursive: true });
const auditedPath = `${AUD}/audited.json`; const audited = new Set(existsSync(auditedPath) ? JSON.parse(readFileSync(auditedPath, 'utf8')) : []);

// pipeline-entered works, with the session and the draft they came from
const logs = readdirSync(WORK_DIR).filter(f => /^promote-session\d+-.*Z\.json$/.test(f));
const entered = [];
for (const f of logs) {
  const l = JSON.parse(readFileSync(`${WORK_DIR}/${f}`, 'utf8'));
  for (const film of l.films || []) if (film.page) entered.push({ page: film.page, title: film.film, session: Number(l.session), confidence: film.confidence, draft: l.file });
}
const latest = Math.max(...entered.map(e => e.session));
const pool = entered.filter(e => !audited.has(e.page) && e.session < latest);
if (!pool.length) { console.log('Nothing to audit: every entered work from earlier sessions has been audited.'); process.exit(0); }

// Fetch details, then pick: high confidence first, one per country before repeating, oldest sessions first among equals
const n = getNotion(); const rank = { '★★★★★': 0, '★★★★': 1, '★★★': 2, '★★': 3, '★': 4 };
pool.sort((x, y) => (rank[x.confidence] ?? 5) - (rank[y.confidence] ?? 5) || x.session - y.session);
const picked = []; const countries = new Map();
for (const e of pool) {
  if (picked.length >= SIZE) break;
  const p = await n.pages.retrieve({ page_id: e.page }).catch(() => null); if (!p || p.in_trash) continue;
  const P = p.properties; const c = P.Country?.select?.name || '?';
  if ((countries.get(c) || 0) >= Math.ceil(SIZE / 3)) continue;   // spread across countries
  countries.set(c, (countries.get(c) || 0) + 1);
  // the original researcher's sources (to avoid as confirmation)
  let hosts = [];
  try { const d = JSON.parse(readFileSync(e.draft, 'utf8')); const film = (d.films || []).find(x => x.properties?.['Title (English)'] === plain(P['Title (English)']) || x.queueTitle === e.title);
    hosts = [...new Set((film?.sources || []).map(s => hostOf(String(s.url || '').replace(/^https?:\/\/web\.archive\.org\/web\/[^/]+\//, ''))).filter(Boolean))]; } catch {}
  picked.push({ ...e, country: c, facts: { 'Title (English)': plain(P['Title (English)']), 'Original Title': plain(P['Original Title']), Year: P.Year?.number, Country: c,
    Director: plain(P.Director), Studio: plain(P.Studio), Format: P.Format?.select?.name, Runtime: plain(P.Runtime) }, avoid: hosts });
}

const dir = `${AUD}/${stamp()}`; mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/picked.json`, JSON.stringify(picked, null, 1));
const groups = []; for (let i = 0; i < picked.length; i += PER) groups.push(picked.slice(i, i + PER));
groups.forEach((g, gi) => {
  const out = `${dir}/audit-${gi + 1}.json`;
  const md = `You are an independent fact-checker for a curated animation archive. Re-verify the core facts of ${g.length} works that were entered earlier by a different researcher. Do NOT write to Notion or edit code: write only ${out}.

**Method:** for each fact, find confirmation or contradiction in sources OTHER than the hosts the original researcher used (listed per work). Search in the work's own language and script first: national film archives and databases, festival catalogues, contemporary press (Wayback), Google Books. Then search in English as well: a fact only English sources can confirm is still confirmed. Query archives directly with \`node --env-file-if-exists=.env scripts/research/archive-search.mjs "<original title>" --country "<country>" --with "<director>" --year <year>\` (run from the repo root; ERROR or SKIPPED means not searched).${offLimitsFor(g.map(w => w.country)) ? ` Do not fetch ${offLimitsFor(g.map(w => w.country))}: they refuse automated access.` : ''} One strong primary source (a national archive record, the festival's own catalogue) outweighs several aggregators. Wikipedia, IMDb, TMDB and Letterboxd don't count as independent confirmation on their own.

**Verdicts:** "confirmed" (an independent source agrees), "contradicted" (independent sources disagree; give the value they support in "correct"), "unverified" (you found nothing independent either way; say what you searched). Be strict: a plausible value with no independent source is "unverified", not "confirmed".

${g.map((w, i) => `### ${i + 1}. ${w.facts['Title (English)']} (page ${w.page})
- Entered in Session ${w.session}, confidence ${w.confidence || '?'}
- Facts: ${Object.entries(w.facts).filter(([k]) => k !== 'Title (English)').map(([k, v]) => `${k}: ${v ?? '—'}`).join(' · ')}
- Original researcher's hosts (find OTHER sources): ${w.avoid.join(', ') || 'unknown'}`).join('\n\n')}

**Write** ${out} as JSON:
\`\`\`json
[ { "page": "<page id>", "title": "...", "claims": [
    { "field": "Year|Original Title|Country|Director|Studio|Format|Runtime", "value": "<as recorded>", "verdict": "confirmed|contradicted|unverified",
      "correct": "<bare value in the recorded format, e.g. 1972 or ~18 min; reasoning goes in note>", "note": "<variants, caveats>", "evidence": [ { "name": "...", "url": "https://…", "says": "…", "language": "…" } ], "searched": "<if unverified>" } ] } ]
\`\`\`
Check every listed fact for every work. Finish with a one-line tally per work (confirmed / contradicted / unverified).`;
  writeFileSync(`${dir}/audit-brief-${gi + 1}.md`, md);
});
console.log(`Audit batch ${dir}: ${picked.length} works in ${groups.length} brief(s):`);
for (const w of picked) console.log(`  S${w.session} ${w.confidence || '?'} ${w.country.padEnd(13)} ${w.facts['Title (English)']}`);
console.log(`Briefs: ${groups.map((_, i) => `${dir}/audit-brief-${i + 1}.md`).join(', ')}\nThen: node scripts/research/audit-apply.mjs ${dir}`);
