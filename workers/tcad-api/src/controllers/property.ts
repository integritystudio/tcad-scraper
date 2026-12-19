/**
 * Property controller — ported from server/src/controllers/property.controller.ts
 * Key changes: Express req/res → Hono context, per-request Prisma, no Bull queue (Phase 2).
 */

import type { Prisma } from "@prisma/client";
import type { Context } from "hono";
import { Hono } from "hono";
import { cache } from "hono/cache";
import {
	DEFAULT_TCAD_YEAR,
	MAX_QUERY_LIMIT,
} from "../../../../utils/constants";
import { notFound, unavailable } from "../../../../utils/http-errors";
import { TIME_MS } from "../../../../utils/units";
import type { AppEnv } from "../bindings";
import { statisticsFromGroups } from "../lib/answer-statistics";
import {
	type CityCounts,
	type CityStatsRow,
	countCities,
	planCityFilter,
	statisticsFromCityRows,
} from "../lib/city-stats";
import { apiKeyAuth, validateBody, validateQuery } from "../middleware/auth";
import type {
	AnswerStatistics,
	AnswerType,
	PropertyFilters,
} from "../types/property.types";
import {
	historyQuerySchema,
	monitorRequestSchema,
	naturalLanguageSearchQuerySchema,
	naturalLanguageSearchSchema,
	propertyFilterSchema,
	scrapeRequestSchema,
} from "../types/property.types";
import {
	FTS_MAX_PAGE_SIZE,
	PRISMA_D1_MAX_BIND_VALUES,
	RESPONSE_CACHE_TTL_SECONDS,
} from "../utils/constants";
import { epochToISO, nowEpoch } from "../utils/epoch-dates";
import { getErrorMessage } from "../utils/error-helpers";
import { transformPropertyToSnakeCase } from "../utils/property-transformers";

// Roll year for the list, stats and filter routes. Natural-language search
// does not use it: it covers every year, one row per property (is_latest).
// TODO: Update to 2026 when TCAD publishes 2026 appraised values
const DISPLAY_YEAR = 2025;

/** One earlier roll year of a search result, for its year-over-year line. */
interface EarlierYear {
	year: number;
	appraised_value: number;
	assessed_value: number | null;
}

// Ids per lookup: Prisma's D1 adapter binds at most 98 values, and isLatest
// takes one. At D1_MAX_BOUND_PARAMS - 1 (99) every search page of 98 rows,
// the default size, failed with "too many SQL variables" (2026-12-19).
const EARLIER_YEARS_CHUNK = PRISMA_D1_MAX_BIND_VALUES - 1;

/**
 * Earlier roll years of the given properties, newest first. Search returns
 * each property's latest record (is_latest = 1); these are its other ones.
 */
async function loadEarlierYears(
	prisma: AppEnv["Variables"]["prisma"],
	propertyIds: string[],
): Promise<Map<string, EarlierYear[]>> {
	const ids = [...new Set(propertyIds)];
	const chunks: string[][] = [];
	for (let i = 0; i < ids.length; i += EARLIER_YEARS_CHUNK) {
		chunks.push(ids.slice(i, i + EARLIER_YEARS_CHUNK));
	}
	const rows = (
		await Promise.all(
			chunks.map((chunk) =>
				prisma.property.findMany({
					where: { propertyId: { in: chunk }, isLatest: false },
					select: {
						propertyId: true,
						year: true,
						appraisedValue: true,
						assessedValue: true,
					},
					orderBy: { year: "desc" },
				}),
			),
		)
	).flat();

	const byProperty = new Map<string, EarlierYear[]>();
	for (const row of rows) {
		const years = byProperty.get(row.propertyId) ?? [];
		years.push({
			year: row.year,
			appraised_value: row.appraisedValue,
			assessed_value: row.assessedValue,
		});
		byProperty.set(row.propertyId, years);
	}
	return byProperty;
}

const app = new Hono<AppEnv>();

