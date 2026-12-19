# CLAUDE.md

**Last Updated**: December 18, 2026 | **Version**: 6.14

## Project Overview

TCAD Scraper extracts property tax data from Travis Central Appraisal District (TCAD).

- **API**: Cloudflare Workers (Hono) + Workflows — migrated from Express/BullMQ March 2026
- **Frontend**: React 19 + Vite (GitHub Pages)
- **Database**: Cloudflare D1 (SQLite at the edge) — migrated from PostgreSQL/Render March 30, 2026 ([migration details](docs/changelog/2026-03-30.md))
- **Queue/Jobs**: Cloudflare Queues + Workflows (replaced BullMQ + Redis); Cron Triggers (replaced `node-cron`)
- **Cache**: Cloudflare KV (replaced Redis cache)
- **Logging**: Workers `console.*` + Sentry (replaced Pino)
- **Testing**: Vitest across three suites — frontend, scripts, workers — plus Playwright E2E and a weekly external-link check. Commands under [Testing](#common-commands); the visual-regression specs are macOS-only and skip on Linux CI (see BACKLOG T16). **Exact test counts are deliberately not recorded here** — they went stale within hours every time, four times on 2026-08-08 alone, and a wrong count is worse than none because it reads as verified. Run the suite to get the number
- **Scale**: 484K properties in D1 for both 2025 and 2026 (live count via `/health`). The 2026 roll was filled on 2026-08-08 by a single greedy maximum-coverage run — 1,022 terms, 477,745 properties, ~30% of the scrapes 2025 took for 98.7% of its corpus (`scripts/optimize-coverage.ts`; curve in [SEARCH_TERMS.md](docs/SEARCH_TERMS.md#covering-a-new-roll-year--greedy-maximum-coverage)). TCAD serves 2023-2026 concurrently and 2026 values are published (`valueReady: 1`), so the scrape year is a per-request field on `POST /scrape` — omit it to use the Worker's `TCAD_YEAR` var. Target is the 2025 certified roll of **508,880 accounts** — see [SEARCH_TERMS.md](docs/SEARCH_TERMS.md#coverage-target--the-2025-certified-roll) for the source and category breakdown. Do not use the 488,000 figure from TCAD's press release; it counts owners mailed a notice, not accounts

```
React (5174) → CF Workers (Hono) → D1 (SQLite at edge)
                    ↓
               CF Queue → ScraperWorkflow (6 steps)
                    ↓
               TCAD API → Prisma upsert via D1
```

**Legacy stack**: the Express/BullMQ/Redis `server/` directory was removed August 2026 (shared utilities moved to `scripts/lib/` and `shared/types/`); original implementations live in git history.

All secrets via Doppler (local dev) + `wrangler secret` (Workers). **Doppler project**: `integrity-studio` | **Configs**: `dev` / `prd` (also `stg`, `dev_personal`).

**Worker secret sources** — the Worker name differs from the Doppler name for two of the AI keys, so set them by piping the Doppler value (never paste it):

| Worker secret | Doppler (`prd`) |
|---|---|
| `ANTHROPIC_API_KEY` | `ANTHROPIC_TCAD_KEY` (not `ANTHROPIC_API_KEY`, which `prd` does not have) |
| `OPENAI_API_KEY` | `OPENAI_TCAD_KEY` |
| `XAI_API_KEY` | `XAI_API_KEY` |
| `API_KEY` | `TCAD_API_KEY` |

```bash
cd workers/tcad-api && doppler secrets get ANTHROPIC_TCAD_KEY -p integrity-studio -c prd --plain | npx wrangler secret put ANTHROPIC_API_KEY
```

The frontend's GitHub Pages deploy needs the `DOPPLER_TOKEN_PROD` GitHub secret (it supplies `VITE_API_URL` and `CLOUDFLARE_D1_TOKEN` at build time).

---

## Key Components

### Workers API (`workers/tcad-api/`) — Production
- `src/index.ts` - Hono app + queue consumer + cron handlers + Sentry
- `src/workflows/scraper.workflow.ts` - ScraperWorkflow (`create-job`, `get-token`, fetch-page, `deduplicate`, `upsert-properties`, `update-analytics`, plus a `mark-failed` error path)
- `src/controllers/property.ts` - Property routes (list, get, scrape, search, history)
- `src/controllers/api-usage.ts` - API usage routes
- `src/middleware/auth.ts` - API key (`x-api-key`) auth + Zod validation middleware
- `src/db.ts` - Prisma + D1 connection (`PrismaD1` adapter)
- `src/lib/claude.service.ts` - Natural language search: one query-parsing call, tried in order **Anthropic (`claude-haiku-5-5`) → OpenAI (`gpt-6-luna`) → xAI (`grok-4.20-0309-non-reasoning`)**; any failure moves to the next provider with a key, all sharing one 20 s budget. Each hop logs `event: "ai_provider_fallback"` with a `reason` (`credit_exhausted` logs at error level). Query capped at 500 chars via Zod; also exports `sanitizeWhereClause`. Per-query cost, measured tokens and rejected models (xAI silently substitutes models it does not have; `gpt-6-luna` rejects `max_tokens`): [docs/QUERY_PRICING.md](docs/QUERY_PRICING.md)
- `src/lib/keyword-search.ts` - FTS5 keyword fallback, used when **none** of the three AI providers answers (e.g. all unfunded). Matches `properties_fts` (migrations 0002 + 0004) with bm25 column weights, pages in SQL, and degrades once more to LIKE `contains` if the virtual table is missing
- `src/utils/constants.ts` - TCAD_API_URL, chunk sizes, D1 micro-chunk config, FTS page/relax bounds, cache TTLs. **No request timeouts live here** despite the name suggesting it — those are module-local (`AI_PROVIDER_TIMEOUT_MS` in `lib/claude.service.ts`, an inline literal in `index.ts`), and the only shared one is `API_CLIENT_TIMEOUT_MS` in the repo-root `utils/constants.ts`. This line claimed "timeouts" until 2026-08-11 and sent a reviewer to the wrong file
- `src/utils/epoch-dates.ts` - `nowEpoch()`, `epochToISO()`, `dateToEpoch()` — D1 date workaround
- `src/utils/json-array.ts` - `serializeIds()`/`deserializeIds()` for JSON-serialized arrays
- `src/utils/` also has `error-helpers.ts` (`getErrorMessage()`) and `property-transformers.ts`
- `wrangler.toml` - D1, KV, Queues, Workflows, Crons, route config

### Scripts (`scripts/` — root level, run from repo root)
- `optimize-coverage.ts` - Greedy maximum-coverage term planner: models TCAD's matcher over the most complete year in D1 and selects the smallest term set that covers a roll year. `--enqueue` runs the plan through the backfill loop
- `backfill.ts`, `backfill-proven.ts`, `backfill-unsearched.ts`, `backfill-novel.ts` - Year-agnostic backfills; fill `TCAD_YEAR` by mining the gap against the most-populated other year in D1
- `enqueue-tail-terms.ts` - Multi-phase tail term optimizer (analytics + owner-name mining)
- `generate-next-200-terms.ts` - Generate next candidate terms for backfill, ranked by predicted yield (in-DB match frequency; drops near-zero matchers). `--enqueue` sends to Workers API
- `queue-results.ts` - Recent scrape jobs + property count from the Workers API (`npx tsx scripts/queue-results.ts [--limit N]`)
- `config/batch-configs.ts` - 14 batch type definitions
- `lib/` - queue-utils (`enqueueBatch()` + `waitForQueueDrain()` via Workers API), d1-prisma (Prisma over D1 HTTP — production data access for scripts), backfill-runner, mine-year-terms, coverage-optimizer (TCAD matcher model + greedy max-coverage), searched-terms (incl. `unsuccessful` zero-yield set), backfill-utils (incl. prefix dedup filters), error-helpers, logger
- See [scripts/README.md](scripts/README.md) for full reference
- **Search Term Strategy**: See [docs/SEARCH_TERMS.md](docs/SEARCH_TERMS.md) (canonical) for Tier 1-4 strategy, coverage metrics + operations, and [docs/2025_BACKFILL_OPTIMIZATION.json](docs/2025_BACKFILL_OPTIMIZATION.json) for per-term yield data

### Infrastructure
- **API**: Cloudflare Workers at `api.alephatx.info` (route: `api.alephatx.info/*`)
- **Frontend**: GitHub Pages at `alephatx.info`
- **Database**: Cloudflare D1 `tcad-db` (`451d4356-10d1-4c1d-adf9-4d4297636343`); direct queries via `CLOUDFLARE_D1_TOKEN` (Doppler) — see Database commands
- **Cache**: Cloudflare KV (TOKEN_CACHE, RESPONSE_CACHE)
- **Queue**: Cloudflare Queues (`tcad-scraper-jobs`, DLQ: `tcad-scraper-dlq`)
- **Crons**: Token refresh (4min), stale job cleanup (hourly), search term optimization (3am — placeholder handler, not implemented), monitored searches (6hr)
- **Monitoring**: Sentry + `wrangler tail` + Cloudflare dashboard

### Project Layout
```
├── workers/tcad-api/     # Production API (CF Workers + Hono)
│   ├── prisma/           # D1/SQLite schema + migrations (canonical)
│   └── src/              # index, controllers, workflows, middleware, lib, utils
├── src/                  # Frontend (React + Vite)
├── scripts/              # CLI tools, batch scripts, backfill, enqueue
├── e2e/                  # Playwright E2E tests
├── link-check/           # External-link check (weekly cron, not in the unit suite)
├── utils/                # Shared constants
├── config/               # GTM configs
├── shared/               # Shared types
└── docs/                 # All documentation
```

### Efficient Code Reads (repomix packs)
Regenerate with `npm run repomix` (outputs in `docs/repomix/`; also retrains the zstd dict in `.condense/`):
- `token-tree.txt` — per-file token counts; check first to decide what's worth reading
- `compressed.xml` — structure-only (tree-sitter: signatures/types, no bodies) for architecture questions
- `full.xml` — grep for `## File: <path>` markers to jump to specific files without opening each one
- `.condense/dict_typescript.zdict` is a zstd *compression* dictionary (storage only) — it cannot make reads cheaper; don't use it for that

---

## Git Commands

**Always use absolute paths or run from repo root.** Commands run from subdirectories (e.g. `workers/tcad-api/`) make relative `git add` paths resolve wrong. Use:
```bash
git -C /Users/alyshialedlie/code/is-public-sites/tcad-scraper add workers/tcad-api/src/file.ts
```

---

## Common Commands

```bash
# Dev
npm install && doppler run -- npm run dev          # Frontend
cd workers/tcad-api && npm run dev                  # Workers API (local)

# Workers Management (from workers/tcad-api/)
npx wrangler deploy                                # Deploy to production
curl -s "https://api.alephatx.info/health" | jq    # Verify deploy — expect {"status":"ok","propertyCount":N,"runtime":"cloudflare-workers"}
npx wrangler tail                                  # Live logs
npx wrangler workflows instances list scraper-workflow --per-page 10  # Workflow status
npx wrangler queues list                           # Queue status (or Cloudflare dashboard)
npx wrangler secret put <NAME>                     # Set secret

# Database (D1 — from workers/tcad-api/)
npx prisma generate
npx wrangler d1 execute tcad-db --local --file prisma/migrations/0001_init.sql  # seed local
npx wrangler d1 execute tcad-db --remote --command "SELECT COUNT(*) FROM properties WHERE year = 2025"
# Apply a migration to production — there is no d1 migrations table; each file is executed once, by hand, in order.
# Apply it BEFORE deploying code that reads the new column, or every query touching it 503s
doppler run -p integrity-studio -c prd -- sh -c \
  'CLOUDFLARE_API_TOKEN=$CLOUDFLARE_D1_TOKEN npx wrangler d1 execute tcad-db --remote --file prisma/migrations/0006_property_is_latest.sql --yes'
npx wrangler d1 execute tcad-db --remote --command "SELECT search_term, total_results, total_searches, success_rate FROM search_term_analytics WHERE total_results > 0 ORDER BY total_results DESC LIMIT 50"

# D1 access when wrangler OAuth is expired — use CLOUDFLARE_D1_TOKEN (Doppler, dev + prd):
# token "tcad-d1-query" has D1 Read/Write/Metadata Read; the deploy CLOUDFLARE_API_TOKEN can NOT query D1 (7403)
doppler run -p integrity-studio -c prd -- sh -c \
  'CLOUDFLARE_API_TOKEN=$CLOUDFLARE_D1_TOKEN npx wrangler d1 execute tcad-db --remote --command "SELECT 1"'
# or via REST:
doppler run -p integrity-studio -c prd -- sh -c 'curl -s -X POST \
  "https://api.cloudflare.com/client/v4/accounts/b3868dd0fd5c0faa7d98aa325a9c2377/d1/database/451d4356-10d1-4c1d-adf9-4d4297636343/query" \
  -H "Authorization: Bearer $CLOUDFLARE_D1_TOKEN" -H "Content-Type: application/json" \
  -d "{\"sql\": \"SELECT COUNT(*) FROM properties\"}"'

# Testing (from repo root) — counts intentionally omitted; run a suite to get its number
npx vitest run               # Frontend unit tests (a few seconds; `npm test` = watch mode)
npm run test:coverage        # Frontend coverage report
npm run test:e2e             # E2E; visual specs are macOS-only, so some skip on Linux CI
npx playwright install chromium-headless-shell  # once per Playwright upgrade, or every test fails "Executable doesn't exist"
npm run lint                 # = `biome check .`, what CI runs; Biome 2.6 also formats markdown + YAML
cd workers/tcad-api && npm test        # Workers tests
npx vitest run --dir scripts --config scripts/vitest.config.ts  # Scripts tests
npx vitest run --dir link-check --config link-check/vitest.config.ts  # External links (weekly cron, not in the unit suite)

# Scraping (via Workers API)
curl -X POST "https://api.alephatx.info/api/properties/scrape" \
  -H "Content-Type: application/json" -H "x-api-key: $TCAD_API_KEY" \
  -d '{"searchTerm": "Smith"}'

# Coverage planning — smallest term set that covers a roll year
TCAD_YEAR=2026 doppler run -- npx tsx scripts/optimize-coverage.ts             # Dry run: plan + marginal-coverage curve
TCAD_YEAR=2026 doppler run -- npx tsx scripts/optimize-coverage.ts --enqueue   # Run the plan (batched + drained)

# Backfill a roll year (year comes from TCAD_YEAR; source year resolved from D1)
TCAD_YEAR=2026 doppler run -- npx tsx scripts/backfill.ts
TCAD_YEAR=2026 doppler run -- npx tsx scripts/backfill-novel.ts

# Backfill Discovery (strategy + tier coverage: docs/SEARCH_TERMS.md)
doppler run -- npx tsx scripts/generate-next-200-terms.ts           # Dry run; add --enqueue to send to Workers API
doppler run -- npx tsx scripts/check-unsearched-terms.ts            # Find unsearched terms
bash scripts/search-terms-summary.sh                                # Recent search terms table (D1)

# Tail Term Optimizer (maximize new properties when yield drops)
# --phase 1 = proven analytics terms, --phase 3 = mine owner names/streets; omit for all phases
TCAD_YEAR=2026 doppler run -- npx tsx scripts/enqueue-tail-terms.ts [--phase N]
```

---

## Architecture Decisions

- **Bulk property writes use raw D1 `batch()`** of `INSERT … ON CONFLICT` statements (`utils/upsert-sql.ts`), micro-chunked under D1's 100-param limit. Since the full TCAD capture (migration 0003) each row binds `UPSERT_COLUMNS = 88` columns, so `UPSERT_MICRO_CHUNK_SIZE = floor(100/88) = ` **1 row per statement** — the multi-row form no longer fits. Still one D1 subrequest per `batch()` of `UPSERT_CHUNK_SIZE` (50) statements, so the subrequest budget is unchanged. Each row binds a client-generated UUID because `properties.id` has no SQL default. Do NOT revert to per-row Prisma upserts in `$transaction` — PrismaD1 runs them one query (= one D1 subrequest) each, so ~5,000-row terms blow the 10-min step timeout and the ~1,000-subrequest invocation budget, wedging jobs in `processing` (incident 2026-08-06). Raw SQL is date-safe here because all date columns store epoch-ms strings
- **Bearer tokens** expire ~5 min; cron trigger auto-refreshes to KV
- **`search_term_analytics.totalResults` is increment-on-save-only** — it counts *newly inserted* properties per successful search, not TCAD's total match count. A term can show `totalResults = 0` while TCAD returns thousands of matches, if every match was already in D1 under another search term (confirmed 2026-08-07 for Maria/Thomas/Paul/etc. — all had 4,000-6,000+ TCAD matches but 0 new saves). Safe to treat as a backfill-exclusion signal (`getSearchedTermSets()`'s `unsuccessful` set) **for a year already scraped** — it reflects real saturation, not broken data. **But the table has no year column** (`@@unique([searchTerm])`), so the counter aggregates every year at once and the set is meaningless for a *fresh* roll year: Maria/Thomas/Paul show `totalResults = 0` from 2025 saturation while each returns 4,000-6,000 fresh rows for 2026. Excluding them would skip the highest-yield vocabulary. Year-scoped saturation comes from `getYearZeroYieldTerms(year)`, which joins year-stamped `scrape_jobs` (migration 0005) against that year's attributed properties. `max_results` (TCAD's total match count) *is* year-independent and stays usable
- **TCAD returns malformed/truncated JSON for specific 4-char root prefixes**, regardless of the letter appended (`docs/truncated-response-terms.md`) — confirmed for `wayg/h/i/j` plus 9 more found 2026-08-07 (`chri`, `cong`, `cree`, `davi`, `lama`, `laur`, `mana`, `nguy`, `trus`). `backfill.ts`'s dense/seed a-z expansions skip these via `scripts/lib/terms/TRUNCATION_BUG_ROOTS.ts` — check that set before debugging a new "Unexpected end of JSON input" cluster
- **Scraping constraints**: Works with entity terms (Trust, LLC., Corp), single last names (4+ chars), street addresses, smaller suburb/city names, and numbered-street fragments (`1 ST`, `E 6 ST`, `W 7 ST` — all 165 of the `[E|W ]<1-55> ST` grid completed successfully 2026-08-08, 1,163 new properties). Does NOT work with ZIP codes, short terms (<4 chars), compound names, or *bare* numeric terms — a digit paired with a word token searches fine
- **A term can also be too *big*: TCAD's gateway 504s before returning page 1.** `austin` has failed 3 of 3 attempts across 2025 and 2026, always `TCAD API returned 504` — ~165,580 rows carry it in owner name/address/city, roughly 3× the largest term that has ever succeeded (`llc.`, 53,899). Treat ~50k matches as the safe ceiling; the exact bound is unmeasured. **The trap is that an oversized term looks low-value, not high**: `max_results` is written only on a *successful* search, so a never-completed term sits at `0` and ranking by it buries the term instead of flagging it. Check `scrape_jobs` for a 504 before dismissing a zero. Recover these by decomposition, not retry — `optimize-coverage.ts` does that automatically. Full write-up: [SEARCH_TERMS.md](docs/SEARCH_TERMS.md#there-is-an-upper-size-bound-oversized-terms-504)
- **Only decompose a term that 504'd.** Splitting `<term> a`…`<term> z` pays only when the parent *timed out*; if the parent completed, its rows are already held and every split returns updates, not inserts. Measured over 787 jobs (2026-08-09): splits of 504'd parents (`llc.`, `austin`) → **1,683** new properties from 651 jobs; splits of completed parents (`trust`, `blvd`, `austin m`) → **0** from 136 jobs, against 129k+ matches. Checking `scrape_jobs.status` for the parent is free and saves 26 jobs a time. Depth decays hard — 9.1 properties/job at the 1st level, 1.1 at the 2nd, 0.04 at the 3rd. And some terms cannot be split at all: `austin tx` 504'd on 26/26 jobs both by appending (`austin txa`) and by adding a third token (`austin tx a`), because "TX" is universal here and there is no partition to find. Token order is not neutral either — `trust a` matched 4,160 vs `a trust`'s 749, though `llc &`/`& llc` were near-identical, so try both rather than assuming
- **Pace bulk enqueues at ~2s/job — the token worker is the bottleneck.** 935 jobs submitted 0.2s apart lost **508 (54%)** to `Token worker returned 502`; the same 508 re-run 2s apart lost **none**. That is our own service collapsing under concurrent workflows, not TCAD. So a 502 in `scrape_jobs.error` means retry the term (like `TOKEN_EXPIRED`) and must not feed an exclusion set — those 508 were all viable and later yielded 284 properties. See [SEARCH_TERMS.md](docs/SEARCH_TERMS.md#pace-bulk-enqueues-at-2s-per-job)
- **`&` reaches tokens below the 4-char minimum.** The API rejects terms under 4 characters, but `&` is discarded as a token, so `jr &` searches a bare `jr` (9,462 matches; +11 properties across both years) and `iv &` a bare `iv`. It also dodges a size problem: `llc.` 504s for 2025 on all four attempts while bare `llc` via `llc &` completed against 50,924 matches — punctuation changes how TCAD sizes a query, so vary it before declaring a term too big
- **TCAD full-text search covers owner name + address only, NOT the legal `description` field** — "Condo" returns ~407 API matches despite tens of thousands of properties whose description contains CONDOMINIUM. Do not mine subdivision/plat/lot vocabulary (`RESUB`, `BLK`, `PHS`, subdivision names) for search terms; it looks high-volume in D1 and is unreachable via the API
- **TCAD prefix-matches word starts**, so a 4-char prefix is a strict superset of every longer word beginning with it (`pflu` → 21,662 matches ≈ `Pflugerville`'s 21,439). Corollaries: never enqueue a word whose 4-char prefix was already searched (`grou` saved 259; `group`, run minutes later, saved 0), and mine candidates as 4-char prefixes rather than whole words
- **Multi-word queries match terms independently, not as a phrase** — `F M RD` matched `F M 1826 RD` (3,109 matches, 162 saved) where the tokens are non-adjacent. So the superset rule applies to multi-word terms too: a generic multi-word term subsumes every specific one sharing its tokens. A 72-term `F M RD <route>` grid run *after* the generic `F M RD` returned **0** — run specific before generic, or skip the specific entirely
- **Hyphens are part of the token, and prefix matching does not cross them** — `mo-pac` returned 966 matches while `mopa` returned 46. Hyphenated street names (`MO-PAC`, `BLAKE-MANOR`) must be typed with the hyphen
- **The TCAD search API returns no state category code** (A/B/C1/F1/L1/M1/XV…). Its raw response is captured in `scraper.workflow.ts`'s raw interface and persisted to 88 D1 columns (`UPSERT_COLUMNS`); the category-shaped candidates are all something else — `as_code` is subdivision (A0024, S20976), `use_cd` is a use code (1, 61, "AFF PRG"), `sic_cd` is SIC industry, `market_area` is appraisal area. Coverage cannot be reconciled against the certified totals per-category without a different data source. The same gap affects search: `prop_type` holds only `R` (real property, homes and businesses alike), `P` (business personal property), `MH` and `MN`, so it cannot express residential/commercial/industrial. Since 2026-12-18 the search prompt (`SYSTEM_PROMPT` in `claude.service.ts`) approximates those categories with `zoning` prefixes (mostly City of Austin codes: `SF`/`MF`/`R-`… residential, `CS`/`GR`/`LR`/`CBD`… commercial, `LI`/`MI`/`IP` industrial) and requires a caveat in `explanation`. Before that, the prompt suggested `propType: "Commercial"`, which matched 0 rows. Zoning is sparse: ~26% of 2025 rows and ~50% of 2026 rows have a real value (`"0"` means none); search reads mostly 2026 rows (see `is_latest` below), so the caveat says about half. A zero result can be genuine: Round Rock's Travis County slice has no zoning in 2025 and is almost all `SF-S` in 2026
- **Natural-language search covers every roll year, one row per property** (since 2026-12-18; before that it read only `DISPLAY_YEAR = 2025`). It filters on `properties.is_latest = 1` (migration 0006): the property's newest year, so a property held for 2025 and 2026 shows and counts once, at its 2026 values, and one held for a single year still appears (6,473 are 2025-only, 12,078 2026-only). Each result carries `earlier_years` for the card's year-over-year line. The flag is stored because computing it per request (`NOT EXISTS` a later year) took 9 s on D1. `bulkUpsert` recomputes it for every property_id it writes, in the same `db.batch()`, so a new roll year flips it as it is scraped; `scripts/backfill-is-latest.ts` set it for rows that existed before the migration. Any other writer to `properties` must do the same, or the property shows twice or not at all. The list, stats and filter routes still use `DISPLAY_YEAR`
- **Every UPDATE on `properties` rewrites the row's FTS entry** — the `properties_fts_au` trigger (migration 0004) fires on any column, not just the indexed text, so a flag-only update costs several writes per row. Two consequences: maintenance UPDATEs must skip rows whose value would not change (`buildIsLatestStatements` adds `AND is_latest != <new>`; before that, every scrape rewrote the FTS entry of every row it touched), and bulk UPDATEs must be paced — the `is_latest` backfill cleared ~100k writes per 20k-row range at <1 s each and tripped "D1 DB is overloaded. Too many resources consumed within a 10 second window" after 13 back-to-back ranges (2026-12-18). It is a rate limit, not a size limit: pausing 2 s between ranges and retrying with backoff finished the remaining 480k rows. The 30 s per-query cap is the other bound; walk the table in rowid ranges
- **Env vars**: `TCAD_YEAR` is the only one (wrangler.toml `vars`). The chunk sizes are **source constants, not env vars** — `UPSERT_CHUNK_SIZE = 50`, `UPSERT_COLUMNS = 88`, `DEDUPE_KV_CHUNK_SIZE = 2000`, all in `workers/tcad-api/src/utils/constants.ts`. `DEDUPE_KV_CHUNK_SIZE` bounds rows per KV value in the workflow's dedupe step: a KV value caps at 25 MiB and the 88-column capture runs ~1.7 KB/row, so a ~17k-row term serialized to 28.8 MB and failed the job outright (incident 2026-08-08)

---

## Code Standards

- **Prisma selects**: Only use fields from `workers/tcad-api/prisma/schema.prisma`. `SearchTermAnalytics` has `totalSearches`, NOT `searchCount`
- **No `any`**: Use `unknown` + type guards. Use `getErrorMessage()` from `utils/error-helpers.ts`
- **Workers logging**: Use `console.*` (Workers structured logging). CLI scripts use the console shim in `scripts/lib/logger.ts`
- **Workers env**: Access via `c.env.X` (Hono context), not `process.env.X`
- **Auth**: Workers uses `x-api-key` header checked against `env.API_KEY` (value = Doppler `TCAD_API_KEY`)
- **TCAD API request format**: Body must use `{ pYear: { operator: "=", value }, fullTextSearch: { operator: "match", value } }` with pagination as query params `?page=N&pageSize=N`. Token passed as `Authorization: token` — the value goes in **bare, with no scheme at all**. The token worker returns `{"token":"eyJ…"}`, a raw JWT with no `Bearer ` prefix (verified 2026-08-08), so prefixing it makes TCAD return 500. This line previously claimed the worker's token already contained the prefix; the resulting instruction ("do not add a second Bearer") produced correct code for the wrong reason, and misleads anyone calling the API by hand. The canonical implementation is `workers/tcad-api/src/workflows/scraper.workflow.ts` (the original `server/src/lib/tcad-api-client.ts` reference lives in git history)
- **D1 dates**: All date fields are epoch-ms strings (`"1711773684000"`) — D1's JS binding auto-converts ISO 8601 TEXT, breaking Prisma. Use `nowEpoch()` for writes, `epochToISO()` for API responses (`utils/epoch-dates.ts`); never store ISO 8601 strings
- **D1 arrays**: `newPropertyIds` is `String` (JSON-serialized). Use `JSON.stringify()` on write, `JSON.parse()` on read
- **No `mode: "insensitive"`**: SQLite LIKE is case-insensitive for ASCII by default; Prisma + SQLite throws on it. `sanitizeWhereClause` (`claude.service.ts`) strips it from AI-generated queries

---

## Debugging

| Problem | Steps |
|---------|-------|
| DB connection failed | Check D1 dashboard; `wrangler d1 execute tcad-db --remote --command "SELECT 1"` |
| TCAD API auth failed | Token expired (5 min); check `wrangler tail` for refresh errors |
| TCAD API 504 on a scrape | The term is too big — TCAD times out before page 1. Not transient: `austin` has 504'd on all 3 attempts. Decompose into narrower fragments (`optimize-coverage.ts`) rather than retrying; see [SEARCH_TERMS.md](docs/SEARCH_TERMS.md#there-is-an-upper-size-bound-oversized-terms-504) |
| TCAD API 500 / 0 results | Verify request body matches the format in Code Standards (operator format, query string pagination, bare token with no `Bearer ` prefix). TCAD also returns 500 for genuinely empty terms |
| Workflows stuck | `wrangler workflows instances list scraper-workflow --status running` |
| Queue not processing | `wrangler queues list`; check consumer in `wrangler tail` |
| Workers deploy failed | `wrangler deploy --dry-run`; check `npx tsc --noEmit` in `workers/tcad-api/` |
| API 522/unreachable | Check Cloudflare dashboard; `wrangler tail` for errors |
| D1 date corruption | Dates stored as ISO 8601 instead of epoch ms; re-scrape affected records |
| D1 `SQLITE_CONSTRAINT` | Data type mismatch or missing required field in create call |
| CI lint fails on a `.md`/`.yml` file | Biome 2.6 formats markdown and YAML, not just TS. `npx biome check --write .` and commit the result as its own `style:` commit; 33 docs/workflow files had to be reformatted after the 2.6 upgrade |
| E2E a11y specs fail after a dependency bump | Usually a newer axe-core adding a rule, not a regression in our code — but the finding is real. axe-core 4.14 flagged `label-content-name-mismatch` on the header badge (accessible name did not contain its visible text, WCAG 2.5.3). Fix the markup; don't disable the rule |
| A doc quotes a test count | Don't trust it — re-run the suite. `CLAUDE.md` no longer pins counts for this reason; `BACKLOG.md`'s header still does, and `/backlog-migrate` can overwrite it with a stale value (regressed 55→52 on 2026-08-06). Verify with the commands under [Testing](#common-commands) before repeating a number from any doc |

---

## Access Points

| Environment | URL |
|------------|-----|
| Frontend (local) | http://localhost:5174 |
| Workers API (local) | http://localhost:8787 (`npm run dev` in workers/tcad-api/) |
| Frontend (prod) | https://alephatx.info |
| API (prod) | https://api.alephatx.info/api |
| Health (prod) | https://api.alephatx.info/health |
| Workers logs | `wrangler tail` (workers/tcad-api/) |
| Cloudflare dashboard | https://dash.cloudflare.com |
