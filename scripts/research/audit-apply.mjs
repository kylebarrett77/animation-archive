#!/usr/bin/env node
/**
 * audit-apply.mjs — act on independent verifiers' verdicts (see audit.mjs).
 *
 *   node scripts/research/audit-apply.mjs reports/research/audits/<stamp> [--dry]
 *
 * For each contradicted fact:
 *   - 2+ independent sources (distinct hosts, none of the original researcher's) AND the page is pipeline-owned
 *     (last edited by this integration) AND the field is a plain value (Year, Runtime, Format, Original Title)
 *     → corrected in place, with a dated "[Audit]" note giving the old value and the sources;
 *   - otherwise → a dated "DISPUTED (Audit)" note; the original stays (precedent: never overwrite on thin or
 *     human-curated ground).
 * Two or more core facts left "unverified" on a ★★★★/★★★★★ pipeline-owned page lower Confidence one step (noted).
 * Results go to <dir>/results.json (read by log-session.mjs --audit and learn.mjs); pages are marked audited.
 */
import { readdirSync, readFileSync, existsSync, writeFileSync } from 'fs';
import { getNotion } from '../lib/notion.js';
import { loadEnv, WORK_DIR, plain, hostOf, today, schemaOptions } from './lib.mjs';

loadEnv();
const dir = process.argv[2]; const DRY = process.argv.includes('--dry');
if (!dir || !existsSync(dir)) { console.error('usage: audit-apply.mjs <audit dir> [--dry]'); process.exit(2); }
const picked = JSON.parse(readFileSync(`${dir}/picked.json`, 'utf8')); const byPage = new Map(picked.map(p => [p.page, p]));
const verdicts = readdirSync(dir).filter(f => /^audit-\d+\.json$/.test(f)).flatMap(f => JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')));
const n = getNotion(); const me = (await n.users.me({})).id; const schema = await schemaOptions();
const AUTO = new Set(['Year', 'Runtime', 'Format', 'Original Title']); const CORE = new Set(['Year', 'Director', 'Country', 'Format']);
const STEP = { '★★★★★': '★★★★', '★★★★': '★★★' };
// A correction is written only as a clean value in the archive's own format; anything else (prose, ranges with
// commentary, "recommend …") stays a DISPUTED note. Returns the clean value or null.
const clean = (field, v) => { const s = String(v ?? '').trim();
  if (field === 'Year') return /^\d{4}$/.test(s) ? s : null;
  if (field === 'Runtime') { const m = s.match(/^~?\d+(?:\s*[–-]\s*\d+)?\s*min\b(?:\s*\/\s*ep\b)?/); return m ? m[0].replace(/\s*[–-]\s*/, '–') : null; }
  if (field === 'Format') return (schema.films.Format || []).includes(s) ? s : null;
  if (field === 'Original Title') return s && s.length <= 200 && !/\b(recommend|sources?|or)\b|[()]/i.test(s) ? s : null;
  return null; };
const results = []; const t = s => ({ type: 'text', text: { content: String(s).slice(0, 1900) } });

for (const w of verdicts) {
  const pk = byPage.get(w.page); if (!pk) { results.push({ page: w.page, skipped: 'not in this audit batch' }); continue; }
  const page = await n.pages.retrieve({ page_id: w.page }); const owned = page.last_edited_by?.id === me; const P = page.properties;
  const notes = []; const updates = {}; let unverifiedCore = 0;
  for (const c of w.claims || []) {
    const avoid = new Set(pk.avoid || []);
    const indep = [...new Set((c.evidence || []).map(e => hostOf(String(e.url || '').replace(/^https?:\/\/web\.archive\.org\/web\/[^/]+\//, ''))).filter(h => h && !avoid.has(h)))];
    const row = { page: w.page, title: pk.facts['Title (English)'], country: pk.country, session: pk.session, field: c.field, value: c.value, verdict: c.verdict, correct: c.correct || null, independent: indep.length };
    if (c.verdict === 'unverified' && CORE.has(c.field)) unverifiedCore++;
    if (c.verdict === 'contradicted' && c.correct) {
      const src = (c.evidence || []).map(e => e.name || e.url).slice(0, 3).join('; ');
      const val = AUTO.has(c.field) ? clean(c.field, c.correct) : null;
      if (indep.length >= 2 && owned && val) {
        if (c.field === 'Year') updates.Year = { number: Number(val) };
        else if (c.field === 'Format') updates.Format = { select: { name: val } };
        else updates[c.field] = { rich_text: [t(val)] };
        notes.push(`[${today()} Audit] ${c.field} corrected from "${c.value}" to "${val}" (independent sources: ${src}).`);
        row.action = 'corrected'; row.correct = val;
      } else {
        notes.push(`[${today()} Audit] DISPUTED: ${c.field} is recorded as "${c.value}"; independent source(s) give "${c.correct}" (${src}). Original left unchanged${owned ? '' : ' (page edited by a person)'}; ${indep.length < 2 ? 'needs a second independent source' : 'review'}.`);
        row.action = 'disputed';
      }
    }
    results.push(row);
  }
  const conf = P.Confidence?.select?.name;
  if (unverifiedCore >= 2 && owned && STEP[conf]) {
    updates.Confidence = { select: { name: STEP[conf] } };
    notes.push(`[${today()} Audit] Confidence lowered ${conf} → ${STEP[conf]}: ${unverifiedCore} core facts could not be independently verified.`);
    results.push({ page: w.page, title: pk.facts['Title (English)'], country: pk.country, session: pk.session, field: 'Confidence', value: conf, verdict: 'lowered', correct: STEP[conf], action: 'lowered' });
  }
  if (notes.length && !DRY) {
    const rich = [...(P.Notes?.rich_text || [])]; rich.push(t(' ' + notes.join(' ')));
    await n.pages.update({ page_id: w.page, properties: { ...updates, Notes: { rich_text: rich.slice(0, 100) } } });
  }
}
if (!DRY) {
  writeFileSync(`${dir}/results.json`, JSON.stringify(results, null, 1));
  const auditedPath = `${WORK_DIR}/audits/audited.json`; const done = new Set(existsSync(auditedPath) ? JSON.parse(readFileSync(auditedPath, 'utf8')) : []);
  for (const v of verdicts) done.add(v.page); writeFileSync(auditedPath, JSON.stringify([...done], null, 1));
}
const claims = results.filter(r => r.verdict && r.verdict !== 'lowered'); const bad = claims.filter(r => r.verdict === 'contradicted');
console.log(`${DRY ? '[dry] ' : ''}Audited ${verdicts.length} works, ${claims.length} facts: ${claims.filter(r => r.verdict === 'confirmed').length} confirmed, ${bad.length} contradicted (${claims.length ? Math.round(100 * bad.length / claims.length) : 0}%), ${claims.filter(r => r.verdict === 'unverified').length} unverified.`);
for (const r of results.filter(r => r.action)) console.log(`  ${r.action.padEnd(9)} ${r.title}: ${r.field} "${r.value}" → "${r.correct}"`);