// POST /scrape — queue a scrape job (Phase 2: uses Workflows; stub for now)
app.post(
	"/scrape",
	apiKeyAuth,
	validateBody(scrapeRequestSchema),
	async (c) => {
		const { searchTerm, year: requestedYear } = c.get("validatedBody") as {
			searchTerm: string;
			year?: number;
		};
		// `|| DEFAULT` not `??` — parseInt yields NaN (not nullish) on a
		// missing or malformed TCAD_YEAR var.
		const year =
			requestedYear ?? (parseInt(c.env.TCAD_YEAR, 10) || DEFAULT_TCAD_YEAR);

		await c.env.SCRAPER_QUEUE.send({ searchTerm, year });

		return c.json(
			{ message: "Scrape job queued successfully", searchTerm, year },
			202,
		);
	},
);

// GET /jobs/:jobId — get job status (Phase 2: query ScrapeJob table)
app.get("/jobs/:jobId", async (c) => {
	const prisma = c.get("prisma");
	const jobId = c.req.param("jobId");

	const job = await prisma.scrapeJob.findUnique({ where: { id: jobId } });
	if (!job) {
		throw notFound("Job not found");
	}

	return c.json({
		id: job.id,
		status: job.status,
		progress: job.status === "completed" ? 100 : 0,
		resultCount: job.resultCount,
		error: job.error,
		createdAt: epochToISO(job.startedAt),
		completedAt: job.completedAt ? epochToISO(job.completedAt) : null,
	});
});

// GET / — list properties with filters (cached in Phase 3)
app.get("/", validateQuery(propertyFilterSchema), async (c) => {
	const prisma = c.get("prisma");
	const filters = c.get("validatedQuery") as PropertyFilters;
	const where = buildWhereClause(filters);

	const [properties, total] = await Promise.all([
		prisma.property.findMany({
			where,
			skip: filters.offset,
			take: filters.limit,
			orderBy: { scrapedAt: "desc" },
		}),
		prisma.property.count({ where }),
	]);

	return c.json({
		data: properties.map(transformPropertyToSnakeCase),
		pagination: {
			total,
			limit: filters.limit,
			offset: filters.offset,
			hasMore: filters.offset + filters.limit < total,
		},
	});
});

interface NaturalLanguageSearchParams {
	query: string;
	limit?: number;
	offset?: number;
}

