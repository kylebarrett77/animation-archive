#!/usr/bin/env node
/**
 * discovery-brief.mjs — brief a discovery agent for a country where Wikidata and filmographies run thin.
 *
 *   node scripts/research/discovery-brief.mjs --country Vietnam [--max 25]
 *   → reports/research/discovery/<country>-agent-brief.md
 *
 * The agent reads the country's curated festival / archive / database sources (Sources DB), collects animated
 * works the archive lacks, and writes a candidates JSON that discover-sources.mjs --from de-duplicates and adds.
 * The brief lists what the archive already holds for the country so the agent doesn't re-find it.
 */
import { writeFileSync, mkdirSync } from 'fs';
import { queryAll } from '../lib/notion.js';
import { loadEnv, DB, WORK_DIR, plain, filmsIndex, sourcesIndex, sourcesFor, stamp } from './lib.mjs';

loadEnv();
const a = process.argv.slice(2); const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
const country = opt('--country'); const max = Number(opt('--max', 25));
if (!country) { console.error('usage: discovery-brief.mjs --country NAME [--max 25]'); process.exit(2); }
const [films, srcIdx] = await Promise.all([filmsIndex(), sourcesIndex()]);
const queue = (await queryAll(DB.queue)).filter(p => p.properties.Country?.select?.name === country).map(p => `${plain(p.properties.Title)} (${p.properties.Status?.select?.name})`);
const have = films.filter(f => f.country === country).map(f => `${f.title}${f.year ? ` (${f.year})` : ''}`);
const curated = sourcesFor(srcIdx, country, 12);
const slug = country.toLowerCase().replace(/\s+/g, '-');
const dir = `${WORK_DIR}/discovery`; mkdirSync(dir, { recursive: true });
const out = `${dir}/${slug}-candidates-${stamp()}.json`;
const md = `Find up to ${max} animated works from **${country}** that the Global Animation Archive does not have yet. Do NOT write to Notion or edit code: write only the candidates file below.

**Why:** the archive prioritises work whose documentation is scattered or missing. Wikidata and TMDB filmographies are thin for ${country}, so search the country's own festival records, national film archive and film databases, in the country's language first.

**Start with the archive's curated sources for ${country}** (reliability in brackets):
${curated.length ? curated.map(s => `- ${s.name}${s.regional ? ' (regional)' : ''} [${s.reliability || '?'}] ${s.url}`).join('\n') : '- none yet: find the national film archive, the national film database and the main animation festival, and report them as NEW SOURCE lines'}
Also useful: Annecy, Ottawa, Zagreb, Hiroshima and Anima Mundi award and selection archives (filter by country), national film-award lists, and histories of ${country}'s animation.

**Already in the archive (skip these):**
- Films (${have.length}): ${have.join('; ') || 'none'}
- Queue (${queue.length}): ${queue.join('; ') || 'none'}

**Prefer:** award winners and festival selections; landmark works (firsts, studio founders, national classics); works by under-represented directors; works with little English documentation. Skip mainstream franchises already well documented elsewhere, and individual episodes of a series (list the series once instead).

**Each candidate needs at least one source you actually read** (festival page, archive record, database entry). Don't list a work you only saw named in passing.

**Write** ${out} as a JSON array:
\`\`\`json
[ { "title": "English title (or original if none)", "original": "native-script title", "year": 1975, "format": "Short|Feature|Series|Unknown",
    "directors": "Name, Name", "country": "${country}", "source": "<festival / archive name>", "sourceUrl": "https://…", "note": "why it matters, prizes, one line" } ]
\`\`\`
Then check it (this de-duplicates against Films and the Queue and lists what is new; it writes nothing):
  cd /Users/kyle/Code/animation-archive-site && node --env-file=.env scripts/research/discover-sources.mjs --from ${out} --country "${country}"

Finish with: how many candidates, how many are new after de-duplication, the sources you used, and NEW SOURCE: <name> | <url> | <type> | <why reliable> lines for good sources the archive should add.
`;
const briefPath = `${dir}/${slug}-agent-brief.md`;
writeFileSync(briefPath, md);
console.log(`Brief: ${briefPath}\nCandidates file the agent will write: ${out}\n(${have.length} films and ${queue.length} Queue items for ${country} listed as already held; ${curated.length} curated sources.)`);
