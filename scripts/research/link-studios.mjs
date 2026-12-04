#!/usr/bin/env node
/**
 * link-studios.mjs — fill an empty "Studio (Link)" relation on Films from the film's Studio text.
 * A film with studio text but no relation shows unlinked credits on the site and is missing from its
 * studio's page, so the pipeline should close that gap itself.
 *
 *   node scripts/research/link-studios.mjs            # dry run: report what would be linked and what is unresolved
 *   node scripts/research/link-studios.mjs --write    # apply
 *
 * Only films whose relation is EMPTY are touched (filling an empty field never overrides curation), and
 * the Studio text itself is never edited. Each credit in the text (split on , ; and spaced " / ", with
 * " — description" tails and bracketed notes dropped, the same rules as the site build) resolves to a
 * Studios page by exact name, a spelling variant (accents, ō/ou, word order) or a native-script name.
 * Names that are other names of an existing studio go in ALIASES below, each checked against a source
 * before it is added. A film is linked only when EVERY credit resolves, so a partial relation never
 * hides a studio the text names. Ambiguous and unknown names are reported for research.
 * Every page is re-read before writing; every write is logged in reports/research/links/.
 */
import { writeFileSync, mkdirSync } from 'fs';
import { getNotion, queryAll } from '../lib/notion.js';
import { loadEnv, DB, WORK_DIR, stamp, plain, entityIndex, resolve } from './lib.mjs';

loadEnv();
const WRITE = process.argv.includes('--write');
const n = getNotion();
const OUT = `${WORK_DIR}/links`; mkdirSync(OUT, { recursive: true });

/**
 * Other names of studios that already have a page: credit text => Studios page name.
 * Add an entry only after checking a source that the two names are the same company.
 */
export const ALIASES = {
  // en.wikipedia.org/wiki/Brothers_Quay: "In 1980, the trio formed Koninck Studios"; later films credit
  // "Atelier Koninck QBFZ, London". The archive's page records both as other names of the company.
  'Koninck Studios': 'Koninck International',
  'Atelier Koninck': 'Koninck International',
  // en.wikipedia.org/wiki/Eiken_(studio): "formerly known as Television Corporation of Japan"; TCJ-era works.
  'TCJ': 'Eiken',
  // en.wikipedia.org/wiki/Institute_for_the_Intellectual_Development_of_Children_and_Young_Adults: "better known as Kanoon".
  'Kanoon': 'IIDCYA (Kanoon)',
  // en.wikipedia.org/wiki/Shanghai_Animation_Film_Studio: the animation team "transferred to Shanghai" in 1950
  // and was set up as Shanghai Animation Film Studio in 1957; the Art Film Group was that team's name in between.
  'Shanghai Film Studio Art Film Group': 'Shanghai Animation Film Studio',
};

/** Same splitting rules as splitStudioCredits in scripts/build-site.js. */
export function splitStudioCredits(s) {
  const out = []; let depth = 0, cur = '';
  const src = String(s || '').replace(/&amp;/g, '&').replace(/\s+\/\s+/g, ';');
  for (const ch of src) {
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    if (depth === 0 && (ch === ',' || ch === ';')) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map(x => x.replace(/\s+[—–]\s.*$/, '').trim()).filter(Boolean)
    .map(raw => ({ raw, name: raw.replace(/\s*[(\[][^)\]]*([)\]]|$)/g, '').replace(/[)\]]+/g, '').replace(/\s+/g, ' ').trim() }))
    .filter(c => c.name.length > 1 && !/^(various|unknown|independent|self-produced|n\/?a|none|tba|tbd)$/i.test(c.name));
}

const idx = (await entityIndex()).studios;
const byName = new Map(idx.list.map(e => [e.name, e]));
function resolveCredit(c) {
  const alias = ALIASES[c.name] || ALIASES[c.raw];
  if (alias) return byName.has(alias) ? { status: 'alias', entity: byName.get(alias) } : { status: 'missing', note: `alias target "${alias}" not found` };
  // Try the full text first (keeps a native name in brackets for native matching), then the cleaned name.
  for (const name of [c.raw, c.name]) {
    const r = resolve(idx, name);
    if (r.status === 'exact' || r.status === 'variant') return r;
    if (r.status === 'ambiguous') return r;
  }
  return { status: 'missing' };
}

const films = await queryAll(DB.films);
const report = { date: new Date().toISOString(), write: WRITE, linked: [], partial: [], unresolved: {}, ambiguous: {} };
for (const p of films) {
  const rel = p.properties['Studio (Link)']?.relation || [];
  const text = plain(p.properties.Studio);
  if (rel.length || !text.trim()) continue;
  const title = plain(Object.values(p.properties).find(x => x.type === 'title'));
  const credits = splitStudioCredits(text);
  if (!credits.length) continue;
  const res = credits.map(c => ({ c, r: resolveCredit(c) }));
  for (const { c, r } of res) {
    if (r.status === 'missing') (report.unresolved[c.name] ||= []).push(title);
    if (r.status === 'ambiguous') report.ambiguous[c.name] = r.candidates.map(e => e.name);
  }
  const ok = res.filter(x => x.r.entity);
  const entry = { id: p.id, title, text, studios: ok.map(x => ({ credit: x.c.name, page: x.r.entity.name, id: x.r.entity.id, how: x.r.status })) };
  if (ok.length === res.length) report.linked.push(entry);
  else if (ok.length) report.partial.push({ ...entry, missing: res.filter(x => !x.r.entity).map(x => x.c.name) });
}

if (WRITE) {
  for (const e of report.linked) {
    const fresh = await n.pages.retrieve({ page_id: e.id });               // re-read: someone may have linked it meanwhile
    if ((fresh.properties['Studio (Link)']?.relation || []).length) { e.skipped = 'relation filled since the dry run'; continue; }
    const ids = [...new Set(e.studios.map(s => s.id))];
    await n.pages.update({ page_id: e.id, properties: { 'Studio (Link)': { relation: ids.map(id => ({ id })) } } });
    e.written = true;
  }
}

const file = `${OUT}/link-studios-${stamp()}${WRITE ? '' : '-dry'}.json`;
writeFileSync(file, JSON.stringify(report, null, 2));
const unresolved = Object.entries(report.unresolved).sort((a, b) => b[1].length - a[1].length);
console.log(`${report.linked.length} films ${WRITE ? 'linked' : 'linkable'} (every credit resolves); ${report.partial.length} partly resolvable (left alone).`);
console.log(`${unresolved.length} unresolved names, ${Object.keys(report.ambiguous).length} ambiguous.`);
for (const [name, t] of unresolved.slice(0, 40)) console.log(`  ${String(t.length).padStart(3)}  ${name}`);
for (const [name, c] of Object.entries(report.ambiguous)) console.log(`  ambiguous: ${name} => ${c.join(' | ')}`);
console.log(`Report: ${file}${WRITE ? '' : '  (dry run: nothing written)'}`);