// Shared by POST /search and the cacheable GET /search variant.
const runNaturalLanguageSearch = async (
	c: Context<AppEnv>,
	{ query, limit = FTS_MAX_PAGE_SIZE, offset = 0 }: NaturalLanguageSearchParams,
) => {
	const prisma = c.get("prisma");

	// Import claude service dynamically to keep this file focused
	const {
		parseNaturalLanguageQuery,
		sanitizeWhereClause,
		parseCacheKey,
		readCachedFilters,
		PARSE_CACHE_TTL_SECONDS,
	} = await import("../lib/claude.service");

	// One parse per query, shared by every page of its results (see
	// parseCacheKey). Optional so tests and local dev without KV still work.
	const kv = c.env.RESPONSE_CACHE as KVNamespace | undefined;
	const cacheKey = await parseCacheKey(query);

	// Always reassigned below, by the AI parse or by useKeywordFallback.
	let whereClause: Prisma.PropertyWhereInput = {};
	let orderBy: Prisma.PropertyOrderByWithRelationInput | undefined;
	let explanation: string | undefined;
	let answer: string | undefined;
	let answerType: string | undefined;
	// Set by the FTS keyword fallback when pagination runs in SQL. The caller
	// should use this total instead of prisma.property.count, and must not
	// apply skip/take to findMany (the page ids are already the correct page).
	let ftsPrecomputedTotal: number | undefined;
	// Tracks whether the response came from the keyword fallback rather than an
	// AI provider. Used below to suppress caching on GET /search: a degraded
	// response must not be served from the edge for the full TTL, since the AI
	// providers may recover before the cache entry expires.
	let wasDegraded = false;
	// Set when the AI's filter is a single city: its city_stats rows, which
	// supply the total and statistics without a scan (T19).
	let cityOnlyRows: CityStatsRow[] | undefined;

	// Degrade to FTS5 keyword search: used when no AI provider answers, and
	// when the filter a provider wrote is one Prisma rejects.
	const useKeywordFallback = async (reason: string) => {
		wasDegraded = true;
		console.warn(`${reason}, using keyword fallback`);
		const { searchKeywordFallback } = await import("../lib/keyword-search");
		// Still clamped: the schema allows an explicit limit up to MAX_QUERY_LIMIT,
		// which a single FTS page cannot serve.
		const fallback = await searchKeywordFallback(
			prisma,
			query,
			Math.min(limit, FTS_MAX_PAGE_SIZE),
			offset,
		);
		whereClause = fallback.whereClause;
		// The fallback sets orderBy when it recognized a superlative and
		// synthesized a structured query ("most valuable in Austin" ->
		// city = ? ORDER BY appraised_value DESC). Discarding it here would drop
		// the ordering that *is* the answer, leaving an unordered page of the
		// city. Undefined on the text-match paths, where the caller's default
		// applies.
		orderBy = fallback.orderBy;
		explanation = fallback.explanation;
		answer = undefined;
		answerType = undefined;
		ftsPrecomputedTotal = fallback.precomputedTotal;
		cityOnlyRows = undefined;
	};

	try {
		let parsed = readCachedFilters(
			kv ? await kv.get(cacheKey).catch(() => null) : null,
		);
		if (!parsed) {
			({ filters: parsed } = await parseNaturalLanguageQuery(query, {
				anthropic: c.env.ANTHROPIC_API_KEY,
				openai: c.env.OPENAI_API_KEY,
				grok: c.env.XAI_API_KEY,
			}));
			// Best effort: a failed write only costs a re-parse next time.
			await kv
				?.put(cacheKey, JSON.stringify(parsed), {
					expirationTtl: PARSE_CACHE_TTL_SECONDS,
				})
				.catch((err: unknown) =>
					console.warn(`Parse cache write failed: ${getErrorMessage(err)}`),
				);
		}
		whereClause = sanitizeWhereClause(
			parsed.whereClause,
		) as Prisma.PropertyWhereInput;
		orderBy = parsed.orderBy;
		explanation = parsed.explanation;
		answer = parsed.answer;
		answerType = parsed.answerType;
	} catch (err) {
		// No AI provider reachable (e.g. exhausted credits on every provider).
		await useKeywordFallback(
			`AI query parsing failed (${getErrorMessage(err)})`,
		);
	}

	if (!wasDegraded) {
		const plan = await planCityFilter(c.env.DB, whereClause);
		whereClause = plan.whereClause;
		cityOnlyRows = plan.cityOnlyRows;
	}

	const respond = async () => {
		// Every roll year, but only each property's latest record, so a property
		// held for both 2025 and 2026 counts once (its 2026 values) and one held
		// for a single year still appears. Earlier years ride along per result.
		const latestClause: Prisma.PropertyWhereInput = {
			...whereClause,
			isLatest: true,
		};

		// Rows this request can actually serve. The FTS fallback returns a single
		// SQL page, so it cannot honour a limit above FTS_MAX_PAGE_SIZE; every other
		// path pages in Prisma at the requested limit. Reported as `pagination.limit`
		// so a client paging on it steps by what it received — echoing the requested
		// value instead skipped ranks FTS_MAX_PAGE_SIZE..limit-1 of every page (T15).
		const effectiveLimit =
			ftsPrecomputedTotal === undefined
				? Math.min(limit, MAX_QUERY_LIMIT)
				: Math.min(limit, FTS_MAX_PAGE_SIZE);

		try {
			// When the FTS fallback ran SQL pagination, the returned ids are already
			// the correct page and the total was pre-computed — skip Prisma's count
			// and do not re-apply skip/take (which would paginate within the page).
			const findPage = prisma.property.findMany({
				where: latestClause,
				orderBy: orderBy || { scrapedAt: "desc" },
				...(ftsPrecomputedTotal === undefined
					? { skip: offset, take: effectiveLimit }
					: {}),
			});

			let statistics: AnswerStatistics | undefined;
			let formattedAnswer: string | undefined;
			let properties: Awaited<typeof findPage>;
			let total: number;

			// Each query below scans every matching row — ~170,000 for "in
			// Austin" — and D1 rate-limits the whole database on resources spent
			// per 10 seconds ("D1 DB is overloaded", T19). So: the answer's
			// statistics only on the first page (the client reads them only
			// there), and the total from the aggregate's _count rather than a
			// separate count() scan.
			if (cityOnlyRows) {
				// city_stats already holds the total and statistics (refreshed
				// hourly, so the total can trail a fresh scrape by a few rows).
				const fromStats = statisticsFromCityRows(cityOnlyRows);
				properties = await findPage;
				total = fromStats.total;
				if (answer && offset === 0 && total > 0) {
					statistics = fromStats.statistics;
					formattedAnswer = formatAnswer(answer, total, statistics);
				}
			} else if (answer && offset === 0 && ftsPrecomputedTotal === undefined) {
				// One grouped pass instead of an aggregate plus two groupBys: the
				// three each scanned every matching row (T19).
				const [page, groups] = await Promise.all([
					findPage,
					prisma.property.groupBy({
						by: ["city", "propType"],
						where: latestClause,
						_count: true,
						_sum: { appraisedValue: true },
						_min: { appraisedValue: true },
						_max: { appraisedValue: true },
					}),
				]);
				properties = page;
				const fromGroups = statisticsFromGroups(groups);
				total = fromGroups.total;

				if (total > 0) {
					statistics = fromGroups.statistics;
					formattedAnswer = formatAnswer(answer, total, statistics);
				}
			} else {
				[properties, total] = await Promise.all([
					findPage,
					ftsPrecomputedTotal !== undefined
						? Promise.resolve(ftsPrecomputedTotal)
						: prisma.property.count({ where: latestClause }),
				]);
			}

			// "How many cities" counts distinct city names, which no row total
			// can answer: before {cityCount} existed the model wrote
			// "{count} distinct cities" and reported 253,757 properties as
			// cities (2026-12-19). Read only when the template asks for it.
			if (formattedAnswer && CITY_COUNT_PLACEHOLDER.test(formattedAnswer)) {
				// No filter: city_stats holds every city, so skip the full scan.
				const statsRows =
					cityOnlyRows ??
					(Object.keys(whereClause).length === 0
						? await loadAllCityStats(c.env.DB)
						: undefined);
				const groups = statsRows
					? statsRows.map((r) => ({ city: r.city, count: r.property_count }))
					: (
							await prisma.property.groupBy({
								by: ["city"],
								where: latestClause,
								_count: true,
							})
						).map((g) => ({ city: g.city, count: g._count }));
				formattedAnswer = fillCityCounts(formattedAnswer, countCities(groups));
			}

			const earlierYears = await loadEarlierYears(
				prisma,
				properties.map((p) => p.propertyId),
			);

			// Prevent hono/cache from storing a degraded (keyword-fallback) response
			// for the full TTL. The AI providers may recover before the cache entry
			// expires; serving a no-store response lets the next request retry them.
			if (wasDegraded) {
				c.header("Cache-Control", "no-store");
			}

			return c.json({
				data: properties.map((p) => ({
					...transformPropertyToSnakeCase(p),
					earlier_years: earlierYears.get(p.propertyId) ?? [],
				})),
				pagination: {
					total,
					limit: effectiveLimit,
					offset,
					hasMore: offset + properties.length < total,
				},
				query: {
					original: query,
					explanation,
					answer: formattedAnswer,
					answerType: answerType as AnswerType | undefined,
					statistics,
				},
			});
		} catch (err) {
			throw unavailable("Database query failed", { cause: err });
		}
	};

	try {
		return await respond();
	} catch (err) {
		// The model wrote a filter Prisma rejects before it reaches D1 — e.g.
		// `{ name: null }` for "unclaimed" when `name` is required, which 503'd
		// about 1 request in 7 for that query (2026-12-18). The question is
		// still answerable by keyword, so answer it that way, not with a 503.
		const cause = err instanceof Error ? err.cause : undefined;
		// Unless D1 was just busy, don't keep a cached filter that may be the
		// cause: every later page of this query would replay it for an hour.
		if (!wasDegraded && !isD1OverloadError(cause)) {
			await kv?.delete(cacheKey).catch(() => undefined);
		}
		if (!wasDegraded && isPrismaValidationError(cause)) {
			await useKeywordFallback(
				`AI filter rejected by Prisma (${getErrorMessage(cause).slice(-200)})`,
			);
			return respond();
		}
		// D1's 10-second resource window (T19) clears quickly; one paced retry
		// turns most of these into a 200. A second failure stays a 503, so a
		// burst is not answered with more load.
		if (isD1OverloadError(cause)) {
			console.warn(
				JSON.stringify({ event: "d1_overloaded_retry", offset, query }),
			);
			await new Promise((r) =>
				setTimeout(r, D1_OVERLOAD_RETRY_MS + Math.random() * 500),
			);
			return respond();
		}
		throw err;
	}
};

