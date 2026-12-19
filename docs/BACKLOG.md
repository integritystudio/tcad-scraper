# Backlog - Remaining Technical Debt

**Last Updated**: 2026-08-11 (T17 implemented d827ce6; **T16, T18 open**)
**Status**: All suites passing | TypeScript clean (root + workers) | Lint clean repo-wide — 0 errors, 0 warnings
_(Test counts are deliberately not pinned here — they went stale within hours every time. Run the suites; commands are in [CLAUDE.md](../CLAUDE.md#common-commands).)_

---

## Open Items

#### T16: Visual regression tests are macOS-only; add linux and windows baselines

**Priority**: P5 | **Source**: E2E triage (2026-08-08)
`e2e/visual.spec.ts` now skips unless `process.platform === "darwin"`, because Playwright keys each snapshot by OS and only the 6 darwin baselines are committed (`home-page`/`search-results` x chromium/firefox/webkit). On CI's ubuntu runner all 6 failed with "A snapshot doesn't exist ...-linux.png, writing actual" — a missing baseline, not a real visual diff. This was masked until 2026-08-08: while the dev server failed to boot the whole suite failed for that earlier reason, so the snapshot gap never surfaced, and the "126/126 E2E passing" figure in CLAUDE.md cannot have held on Linux. Net effect of the skip is that visual regressions are now caught only when someone runs the suite on a Mac — CI no longer checks them at all.

Fix: capture baselines on each OS (a CI job running `--update-snapshots` and uploading the PNGs as an artifact to commit) and drop the platform guard. Fonts and anti-aliasing differ enough between platforms that a darwin PNG cannot be reused, so each OS needs its own capture; the existing `maxDiffPixelRatio: 0.02` absorbs drift within a platform, not across them. Windows matters less than linux — CI runs ubuntu, so linux alone restores CI coverage. -- `e2e/visual.spec.ts`, `e2e/visual.spec.ts-snapshots/`

#### ~~T17: Anthropic is unfunded and the Grok fallback has no timeout~~ [Done]

**Priority**: P1 | **Source**: `performIO` production incident triage (2026-08-11)
`ANTHROPIC_API_KEY` returns HTTP 400 `invalid_request_error` — "Your credit balance is too low to access the Anthropic API" — verified directly against the API on 2026-08-11. It is a **billing state, not an auth failure**: the key is valid, so rotating or re-setting it changes nothing and only adding credits does. It fails in 0.22s, so it costs no latency.

Production therefore runs entirely on the xAI/Grok fallback. That path is correctly wired — `GET /api/properties/search/test` returns `provider: "grok"`, model `grok-4.20-0309-non-reasoning`, in 2.7s — and `shouldFallbackToGrok` does match the 400 + `/credit balance/i` case, so the handoff works. The problem is tail latency: the same call measured 0.54s, 3.3s, 7.7s and 10.6s across four attempts, and one hung past 300s. `callGrokAPI` passes no `AbortSignal`, so a hung call has nothing bounding it and burns the Worker's request budget before failing into the keyword fallback.

Every defect fixed in PR #37 (the D1 CPU crash, bm25 noise, the raw-sentence LIKE, cached degraded responses) is downstream of this path failing — those fixes make the degraded path behave, they do not stop it being entered.

Fix, in two independent parts: fund the Anthropic account, which removes the dependency on the fallback for most queries; and give **both** provider calls an `AbortSignal.timeout(...)` so a slow provider fails fast into the keyword path instead of consuming the request budget. The timeout is the durable half — funding alone leaves the identical exposure the next time either provider is slow. -- `workers/tcad-api/src/lib/claude.service.ts`

#### T18: FTS bm25 ranking is computed and then discarded

**Priority**: P3 | **Source**: search fallback review (2026-08-11)
The keyword fallback ranks ids by `bm25()` inside SQL, then returns them as `{ id: { in: ids } }`. The route hands that to `prisma.property.findMany` with `orderBy: orderBy || { scrapedAt: "desc" }`, and `orderBy` is undefined on every text-match path — so the rows come back sorted by scrape time, which has nothing to do with relevance. SQL `IN` does not preserve list order either, so even dropping the default would give rowid order, not rank.

Net effect: `FTS_BM25_WEIGHTS` — tuned deliberately so owner name and address outrank the legal plat text in `description`, which dropped "condominium" from 18 description-only hits in the top 20 to 0 — decides _which_ rows are returned but not the order they are shown in. The tuning is doing half its job.

Fix: preserve the SQL rank, either by re-sorting after `findMany` against the ranked id array, or by selecting the row data in the same ranked query instead of issuing a second `findMany`. The second is fewer round-trips but has to stay inside D1's 100-bound-param limit (see `FTS_MAX_PAGE_SIZE`). -- `workers/tcad-api/src/controllers/property.ts`, `workers/tcad-api/src/lib/keyword-search.ts`

#### T19: Natural-language search still 503s occasionally on large "how many" queries

**Priority**: P3 (was P2 until the 2026-12-19 fixes) | **Source**: production 503 triage (2026-12-18, commits 62bf2c8, 85de137)
"how many unclaimed properties are there in Austin" returned 503 "Database query failed" about 1 request in 7. The main cause was the model writing `{ name: null }` on a required field, which Prisma rejects. 62bf2c8 now falls back to keyword search on that rejection, and the prompt forbids it. One 503 remained in the next 65 requests, and it is not that cause: 25 local runs of the same parser against production D1 all passed. Suspected but unconfirmed: D1 load, since each such request aggregates and groups about 170,000 Austin rows. 85de137 makes `onError` log the wrapped cause, which it did not before. Next step: catch one in `wrangler tail` or Sentry and read the cause. -- `workers/tcad-api/src/controllers/property.ts`, `workers/tcad-api/src/index.ts`

**Done 2026-12-19**: cause confirmed as D1 load. 35 large searches sent back-to-back produced 21 × 503, and `wrangler tail` showed every cause as `D1 DB is overloaded. Too many resources consumed within a 10 second window`, from `findMany`, `count`, `groupBy` and `aggregate` alike. Three changes:

- an answer query now takes its total from the aggregate's `_count` instead of a separate `count()` scan, which removes one full scan;
- statistics are computed only for page 1, since the client never reads them on later pages, so paging costs 2 scans instead of 5;
- one retry after 1.5–2 s on that error; a second failure returns 503 with `Retry-After: 5`, and an overload no longer deletes the query's cached filter.

**Reopened 2026-12-19, after deploying it (version 6b9ff460)**: the same 35-request burst gave 13 × 503, down from 21. The requests were sent one at a time, not concurrently. 31 of the 35 needed the retry, and the log tail recorded 219 overload errors. Most failures were the broad Austin aggregates: average value of homes in Austin failed 4 of 5; how many properties in Austin and how many commercial properties in Austin each failed 3 of 5. Lake Drive and "unclaimed" passed 5 of 5. So one client issuing about one large search every 4 s is enough to saturate D1's window, and cutting scans is not sufficient. Next options:

- precompute per-city statistics (a stats table refreshed by cron) so "how many … in Austin" never scans 170k rows;
- serve aggregates from KV, keyed on the parsed filter;
- check with `EXPLAIN QUERY PLAN` whether `orderBy: scrapedAt` with skip/take sorts every match on each page, and whether an index on `(is_latest, city)` helps the `equals` filters (`contains` cannot use it).

**Update 2026-12-19, after 9aa2fb0 (migration 0007, Worker version 190a867b)**: three changes went live:

- a `city_stats` table, refreshed hourly;
- a `(is_latest, city, scraped_at)` index;
- city filters rewritten to an indexed `city IN (...)`.

D1 has no `sqlite_stat1`, so without the composite index the planner always picked `properties_is_latest_idx`. Rows read per query:

- one page of Austin: 659,504 → 50;
- a count of commercial properties in Austin: 498,443 → 160,751.

The same 35-request burst still gave 17 × 503 (13 before; the runs are noisy), with 26 retries and no other traffic on D1. Pure city searches are fixed: "how many properties are in Austin" passed 5 of 5, up from 2 of 5. Still failing:

- city plus zoning: homes and commercial properties in Austin, 4 of 5 each. Their answer path still makes 3 aggregate passes over ~160k rows;
- owner-name and address searches: LLC failed 4 of 5 and Lake Drive 3 of 5. A `contains` on name or address cannot use an index, so these scan all ~500k latest rows.

Failing queries in the log: 8 `findMany`, 6 `aggregate`, 3 `groupBy`. Next options:

- fold `aggregate` plus both `groupBy`s into one `groupBy(["city", "propType"])` with `_count`, `_sum`, `_min` and `_max`, and reduce it in JS. That makes one scan instead of three;
- check whether the overload retry adds load during a burst;
- for name and address searches, use the FTS table (`properties_fts`) instead of LIKE.

**Update 2026-12-19, a1af99d (committed, not deployed)**: the answer statistics now come from one `groupBy(["city", "propType"])`, reduced in `statisticsFromGroups`, instead of an aggregate plus two groupBys. Rows read for the statistics of a commercial-in-Austin search, measured with the equivalent SQL against production: 637k before (160k aggregate + 160k city groupBy + 316k prop_type groupBy), 316k now. It could be 162k. For `GROUP BY city, prop_type` the planner picks the old `properties_city_prop_type_idx`, which spans both roll years: grouping order makes no difference, and `INDEXED BY properties_is_latest_city_scraped_at_idx` reads 162,469. Two ways to get there, both production schema changes:

- add `(is_latest, city, prop_type)`;
- drop the four city-leading indexes that have neither `year` nor `is_latest` first (`city`, `city+prop_type`, `city+appraised_value`, `city+prop_type+appraised_value`). Every remaining query filters on one of those two columns, so these indexes now only mislead the planner, which has no `sqlite_stat1`, and cost writes. Check the list, stats and filter routes' plans before dropping them.

**Done 2026-12-19, migration 0008, applied to production in 12.4 s**: dropped the four city-leading indexes and added `(is_latest, city, prop_type)` and `(is_latest, city, appraised_value)`. The second replaces `properties_city_appraised_value_idx`: without it, "most valuable in <city>" would have read and sorted every row of the city. Before applying, local plans built from the migrations checked nine queries: search page, grouped statistics, superlative, keyword city count, both `/stats` groupBys, two list-route filters, and the `city_stats` refresh. All use an `is_latest` or `year` index. One minor change: the list route's city plus value-range filter now uses `(year, city)` instead of a range seek. In production, the grouped statistics read 316,156 → 160,751 rows (213 ms), and the Austin page and "most valuable in Austin" read 50 each. a1af99d (the grouped pass) is still not deployed.

**Measured 2026-12-19, Worker version 8ec741ba (63cdbba, deployed from a clean worktree)**: the 35-request burst gave **3 × 503**, against 21, 13 and 17 in the earlier runs. Overload errors in the log fell from 239 to 59, and retries from 26 to 18. Five searches passed 5 of 5: Austin count, LLC, unclaimed, Pflugerville, plus homes passing 4 of 5. Commercial in Austin and Lake Drive also passed 4 of 5. Of the remaining overload errors, 5 were `findMany` and 1 `groupBy`. Left open at P3 rather than closed, because a sustained burst still trips the limit now and then. Name and address searches (Lake Drive, LLC) still scan; the FTS idea above remains.

#### ~~T20: Street searches miss TCAD's abbreviated address format~~ [Done]

**Priority**: P2 | **Source**: E2E triage (2026-12-18)
"Oak Street" returns 0 rows in production. The model filters on the literal text "Oak Street" and even says so in its explanation, but TCAD stores addresses as `OAK ST`. Any query naming a street type in full (Street, Avenue, Drive, Boulevard) probably misses the same way. Fix: have the prompt map street types to TCAD's USPS abbreviations (`ST`, `AVE`, `DR`, `BLVD`…), or normalize them in `sanitizeWhereClause` before the query runs. Check that the E2E specs searching "Oak Street" still exercise the results path afterwards; today they pass on the "No properties found" branch. -- `workers/tcad-api/src/lib/claude.service.ts`

**Done 2026-12-19**: both fixes. The prompt now tells the model to write addresses as TCAD does, and `sanitizeWhereClause` rewrites any address filter the model still writes in full: a trailing street type (`Street` → `ST`, `Avenue` → `AVE`, 17 types) and a direction before a number (`West 6th` → `W 6th`). Only the last word is rewritten, so names such as `AVENUE F` and `GRAND AVENUE PKWY` survive. 249 properties are on `OAK ST`. The E2E check still needs the Worker deployed: after that, confirm the "Oak Street" specs render cards. The keyword fallback was already fine, because it ORs its tokens and `oak` matches.

#### T21: Raw search queries are sent to Meta, Google Analytics and Mixpanel (review)

**Priority**: P3 | **Source**: CODE_REVIEW.md finding 9 (2026-12-17), deferred by backlog-implementer
The query text, including partial queries from live search, goes to Meta Pixel, GA and Mixpanel. On an owner lookup that is often a person's name or home address, tied to the visitor's ad identity. Needs a decision before any code changes: send a query category or length instead, or drop the Meta `Search` payload. -- `src/lib/analytics.ts:67-97`, `src/hooks/usePropertySearch.ts`

#### ~~T22: Search results past the first 50 are still unreachable~~ [Done]

**Priority**: P3 | **Source**: CODE_REVIEW.md finding 2, partly fixed in 9f1a674 (2026-12-18)
The fix only relabelled the footer as "N loaded (M total)". Search and the initial load still request `limit=50` with no offset and ignore `pagination.hasMore`, so rows 51 onward cannot be viewed. Fix: fetch the next page by `offset` when the user pages past the loaded rows. -- `src/hooks/usePropertySearch.ts`, `src/components/features/PropertySearch/SearchResults.tsx`

**Done 2026-12-19**: `usePropertySearch.loadMore()` fetches the next 50 by `offset`, and the grid pages over the server total, loading before it moves onto a page that isn't held yet. Each `/search` call re-parses the query, and the models vary their filter run to run, so the Worker now caches each query's parsed filter in KV for an hour (`parseCacheKey`, keyed on a hash of the prompt and the query). Every page therefore uses page 1's filter.

#### T23: Card padding fix has no test coverage

**Priority**: P4 | **Source**: review of the CODE_REVIEW fixes (2026-12-18)
Finding 8's fix (`src/styles/layers.css` plus `@layer reset` in `App.css`) changes the padding and margins of every result card, but nothing exercises it. The visual snapshot searches "Oak Street", which returns 0 rows (T20), so no card is captured. Check it once on the live site, and give the visual spec a query that renders cards. -- `e2e/visual.spec.ts`, `src/styles/layers.css`

**Update 2026-12-19**: since T20, "Oak Street" returns 249 rows, so the visual spec now renders cards. Its macOS baseline was captured from the empty "No properties found" state, and CI skips visual specs on Linux (T16). Expect `search results match snapshot` to fail on the next local macOS run. Check the cards by eye, then re-baseline with `--update-snapshots`.

#### T24: GET /api/properties/stats returned an intermittent 500

**Priority**: P4 | **Source**: user report (2026-12-18)
Not reproduced: 6 calls all returned 200 (7.8 s cold, then about 1 s), `wrangler tail` showed no errors, and no scrape jobs were running. Possibly a cold-start timeout on the `groupBy` queries. 85de137's cause logging makes the next one diagnosable. Caching the response in KV would also remove the cold path. -- `workers/tcad-api/src/controllers/property.ts` (`/stats`)

**Update 2026-12-19**: possibly the same cause as T19. `/stats` aggregates the whole 2025 roll, which counts against D1's 10-second resource window like the search scans do. Check `wrangler tail` for "D1 DB is overloaded" on the next 500.

#### T25: "Worth" is read as assessed value, not appraised value

**Priority**: P4 | **Source**: zoning prompt test runs (2026-12-18) (review)
For "commercial properties in Austin worth over 5 million" the model filtered `assessedValue` and said so ("worth is interpreted as assessed value"). The card, the statistics and the year-over-year line all show `appraisedValue`, so filters and displayed values can disagree. Homestead caps make assessed lower than appraised, so such searches miss properties whose shown value qualifies. Decide which value "worth" and "expensive" mean, and say so in `SYSTEM_PROMPT`. -- `workers/tcad-api/src/lib/claude.service.ts`

#### T26: T17's entry still names `shouldFallbackToGrok`, which was removed

**Priority**: P5 | **Source**: session doc sweep (2026-12-18)
634296a replaced the Anthropic-to-Grok allow-list with any-error fallback, and f6365f4 added OpenAI between the two. Readers following T17's description will look for a function that no longer exists. Update the reference when T17 is migrated to a changelog. -- `docs/BACKLOG.md` (T17)

---

## Intentional Design Decisions

### M35: Hardcoded DISPLAY_YEAR = 2025 hides 2026 data

**Status**: Intentional — but the stated reason is now stale and the decision is due for review. The note read "TCAD appraised values for 2026 are marked as N/A until published (expected April/May 2026)"; as of 2026-08-08 TCAD serves 2026 with `valueReady: 1` and real appraised values, and the 2026 roll is being scraped into D1. `DISPLAY_YEAR` (`workers/tcad-api/src/controllers/property.ts`) still pins the frontend to 2025 deliberately, so the site does not show a partially-backfilled year. Flip it once 2026 coverage is comparable to 2025's.

---

**Latest migration**: August 8, 2026 frontend code review and FTS pagination fixes (M36–M43, L19–L21, C8–C9, T13–T15) migrated to [changelog/2026-08-08.md](changelog/2026-08-08.md) — T16 remains open above | Earlier: August 6, 2026 audit and scripts-review items (AUD-01 through AUD-08, D1-01 through D1-03, TC-10 through TC-18, T1, T2, T4–T12) migrated to [changelog/2026-08-06.md](changelog/2026-08-06.md)

#### T27: Page 2 can still re-parse the query if KV has not caught up

**Priority**: P4 | **Source**: T22 implementation (2026-12-19)
T22 caches each query's parsed filter in KV so every page uses page 1's filter. KV is eventually consistent: a value written at one edge location can take up to 60 s to become readable at another. If page 2 lands at a different location within that window, it misses the cache and asks the AI again, which can produce a different filter. That is the inconsistency the cache exists to prevent. It is rare in practice, because one browser usually reaches the same location. If it shows up, pass the parsed filter's cache key (or a hash of the filter) back to the client in page 1's response and have later pages send it, so they never depend on KV propagation. -- `workers/tcad-api/src/controllers/property.ts`, `src/hooks/usePropertySearch.ts`

#### T28: Abbreviated street filters over-match a little

**Priority**: P5 | **Source**: code review of f48a7f7 (2026-12-19)
T20 rewrites "Oak Street" to "Oak ST", but a `contains` filter has no word boundary, so "Cedar ST" also matches CEDAR STONE. Measured against whole-word matches:

- 0 extra rows for OAK ST, MAIN ST, PARK RD, RIVER RD and CONGRESS AVE;
- 1 extra for LAKE DR and HILL DR;
- 21 extra of 159 for CEDAR ST.

Accepted for now, since before the rewrite these filters matched nothing. The fix is to emit `{ OR: [{ endsWith: "X ST" }, { contains: "X ST " }] }`, but that means rewriting the parent clause, not just the field's operand. -- `workers/tcad-api/src/lib/claude.service.ts` (`ADDRESS_FIELDS` comment)

#### T29: City values the alias tables leave unmapped are missing from city searches

**Priority**: P4 | **Source**: city-alias work, b2cfb41 (2026-12-19)
`city-aliases.ts` maps 142 misspellings and 41 combined values, which takes `city_stats` from 399 values to 183 names. The rest are left out on purpose, so a search for their city never returns them:

- ambiguous: `CEDAR` (Cedar Park or Cedar Creek), `MAN` (Manor or Manchaca), `COPELAND` (probably Coupland), `WESTLAKE`, `WEST LAKE`, `LAKEWOOD`, `AISTOM`;
- prefixed: `106 AUSTIN`, `400 AUSTIN`, `102-133 AUSTIN`, `A AUSTIN`, `ST AUSTIN` and similar, about 15 rows that probably belong to Austin;
- districts and placeholders: `PFLUGERVILLE ISD`, `TCESD 3`, `*CITY OF AUSTIN`, `*VARIOUS LOC` (13), ZIP codes.

The tables are also static. A new scrape can add a misspelling that no one maps. Fix: resolve the ambiguous ones from each property's `zip` or coordinates, where present. Add a check, run after the hourly `city_stats` refresh or as a script, that lists values with no mapping and fewer than 100 properties, so new variants surface. -- `workers/tcad-api/src/lib/city-aliases.ts`

#### T30: Large or numerous city filters can exceed the bind limit

**Priority**: P4 | **Source**: city-alias work, b2cfb41 (2026-12-19)
`planCityFilter` caps variant *expansion* at `CITY_IN_MAX_VALUES` (80) per where clause. It does not cap the *direct* matches. A broad filter such as `city contains "a"` matches 252 of the 399 values. The rewrite turns that into a 252-value `IN` list, and the search then fails with "too many SQL variables" (503). Before 9aa2fb0 the same filter ran as a LIKE scan. The cap also degrades silently:

- "Austin or Pflugerville" gives Austin its 71 values, and Pflugerville then gets only its 11 direct matches, not its 44;
- Austin alone sits at 71 of 80, so a few new Austin variants would drop it back to direct matches.

Fix: leave a filter as written (a LIKE scan) when its direct matches exceed the budget. Log when expansion falls back. -- `workers/tcad-api/src/lib/city-stats.ts` (`expandCityVariants`, `planCityFilter`)

#### T31: PRISMA_D1_MAX_BIND_VALUES is copied from the adapter by hand

**Priority**: P4 | **Source**: 503 found while verifying the b2cfb41 deploy, fixed in 74b5888 (2026-12-19)
Every search with 98+ results returned 503 from 810faf7 (2026-12-18) until 74b5888. `loadEarlierYears` chunked at D1's 100 minus one, but `@prisma/adapter-d1` 6.19.2 allows 98 bound values. The new constant (98) is read from the adapter's `dist/index.js` (`MAX_BIND_VALUES`), so an adapter upgrade can change the real limit without anyone noticing. No test covers it: the unit tests mock Prisma, and nothing sends a 98-row page through the adapter. Fix: a test that fails when the installed adapter's `maxBindValues` differs from the constant. Add an E2E or smoke check that runs a natural-language search with 98+ results. -- `workers/tcad-api/src/utils/constants.ts`, `workers/tcad-api/src/controllers/property.ts` (`loadEarlierYears`)

#### T32: The city-count answer path has no route-level test

**Priority**: P4 | **Source**: b2cfb41 (2026-12-19)
`countCities`, `citiesOf` and `expandCityVariants` are unit-tested, but nothing tests the route path that uses them: `fillCityCounts`, the `CITY_COUNT_PLACEHOLDER` check, `loadAllCityStats` for an empty filter, and the `groupBy` fallback for other filters. The `${totalValue}` to `{totalValue}` rewrite in `formatAnswer` is also untested. Production was checked by hand: "how many cities are in tcad" answered 27 and 183. Fix: route tests in the style of `search-keyword-fallback.test.ts`, with a stubbed parse returning `{cityCount}` / `{majorCityCount}` templates. -- `workers/tcad-api/src/controllers/property.ts`

#### T33: Decide whether the "how many cities" answer keeps the distinct-name count (review)

**Priority**: P5 | **Source**: city count fix, b2cfb41 (2026-12-19)
The answer reads "There are 27 cities with at least 100 properties; 183 distinct city names appear in the records, most of the rest misspellings and variants." After T29's folding, 183 mostly counts the unmapped values: districts, ZIP codes, prefixed values. It describes data quality rather than geography. The user was asked whether to drop it and has not answered. If it goes, remove `{cityCount}` from the example in `SYSTEM_PROMPT`. Changing the prompt also changes `parseCacheKey`, so cached parses retire on their own. Related: no other distinct count exists (owners, ZIP codes, streets). The prompt tells the model to say so rather than guess. -- `workers/tcad-api/src/lib/claude.service.ts`

#### T34: T19's entry says a1af99d is not deployed; it now is

**Priority**: P5 | **Source**: deploy of b2cfb41 (2026-12-19)
T19's 2026-12-19 updates say "a1af99d (the grouped pass) is still not deployed". The deploys of b2cfb41 and 74b5888 (Worker versions 2bed8143 and 1f6d67cd) were built from `main`, which included a1af99d, a7c10fc and the docs commits after them. So the grouped pass is live. Burst measurements taken after 2026-12-19 01:30 include it. After 1f6d67cd, "properties with zoning CS" returned 503 once and then passed 3 of 3; this is not diagnosed, but probably T19's overload. Correct T19's note when it is next updated or migrated. -- `docs/BACKLOG.md` (T19)
