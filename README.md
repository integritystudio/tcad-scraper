# TCAD Scraper

Search Travis County property tax records in plain English.

**[alephatx.info](https://alephatx.info)** collects property records from the Travis Central Appraisal District (TCAD) and makes them searchable: type a question such as _"commercial properties in Round Rock worth over $2 million"_ or _"how many properties are owned by trusts"_, and get matching properties with their owners, addresses and appraised values.

The same data is available through a public REST API at `https://api.alephatx.info`.

- [Using the website](#using-the-website)
- [Using the API](#using-the-api)
- [The data](#the-data)
- [How search works](#how-search-works)
- [Running it locally](#running-it-locally)
- [Project layout](#project-layout)
- [Documentation](#documentation)

## Using the website

Go to [alephatx.info](https://alephatx.info) and type a question in the search box. You can search by:

- **Location**: "properties in Pflugerville", "homes on Barton Springs Rd"
- **Value**: "worth over 500k", "appraised under $300,000"
- **Owner**: "owned by Smith", "properties owned by LLCs"
- **Type**: "commercial buildings in Austin"
- **Questions**: "how many properties are in Manor", "average appraised value in Lakeway"

…or any combination. Each result card expands to show the full record, including appraised and assessed values side by side.

## Using the API

Base URL: `https://api.alephatx.info`. Read endpoints need no key. Responses are JSON.

### Natural-language search

```bash
curl -X POST https://api.alephatx.info/api/properties/search \
  -H "Content-Type: application/json" \
  -d '{"query": "residential properties in Austin worth over 1 million", "limit": 25}'
```

Body: `query` (required, up to 500 characters), `limit` (1–1000), `offset`. The response contains `data` (matching properties), `pagination`, and a `query` object explaining how the question was interpreted, with an `answer` for count or statistics questions.

`GET /api/properties/search?query=...&limit=...&offset=...` does the same thing and is cached for 5 minutes, so prefer it for repeated queries.

### Filtered listing

```bash
curl "https://api.alephatx.info/api/properties?city=Austin&minValue=500000&limit=25"
```

Query parameters: `city`, `propType`, `searchTerm`, `minValue`, `maxValue`, `limit` (default 98, max 1000), `offset`.

### Other endpoints

| Endpoint                          | Returns                                           |
| --------------------------------- | ------------------------------------------------- |
| `GET /health`                     | Service status and total property count           |
| `GET /api/properties/stats`       | Property counts by city and type                  |
| `GET /api/properties/history`     | Recent scrape jobs                                |
| `GET /api/properties/jobs/:jobId` | Status of one scrape job                          |
| `GET /api/properties/search/test` | Which AI provider is currently answering searches |

Writing endpoints (`POST /api/properties/scrape`, `POST /api/properties/monitor`) require an `x-api-key` header and are for the project's operators.

**Browser use:** the API accepts cross-origin requests only from `alephatx.info`. Server-side and command-line clients (no `Origin` header) are not restricted. There is no rate limiting, so please be considerate.

## The data

- **Coverage:** about 484,000 properties for each of the 2025 and 2026 tax years, close to the full Travis County roll. The live count is at [`/health`](https://api.alephatx.info/health).
- **Fields:** owner name, property address and city, property type, appraised, assessed, land and improvement values, TCAD property ID and geographic ID, legal description, owner mailing address, zoning, acreage and coordinates.
- **Freshness:** records are collected from TCAD's public search and refreshed by re-scraping. Some detail fields (mailing address, zoning, acreage and similar) are only present on records collected or refreshed since August 2026.
- **Source:** the [Travis Central Appraisal District](https://travis.prodigycad.com). This project is not affiliated with TCAD. For official values, check TCAD directly.

## How search works

A natural-language query is sent to an AI model, which translates it into a database filter. The filter, not the model, decides which records come back, and the response's `query.explanation` shows how the question was read.

Search covers both tax years and lists each property once, at its most recent year (2026 for almost all of them). Each result also carries its earlier years' values in `earlier_years`, which the website shows as the change from the year before.

**Residential, commercial and industrial are approximate.** TCAD's data does not record those categories, so the search infers them from zoning codes. Only about half of records have zoning, so such searches miss many matching properties, and the explanation says so.

Three providers are tried in order, each used only if the one before it fails:

1. **Anthropic** — Claude Haiku 5.5
2. **OpenAI** — GPT-6 Luna
3. **xAI** — Grok 4.20

If all three are unavailable, the search falls back to a keyword search, so it still answers, with simpler matching. Each AI-parsed search costs well under a tenth of a cent; see [docs/QUERY_PRICING.md](docs/QUERY_PRICING.md).

## Running it locally

**Prerequisites:** Node.js 22 (see `.node-version`) and npm.

```bash
git clone https://github.com/aledlie/tcad-scraper.git
cd tcad-scraper
npm install

# API: local D1 database + dev server on http://localhost:8787
cd workers/tcad-api
npm install
npx prisma generate
npx wrangler d1 execute tcad-db --local --file prisma/migrations/0001_init.sql
cp .dev.vars.example .dev.vars   # then fill in the keys you have
npm run dev

# Frontend (separate terminal, from the repo root) on http://localhost:5174
npm run dev
```

The local database starts empty. Natural-language search needs at least one AI provider key in `.dev.vars` (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `XAI_API_KEY`); without one, searches use the keyword fallback.

**Tests:**

```bash
npx vitest run                                   # Frontend unit tests
cd workers/tcad-api && npm test                  # API tests
npx vitest run --dir scripts --config scripts/vitest.config.ts   # Script tests
npm run test:e2e                                 # Playwright end-to-end tests
npm run lint                                     # Biome lint + format check
```

## Project layout

```
tcad-scraper/
├── src/                 # Website (React 19 + Vite), deployed to GitHub Pages
├── workers/tcad-api/    # API (Cloudflare Workers + Hono), D1 database, scraping workflow
├── workers/tcad-token/  # Worker that keeps the TCAD access token fresh
├── scripts/             # Command-line tools for planning and running scrapes
├── shared/              # Types shared by the website and the API
├── e2e/                 # Playwright end-to-end tests
└── docs/                # Documentation
```

Built with TypeScript on Cloudflare (Workers, D1, Queues, Workflows, KV), Prisma, Zod and React.

## Documentation

**For developers working on the project:**

- **[CLAUDE.md](CLAUDE.md)** — architecture decisions, commands, code standards, deployment and debugging
- **[docs/QUERY_PRICING.md](docs/QUERY_PRICING.md)** — AI search providers, per-query cost and test results
- **[docs/SEARCH_TERMS.md](docs/SEARCH_TERMS.md)** — how scrape terms are chosen to cover the whole roll
- **[scripts/README.md](scripts/README.md)** — the command-line tools
- **[docs/ANALYTICS.md](docs/ANALYTICS.md)** — website analytics (GA4 and Meta Pixel) and privacy
- **[PropertySearch guide](src/components/features/PropertySearch/README.md)** — the search results UI
- **[docs/CHANGELOG.md](docs/CHANGELOG.md)** and **[docs/BACKLOG.md](docs/BACKLOG.md)** — history and open items

## Contributing

Front-end architecture and initial TCAD scraping logic: John Skelton
Authentication, API, queue management and batch optimization: Alyshia Ledlie

Bugs and questions: [GitHub issues](https://github.com/aledlie/tcad-scraper/issues).

## License

Proprietary. All rights reserved.

---

**Built with ❤️ for Karen, by John, Micah, and Alyshia**