/** Pause before retrying a search that hit D1's resource rate limit. */
const D1_OVERLOAD_RETRY_MS = 1500;

/** D1's per-database rate limit: "Too many resources consumed within a 10 second window". */
function isD1OverloadError(err: unknown): boolean {
	return getErrorMessage(err).includes("D1 DB is overloaded");
}

/** Fill the AI's answer template with the computed count and total value. */
/** Every city_stats row, or undefined if the table is missing or empty. */
async function loadAllCityStats(
	db: D1Database,
): Promise<Pick<CityStatsRow, "city" | "property_count">[] | undefined> {
	try {
		const { results } = await db
			.prepare("SELECT city, property_count FROM city_stats")
			.all<Pick<CityStatsRow, "city" | "property_count">>();
		return results.length > 0 ? results : undefined;
	} catch {
		return undefined;
	}
}

const CITY_COUNT_PLACEHOLDER = /\{(?:majorCityCount|cityCount)\}/;

function fillCityCounts(answer: string, cities: CityCounts): string {
	return answer
		.replaceAll("{cityCount}", cities.cityCount.toLocaleString())
		.replaceAll("{majorCityCount}", cities.majorCityCount.toLocaleString());
}

function formatAnswer(
	answer: string,
	total: number,
	statistics: AnswerStatistics,
): string {
	// The value is formatted with its own "$"; models write "${totalValue}"
	// anyway ("…a total appraised value of ${totalValue}"), which read "$$".
	return answer
		.replaceAll("$" + "{totalValue}", "{totalValue}")
		.replaceAll("{count}", total.toLocaleString())
		.replaceAll(
			"{totalValue}",
			statistics.totalValue
				? new Intl.NumberFormat("en-US", {
						style: "currency",
						currency: "USD",
						maximumFractionDigits: 0,
					}).format(statistics.totalValue)
				: "$0",
		);
}

