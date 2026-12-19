# Validation pipeline (Queue → Films)

Code for the Validation Protocol (🎬 Animation Archive → 📝 Validation Protocol). Each step enforces in code what Sessions 186–188 checked by hand.

```bash
# 1. Pre-check + generate research briefs (one per research agent, 5 works each)
node scripts/research/brief.mjs --next 10 --batch session189
#    → reports/research/session189/{precheck.json, brief-1.md, brief-2.md}
#    Items with an exact/similar Films duplicate are held out for review.
#    The Validated backlog is almost all US TV, so world work comes from New items:
#      node scripts/research/brief.mjs --status New --world --next 10 --batch session190
#      node scripts/research/brief.mjs --status New --country Iran --next 10 --batch session190

# 2. Research agents write draft-N.json and must pass the linter before handing back
node scripts/research/lint.mjs reports/research/session189/draft-1.json

# 3. Enter into Notion (lints again; aborts before any write on errors)
node scripts/research/promote.mjs reports/research/session189/draft-1.json --session 189 --dry
node scripts/research/promote.mjs reports/research/session189/draft-1.json --session 189

# 4. Log the session and print the checkpoint report
node scripts/research/log-session.mjs --session 189 --title "Validation — …" \
     --logs reports/research/promote-session189-*.json --calls calls.txt --blockers blockers.txt
```

## What each step guarantees

| Lesson (Sessions 186–188) | Enforced by |
|---|---|
| Drafts invented select values → stray options | brief lists live schema options; lint rejects anything else |
| Draft shape drift (titles, key casing, region as string) | lint: exact Queue title, required fields, typed watch links |
| Hand-kept entity ID map; typos | entity names resolved live; romanization/macron/name-order variants map to the existing page |
| Missed variant duplicates (Ōbari / Obari Masami) | lint flags ambiguous names; nightly data check lists variant groups |
| TMDB mis-maps or lacks IMDb IDs | Wikidata P345 checked first, TMDB second |
| Half-finished entries after a crash | all validation before writes; re-running resumes orphan pages and skips finished films |
| Duplicate Films entries | pre-check at brief time and again at entry (titles, alternates, original titles, director + year) |
| Session numbering collisions | log-session refuses an existing number |

Drafts and logs live in `reports/research/` (gitignored). Set `RESEARCH_DIR` to use another folder.

## Sources DB

Briefs list the archive's curated Sources DB entries for each work's country (with reliability), via `sourcesFor()` in `lib.mjs`.
After sessions, propose new sources from what drafts actually cited, review reliability, then add:

```bash
node scripts/research/sources-sync.mjs --sessions 190-195      # → reports/research/sources-proposal-*.md
node scripts/research/sources-sync.mjs --add reviewed.json     # [{Name, URL, Type, Reliability, "Region Focus", Language, Specialty, Notes}]
```

## Direct archive search

General web search favours English pages, so briefs also give agents a command that queries national archives directly. Every work gets a native-language pass and an English pass: native sources win conflicts, English fills gaps.

```bash
node --env-file-if-exists=.env scripts/research/archive-search.mjs "Flåklypa Grand Prix" --with Caprino --year 1975 --country Norway
```

| Archive | Covers | Access |
|---|---|---|
| `nb` Nasjonalbiblioteket | Norway: film records, books, newspapers, journals; `--year` narrows the last three | open API |
| `bnf` BnF Catalogue général | France, plus European coproductions and festival DVDs, with running times | open API |
| `europeana` Europeana | European film archives and museums, incl. filmportal/DFF | needs a free `EUROPEANA_API_KEY` in `.env`; skipped without it |
| `ia` Internet Archive | worldwide, with the longest file length of each item (runtime evidence only) | open API |

Sites that refuse automated access (robots.txt or a bot check) are listed in `OFF_LIMITS` in the script, and briefs tell agents not to fetch them. To add an archive, check its robots.txt and API terms first.

## Discovery (roadmap stage 4)

