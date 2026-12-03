#!/usr/bin/env node
/**
 * merge-entities.mjs — merge duplicate Director / Studio pages (the same person or studio entered twice
 * under romanization variants: "Gorō Taniguchi" / "Goro Taniguchi", "Shin'ichirō" / "Shinichirō").
 * A duplicate splits a filmography across two site pages, so the pipeline must fix it itself.
 *
 *   node scripts/research/merge-entities.mjs            # dry run: report the groups and the plan
 *   node scripts/research/merge-entities.mjs --write    # apply the safe merges
 *
 * Groups merged automatically are name variants only: the same name after folding accents, macrons and
 * long-vowel spellings (ō/ou/oo), apostrophes, a parenthesised native name, and name order.
 * Pages that share only a native-script name are listed for review, never merged automatically: a copied
 * Native Name field made "Masahiko Kubo" look like Li Keruo. After researching such a pair, merge it with
 *   --pair "Xu Jingda=>A Da"      (duplicate => page to keep; repeatable)
 *
 * Per group the page with the most films is kept (then the most filled fields, then the spelling with
 * diacritics). The duplicate's Films and Studios/Directors relations move to it (two-way relations, so
 * each film's Director/Studio link follows), its non-empty fields fill only the kept page's empty ones,
 * and the emptied duplicate goes to the Notion trash (restorable for 30 days). Each merge is appended to
 * scripts/research/merged-pages.json, from which the site build writes a 301 from the old page to the kept one.
 * Identity guard: a pair is skipped when both pages record a different Birth Year, Death Year or
 * Nationality (two people, not one). Every page involved is snapshotted before any write, and every write
 * is logged in reports/research/merges/.
 */
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'fs';
import { getNotion, queryAll } from '../lib/notion.js';
import { loadEnv, DB, WORK_DIR, stamp, plain } from './lib.mjs';

loadEnv();
const WRITE = process.argv.includes('--write');
const PAIRS = process.argv.flatMap((a, i) => a === '--pair' ? [process.argv[i + 1].split('=>').map(x => x.trim())] : []);
const IDENTITY = ['Birth Year', 'Death Year', 'Nationality', 'Country', 'Founded'];
const val = v => v?.type === 'number' ? v.number : v?.type === 'select' ? v.select?.name ?? null : null;
const n = getNotion();
const OUT = `${WORK_DIR}/merges`; mkdirSync(OUT, { recursive: true });