/** Prisma's client-side rejection of a malformed query (never reaches D1). */
function isPrismaValidationError(err: unknown): boolean {
	return err instanceof Error && err.name === "PrismaClientValidationError";
}

// POST /search — natural language search (Claude AI)
app.post("/search", validateBody(naturalLanguageSearchSchema), async (c) => {
	const params = c.get("validatedBody") as NaturalLanguageSearchParams;
	return runNaturalLanguageSearch(c, params);
});

// GET /search — same semantics, but cacheable: hono/cache stores responses
// in the Cache API keyed on the full URL, so repeat queries within the TTL
// are served from the edge without hitting the AI providers or D1 at all.
app.get(
	"/search",
	cache({
		cacheName: "tcad-search",
		cacheControl: `max-age=${RESPONSE_CACHE_TTL_SECONDS}`,
	}),
	validateQuery(naturalLanguageSearchQuerySchema),
	async (c) => {
		const params = c.get("validatedQuery") as NaturalLanguageSearchParams;
		return runNaturalLanguageSearch(c, params);
	},
);

// GET /search/test — check the AI query-parsing path end to end.
// Reports which provider answered: this request may be served by Anthropic or
// by the Grok fallback, and the whole point of a diagnostic is to say which.
app.get("/search/test", async (c) => {
	const { parseNaturalLanguageQuery, AI_PROVIDER_LABELS } = await import(
		"../lib/claude.service"
	);
	const testQuery = "properties in Austin";

	try {
		const { filters, provider, model } = await parseNaturalLanguageQuery(
			testQuery,
			{
				anthropic: c.env.ANTHROPIC_API_KEY,
				openai: c.env.OPENAI_API_KEY,
				grok: c.env.XAI_API_KEY,
			},
		);
		return c.json({
			success: true,
			message: `${AI_PROVIDER_LABELS[provider]} API connection successful`,
			provider,
			// The model the provider reports serving, which is not always the one
			// requested — xAI substitutes silently for an unknown model name.
			model,
			testQuery,
			result: filters,
		});
	} catch (err) {
		throw unavailable("Unable to process natural language query.", {
			cause: err,
		});
	}
});

