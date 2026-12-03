#!/usr/bin/env node
/**
 * rules-check.mjs — keep the Research Rules database and the code in step.
 *
 *   node scripts/research/rules-check.mjs        # exits 1 on problems
 *
 * Every Active Lint or Review rule must name, in "Enforced By", a script that exists in scripts/
 * (e.g. "lint.mjs: entity required fields", "lib.findDuplicates"). A Lint/Review rule whose script was
 * renamed or removed is a rule nothing enforces any more. Also flags Active rules with no Why (the
 * incident behind a rule is what lets it be judged later) and Proposed rules waiting more than 14 days.
 */
import { existsSync, readdirSync } from 'fs';
import { loadEnv, rulesIndex } from './lib.mjs';
import { getNotion } from '../lib/notion.js';

loadEnv();
const scripts = new Set(['scripts', 'scripts/research', 'scripts/lib'].flatMap(d => existsSync(d) ? readdirSync(d).filter(f => /\.(m?js)$/.test(f)) : []));
const has = name => scripts.has(name) || scripts.has(`${name}.mjs`) || scripts.has(`${name}.js`);
const rules = await rulesIndex(); const problems = [];
for (const r of rules.filter(r => r.status === 'Active')) {
  if (!r.why) problems.push(`no Why: ${r.rule}`);
  if (r.kind !== 'Lint' && r.kind !== 'Review') continue;
  const refs = [...r.enforcedBy.matchAll(/([A-Za-z][\w-]*(?:\.m?js)?)(?=[:.;\s]|$)/g)].map(m => m[1]).filter(x => /\.m?js$/.test(x) || ['lib', 'lint', 'review', 'promote', 'brief', 'plan', 'learn', 'discover', 'platform-trust'].includes(x));
  const named = refs.map(x => x === 'lib' ? 'lib.mjs' : x);
  if (!named.length) problems.push(`names no script in Enforced By ("${r.enforcedBy}"): ${r.rule}`);
  else if (!named.some(has)) problems.push(`names scripts that don't exist (${named.join(', ')}): ${r.rule}`);
}
// Proposed rules waiting too long (created_time needs the page)
const n = getNotion(); const cutoff = Date.now() - 14 * 864e5;
for (const r of rules.filter(r => r.status === 'Proposed')) {
  const p = await n.pages.retrieve({ page_id: r.id }); if (Date.parse(p.created_time) < cutoff) problems.push(`Proposed for over 14 days: ${r.rule}`);
}
console.log(problems.length ? problems.map(p => `- ${p}`).join('\n') : `Research Rules OK: ${rules.filter(r => r.status === 'Active').length} active, every Lint/Review rule names an existing script.`);
process.exit(problems.length ? 1 : 0);