const fold = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
const base = s => fold(String(s).replace(/\([^)]*\)/g, ' ')).replace(/ou|oo/g, 'o').replace(/uu/g, 'u');
/** order-free key on letters only, so apostrophes and hyphens don't split a name ("Shin'ichirō" = "Shinichirō") */
const keyOf = s => base(s).replace(/['’ʼ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean).sort().join('').replace(/[^a-z0-9]/g, '');
const nativeOf = s => (String(s).match(/[぀-ヿ㐀-鿿가-힯]+/g) || []).join('');
const diacritics = s => (String(s).normalize('NFKD').match(/[̀-ͯ]/g) || []).length;

const KINDS = {
  directors: { db: DB.directors, links: ['Films', 'Studios'] },
  studios: { db: DB.studios, links: ['Films', 'Directors', 'Series/Universe'] },
};

async function fullRelation(page, prop) {
  const p = page.properties[prop];
  if (!p || p.type !== 'relation') return [];
  if (!p.has_more) return p.relation.map(r => r.id);
  const ids = []; let cursor;
  do {
    const r = await n.pages.properties.retrieve({ page_id: page.id, property_id: p.id, start_cursor: cursor });
    ids.push(...r.results.map(x => x.relation.id)); cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return ids;
}
const filled = v => {
  if (!v) return false;
  switch (v.type) {
    case 'rich_text': case 'title': return v[v.type].length > 0;
    case 'url': case 'number': case 'select': return v[v.type] != null;
    case 'multi_select': return v.multi_select.length > 0;
    case 'checkbox': return v.checkbox;
    default: return false;
  }
};
const copyable = v => {
  switch (v.type) {
    case 'rich_text': return { rich_text: v.rich_text.map(t => ({ type: 'text', text: { content: t.plain_text } })) };
    case 'url': return { url: v.url };
    case 'number': return { number: v.number };
    case 'select': return { select: { name: v.select.name } };
    case 'multi_select': return { multi_select: v.multi_select.map(o => ({ name: o.name })) };
    default: return null;
  }
};

const report = { date: new Date().toISOString(), write: WRITE, groups: [] };
const snapshot = [];
for (const [kind, cfg] of Object.entries(KINDS)) {
  const pages = await queryAll(cfg.db);
  const byKey = new Map(), byNative = new Map(), byName = new Map();
  for (const p of pages) {
    const name = plain(p.properties.Name); byName.set(name, p);
    const k = keyOf(name); if (k) byKey.set(k, [...(byKey.get(k) || []), p]);
    const nat = nativeOf(name) || nativeOf(plain(p.properties['Native Name'])); if (nat) byNative.set(nat, [...(byNative.get(nat) || []), p]);
  }
  const groups = [...byKey.values()].filter(g => g.length > 1);
  for (const [dup, keep] of PAIRS) if (byName.has(dup) && byName.has(keep)) groups.push([byName.get(keep), byName.get(dup)]);
  // native-only matches: report for research, don't merge
  const inGroup = new Set(groups.flat().map(p => p.id));
  for (const g of byNative.values()) {
    const rest = g.filter(p => !inGroup.has(p.id) || g.some(q => q.id !== p.id && keyOf(plain(q.properties.Name)) !== keyOf(plain(p.properties.Name))));
    const names = [...new Set(rest.map(p => plain(p.properties.Name)))];
    if (names.length > 1 && new Set(names.map(keyOf)).size > 1) (report.review ||= []).push({ kind, native: nativeOf(plain(rest[0].properties.Name)) || nativeOf(plain(rest[0].properties['Native Name'])), names });
  }
  const seen = new Set();
  for (const group of groups) {
    const uniq = [...new Map(group.map(p => [p.id, p])).values()];
    if (uniq.length < 2) continue;
    const sig = uniq.map(p => p.id).sort().join('|'); if (seen.has(sig)) continue; seen.add(sig);
    const info = [];
    for (const p of uniq) {
      const rel = {}; for (const l of cfg.links) rel[l] = await fullRelation(p, l);
      info.push({ page: p, name: plain(p.properties.Name), rel, films: rel.Films.length,
        fields: Object.values(p.properties).filter(filled).length });
    }
    const pinned = PAIRS.find(([d, k]) => info.some(i => i.name === k) && info.some(i => i.name === d));
    info.sort((a, b) => (pinned ? (b.name === pinned[1]) - (a.name === pinned[1]) : 0) || b.films - a.films || /\(/.test(a.name) - /\(/.test(b.name) || b.fields - a.fields || diacritics(b.name) - diacritics(a.name));
    const [keep, ...dups] = info;
    const g = { kind, keep: { id: keep.page.id, name: keep.name, films: keep.films }, dups: [] };
    for (const d of dups) {
      const entry = { id: d.page.id, name: d.name, films: d.films, action: 'merge' };
      const clash = IDENTITY.filter(f => val(d.page.properties[f]) != null && val(keep.page.properties[f]) != null && val(d.page.properties[f]) !== val(keep.page.properties[f]));
      if (clash.length) { entry.action = `skipped: ${clash.map(f => `${f} ${val(d.page.properties[f])} vs ${val(keep.page.properties[f])}`).join(', ')}`; g.dups.push(entry); continue; }
      const fill = {};
      for (const [prop, v] of Object.entries(d.page.properties)) {
        if (prop === 'Name' || cfg.links.includes(prop) || !filled(v) || filled(keep.page.properties[prop])) continue;
        const c = copyable(v); if (c) fill[prop] = c;
      }
      const keepRel = {};
      for (const l of cfg.links) keepRel[l] = [...new Set([...keep.rel[l], ...d.rel[l]])].filter(id => id !== d.page.id && id !== keep.page.id);
      entry.moves = Object.fromEntries(cfg.links.map(l => [l, d.rel[l].filter(id => !keep.rel[l].includes(id)).length]));
      entry.fills = Object.keys(fill);
      g.dups.push(entry);
      snapshot.push(keep.page, d.page);
      if (!WRITE) continue;
      // Move relations onto the kept page, then empty the duplicate's (two-way: the films follow).
      await n.pages.update({ page_id: keep.page.id, properties: { ...fill, ...Object.fromEntries(cfg.links.map(l => [l, { relation: keepRel[l].map(id => ({ id })) }])) } });
      for (const l of cfg.links) keep.rel[l] = keepRel[l];
      await n.pages.update({ page_id: d.page.id, properties: Object.fromEntries(cfg.links.map(l => [l, { relation: [] }])) });
      await n.pages.update({ page_id: d.page.id, in_trash: true });
      entry.done = new Date().toISOString();
      // The duplicate's site page disappears: record the merge so the site build 301-redirects it to the kept page.
      const MERGED = 'scripts/research/merged-pages.json'; const merged = existsSync(MERGED) ? JSON.parse(readFileSync(MERGED, 'utf8')) : [];
      merged.push({ kind, from: { id: d.page.id, name: d.name }, to: { id: keep.page.id, name: keep.name }, date: entry.done.slice(0, 10), why: 'duplicate entity (merge-entities.mjs)' });
      writeFileSync(MERGED, JSON.stringify(merged, null, 2) + '\n');
      console.log(`merged ${kind}: "${d.name}" → "${keep.name}" (${Object.entries(entry.moves).map(([k, v]) => `${v} ${k}`).join(', ')}${entry.fills.length ? `; filled ${entry.fills.join(', ')}` : ''})`);
    }
    report.groups.push(g);
  }
}
const st = stamp();
writeFileSync(`${OUT}/merge-${st}${WRITE ? '' : '-dry'}.json`, JSON.stringify(report, null, 2));
if (WRITE && snapshot.length) writeFileSync(`${OUT}/merge-${st}-snapshot.json`, JSON.stringify(snapshot, null, 2));
for (const g of report.groups) console.log(`${g.kind}: keep "${g.keep.name}" (${g.keep.films} films) ← ${g.dups.map(d => `"${d.name}" (${d.films}) ${d.action}${d.fills?.length ? ` +${d.fills.join('/')}` : ''}`).join('; ')}`);
for (const r of report.review || []) console.log(`review (${r.kind}, same native name ${r.native}): ${r.names.join(' / ')}`);
console.log(`\n${report.groups.length} duplicate groups${WRITE ? '' : ' (dry run: nothing written)'}. Report: ${OUT}/merge-${st}${WRITE ? '' : '-dry'}.json`);