// GET /history — scrape job history
app.get("/history", validateQuery(historyQuerySchema), async (c) => {
	const prisma = c.get("prisma");
	const { limit = 20, offset = 0 } = c.get("validatedQuery") as {
		limit?: number;
		offset?: number;
	};

	const [jobs, total] = await Promise.all([
		prisma.scrapeJob.findMany({
			orderBy: { startedAt: "desc" },
			skip: offset,
			take: limit,
		}),
		prisma.scrapeJob.count(),
	]);

	return c.json({
		data: jobs.map((job) => ({
			...job,
			startedAt: epochToISO(job.startedAt),
			completedAt: job.completedAt ? epochToISO(job.completedAt) : null,
		})),
		pagination: { total, limit, offset, hasMore: offset + limit < total },
	});
});

// GET /stats — property statistics
app.get("/stats", async (c) => {
	const prisma = c.get("prisma");
	const yearFilter = { year: DISPLAY_YEAR };

	const [totalProperties, totalJobs, recentJobs, cityStats, typeStats] =
		await Promise.all([
			prisma.property.count({ where: yearFilter }),
			prisma.scrapeJob.count(),
			prisma.scrapeJob.count({
				where: { startedAt: { gte: String(Date.now() - TIME_MS.DAY) } },
			}),
			prisma.property.groupBy({
				by: ["city"],
				_count: true,
				where: { ...yearFilter, city: { not: null } },
				orderBy: { _count: { city: "desc" } },
				take: 10,
			}),
			prisma.property.groupBy({
				by: ["propType"],
				_count: true,
				where: yearFilter,
				_avg: { appraisedValue: true },
				orderBy: { _count: { propType: "desc" } },
			}),
		]);

	return c.json({
		totalProperties,
		totalJobs,
		recentJobs,
		cityDistribution: cityStats,
		propertyTypeDistribution: typeStats,
	});
});

// POST /monitor — add monitored search
app.post(
	"/monitor",
	apiKeyAuth,
	validateBody(monitorRequestSchema),
	async (c) => {
		const prisma = c.get("prisma");
		const { searchTerm, frequency = "daily" } = c.get("validatedBody") as {
			searchTerm: string;
			frequency?: string;
		};

		const now = nowEpoch();
		const monitoredSearch = await prisma.monitoredSearch.upsert({
			where: { searchTerm },
			update: { active: true, frequency, updatedAt: now },
			create: { searchTerm, frequency, createdAt: now, updatedAt: now },
		});

		return c.json({
			message: "Search term added to monitoring",
			data: monitoredSearch,
		});
	},
);

// GET /monitor — list monitored searches
app.get("/monitor", async (c) => {
	const prisma = c.get("prisma");
	const monitoredSearches = await prisma.monitoredSearch.findMany({
		where: { active: true },
		orderBy: { createdAt: "desc" },
	});
	return c.json({ data: monitoredSearches });
});

function buildWhereClause(filters: PropertyFilters): Prisma.PropertyWhereInput {
	const where: Prisma.PropertyWhereInput = { year: DISPLAY_YEAR };

	if (filters.searchTerm) {
		where.OR = [
			{ searchTerm: { contains: filters.searchTerm } },
			{ name: { contains: filters.searchTerm } },
			{ propertyAddress: { contains: filters.searchTerm } },
		];
	}

	if (filters.city) where.city = filters.city;
	if (filters.propType) where.propType = filters.propType;

	if (filters.minValue || filters.maxValue) {
		where.appraisedValue = {};
		if (filters.minValue) where.appraisedValue.gte = filters.minValue;
		if (filters.maxValue) where.appraisedValue.lte = filters.maxValue;
	}

	return where;
}

export { app as propertyRoutes };