Find animated works from a country that are in neither Films nor the Queue (Wikidata, including predecessor states such as the People's Republic of Bulgaria), ranked by native-language Wikipedia coverage. Writes nothing without `--add`.

```bash
node scripts/research/discover.mjs --country Bulgaria                 # → reports/research/discovery/bulgaria-*.md
node scripts/research/discover.mjs --country Bulgaria --add Q1,Q2     # Queue items (Status New, Source Found "Wikidata discovery (Qid)")
```

Discovered items then go through brief → lint → promote → log like any Queue item; Wikidata fields are leads, not facts.

## Research Rules and review (Research Engine, phase 1)

What the workflow has learned lives in Notion: **Animation Archive: Research Rules** (Kind: Lint / Review / Brief / Precedent / Process; Status: Proposed / Active / Retired; Scope; Why; Example; Enforced By; Origin Session). Briefs include the Active Review/Brief rules and Precedents that match the batch's regions.

```bash
node scripts/research/rules.mjs list --status Active
node scripts/research/rules.mjs add new-rules.json          # see rules-seed.json for the shape
node scripts/research/review.mjs reports/research/session197/draft-*.json   # after lint, before promote
```

`review.mjs` freezes each agent draft as `draft-N.agent.json` (first run only), then flags Queue deltas, studio-as-director, unattributed superlatives, native-source depth, watch-link copyright (URAA), unexplained country changes, season duplicates and confidence. Resolve every flag (edit, or accept with a reason) before promote. `log-session.mjs` then diffs agent vs final drafts into `session<N>/overrides.json` and writes Review Overrides, Queue Corrections, Native Source Share, Pipeline Failures, Duplicates Caught and Cannot Find onto the Sessions entry (`--duplicates N --cannot-find N`).

Order per session: brief → agents (lint until clean) → **review** → promote → log-session → sources-sync.

## Engine loops (Research Engine, phase 2 completion)

- **Source usage:** `sources-sync.mjs --stats` recomputes Times Cited, Times Overruled and Last Used on every Sources DB entry from all session drafts. Agents record false claims as `OVERRULED: <source> — <claim>` in a work's conflicts; earlier finds are in `reports/research/overruled-manual.json`.
- **Queue reliability:** `lib.queueReliability()` measures, per Queue import batch (Source Found), how often research overturned a fact in its notes. `plan.mjs` prints it; briefs add a per-work warning once a batch has 5+ researched works.
- **Rule hygiene:** `learn.mjs` lists Review rules that never fired across 8+ reviewed sessions as retirement candidates (suggestions only). `rules-check.mjs` checks that every Active Lint/Review rule names a script that exists, flags rules with no Why, and flags Proposed rules older than 14 days. It runs nightly in fetch-data, report only.

## Discovery beyond Wikidata (Research Engine, phase 3)

```bash
node scripts/research/discover-sources.mjs --filmography --country Cuba          # TMDB directing credits (Animation) of the archive's own Cuban directors
node scripts/research/discover-sources.mjs --filmography --director "Todor Dinov"
node scripts/research/discovery-brief.mjs --country Vietnam                        # brief for a festival/archive discovery agent
node scripts/research/discover-sources.mjs --from reports/research/discovery/vietnam-candidates-….json --country Vietnam
# then --add 1,3,5 | --add all   (Queue items, Status New, Source Found names the origin)
```

Filmography candidates get Short/Feature from TMDB runtime. Titles that extend an existing Films title by the same director (*Elpidio Valdés and the rifle*, *Quinoscopio 3*) are listed as likely episodes and never offered, because the archive keeps one entry per series. First runs: Cuba 5 new (+17 episodes set aside), against Wikidata's 7; Bulgaria 19 new.

## Discovery yield (feedback into planning)

What each Queue source batch turned into once researched (Validated vs Duplicate / Discarded / Cannot Find) is
measured by `discoveryYield()` in lib.mjs, from Queue Status and Source Found (`batchOf` strips the trailing
parenthesis, so "Wikidata discovery (Q…)", "Filmography discovery (TMDB, …)" and "List discovery (…)" group by strategy).

- **plan.mjs** multiplies a work's score by 0.7–1.0 according to its batch's validated share (once 10+ are decided),
  prints each automated strategy's yield, and for countries whose Queue is short recommends the next discovery step:
  an unreviewed candidates list first, then strategies by yield there (or overall, or a neutral 50% for untried ones),
  skipping any that ran dry there within 120 days (`discoveryRuns()` reads `reports/research/discovery/`).
- **learn.mjs** reports discovery yield and proposes a Process rule when an automated strategy has 10+ decided
  items with more than 25% duplicates or under 50% validated.
