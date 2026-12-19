/**
 * Precomputed per-city statistics (migration 0007, T19).
 *
 * Natural-language search hit D1's per-database rate limit: an "in Austin"
 * search ran four or five queries, and each read 500,000-660,000 rows because
 * `city contains "Austin"` (a LIKE '%Austin%') cannot use an index. This module
 * removes both costs:
 *
 * - `planCityFilter` turns every `city` string filter into `city IN (...)`,
 *   resolved against the ~400 cities in city_stats, so the queries use the
 *   (is_latest, city, scraped_at) index and read only that city's rows.
 * - When the city is the *only* filter, the total and the answer statistics
 *   come from city_stats rows instead of an aggregate scan.
 *
 * city_stats is refreshed hourly, so a city first scraped within the hour is
 * missing from it. `planCityFilter` then leaves that filter as written: a
 * slower query, never a wrong one.
 */
import type { Prisma } from "@prisma/client";
import type { AnswerStatistics } from "../types/property.types";
import { PRISMA_D1_MAX_BIND_VALUES } from "../utils/constants";
import { citiesOf } from "./city-aliases";

/**
 * Most city values the rewritten `IN` lists of one where clause may bind
 * together. Prisma's D1 adapter binds at most 98 values a query, and the search adds
 * is_latest, paging and the model's other conditions. Variant expansion that
 * would push the total past this keeps the values matched directly instead.
 */
export const CITY_IN_MAX_VALUES = PRISMA_D1_MAX_BIND_VALUES - 18;

export interface CityStatsRow {
	city: string;
	property_count: number;
	total_value: number;
	min_value: number;
	max_value: number;
	/** JSON: [{"type":"R","count":n}], the five largest prop_type counts. */
	prop_types: string;
}

/**
 * Rebuild city_stats from each property's latest row. Two statements in one
 * batch, so a reader never sees the table empty. The per-city prop_type
 * subquery uses the (is_latest, city, scraped_at) index.
 */
export const CITY_STATS_REFRESH_SQL = [
	"DELETE FROM city_stats",
	`INSERT INTO city_stats
	   (city, property_count, total_value, min_value, max_value, prop_types, updated_at)
	 SELECT c.city, c.n, c.total, c.lo, c.hi,
	   (SELECT json_group_array(json_object('type', t.prop_type, 'count', t.n))
	      FROM (SELECT prop_type, COUNT(*) AS n FROM properties
	             WHERE is_latest = 1 AND city = c.city
	             GROUP BY prop_type ORDER BY n DESC LIMIT 5) t),
	   CAST(CAST(strftime('%s', 'now') AS INTEGER) * 1000 AS TEXT)
	 FROM (SELECT city, COUNT(*) AS n, SUM(appraised_value) AS total,
	              MIN(appraised_value) AS lo, MAX(appraised_value) AS hi
	         FROM properties
	        WHERE is_latest = 1 AND city IS NOT NULL AND city != ''
	        GROUP BY city) c`,
];

/** Hourly cron: rebuild city_stats. */
export async function refreshCityStats(db: D1Database): Promise<number> {
	const results = await db.batch(
		CITY_STATS_REFRESH_SQL.map((sql) => db.prepare(sql)),
	);
	return results[1]?.meta.changes ?? 0;
}

type CityOperator = "equals" | "contains" | "startsWith" | "endsWith";
const CITY_OPERATORS: CityOperator[] = [
	"equals",
	"contains",
	"startsWith",
	"endsWith",
];

/** A single-operator string filter on city, or null for any other shape. */
function cityCondition(
	value: unknown,
): { op: CityOperator; text: string } | null {
	if (typeof value === "string") return { op: "equals", text: value };
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const entries = Object.entries(value);
	if (entries.length !== 1) return null;
	const [op, text] = entries[0];
	return CITY_OPERATORS.includes(op as CityOperator) && typeof text === "string"
		? { op: op as CityOperator, text }
		: null;
}

/**
 * The city_stats rows a condition matches, with Prisma's semantics on SQLite:
 * `equals` is `=` (case-sensitive), the others are LIKE (ASCII
 * case-insensitive) with `%` and `_` in the operand taken literally.
 */
async function matchCities(
	db: D1Database,
	{ op, text }: { op: CityOperator; text: string },
): Promise<CityStatsRow[]> {
	const escaped = text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
	const [clause, bind] =
		op === "equals"
			? ["city = ?", text]
			: [
					"city LIKE ? ESCAPE '\\'",
					op === "contains"
						? `%${escaped}%`
						: op === "startsWith"
							? `${escaped}%`
							: `%${escaped}`,
				];
	const { results } = await db
		.prepare(
			`SELECT city, property_count, total_value, min_value, max_value, prop_types
			   FROM city_stats WHERE ${clause}`,
		)
		.bind(bind)
		.all<CityStatsRow>();
	return results;
}

export interface CityPlan {
	/** The where clause with every resolvable city filter as `city IN (...)`. */
	whereClause: Prisma.PropertyWhereInput;
	/**
	 * Set when the clause was nothing but one city filter: the matching
	 * city_stats rows, from which the total and statistics can be read.
	 */
	cityOnlyRows?: CityStatsRow[];
}

/**
 * Add every city_stats row that spells the same city as `matched` or as the
 * filter text, or names it among several (city-aliases): "Bee Cave" then also
 * finds LAKEWAY/BEE CAVE, and "Pflugerville" the 167
 * properties filed under PLUGERVILLE, PLFUGERVILLE and 32 other misspellings,
 * and an `equals: "Austin"` the 160,750 filed as AUSTIN, not just the 10 as
 * "Austin". Returns `matched` unchanged if the expansion has more than
 * `budget` rows.
 */
export function expandCityVariants(
	matched: CityStatsRow[],
	all: CityStatsRow[],
	text: string,
	budget = CITY_IN_MAX_VALUES,
): CityStatsRow[] {
	// Only single-city values set the target. A combined value the filter
	// matched ("Lakeway" -> LAKEWAY/BEE CAVE) is kept, but must not widen the
	// search to every Bee Cave property.
	const cities = new Set(
		[...matched.map((r) => r.city), text]
			.map(citiesOf)
			.filter((c) => c.length === 1)
			.map(([c]) => c),
	);
	const seen = new Set(matched.map((r) => r.city));
	const expanded = [
		...matched,
		...all.filter(
			(r) => !seen.has(r.city) && citiesOf(r.city).some((c) => cities.has(c)),
		),
	];
	return expanded.length <= budget ? expanded : matched;
}

/**
 * Rewrite city filters into indexed `IN` lists, including misspelled variants
 * of the cities matched. Walks AND/OR/NOT, the only
 * places the search prompt nests conditions. Leaves a filter as written when
 * city_stats is empty or missing, or holds no matching city — the cron may
 * not have run since that city was scraped.
 */
export async function planCityFilter(
	db: D1Database,
	whereClause: Prisma.PropertyWhereInput,
): Promise<CityPlan> {
	let statsAvailable = true;
	let allRows: CityStatsRow[] | undefined;
	// Shared by every city filter in the clause: "Austin or Pflugerville"
	// expands to 71 + 44 values, past D1's limit for one query.
	let budget = CITY_IN_MAX_VALUES;
	const resolve = async (value: unknown): Promise<CityStatsRow[] | null> => {
		const condition = cityCondition(value);
		if (!condition || !statsAvailable) return null;
		try {
			// ~400 rows; read once per plan, only when a filter names a city.
			allRows ??= (
				await db
					.prepare(
						`SELECT city, property_count, total_value, min_value, max_value, prop_types
						   FROM city_stats`,
					)
					.all<CityStatsRow>()
			).results;
			const rows = expandCityVariants(
				await matchCities(db, condition),
				allRows,
				condition.text,
				budget,
			);
			budget -= rows.length;
			return rows.length > 0 ? rows : null;
		} catch {
			// Table missing (migration not applied) or D1 busy: skip the rewrite.
			statsAvailable = false;
			return null;
		}
	};

	const rewrite = async (
		clause: Record<string, unknown>,
	): Promise<Record<string, unknown>> => {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(clause)) {
			if (key === "city") {
				const rows = await resolve(value);
				out.city = rows ? { in: rows.map((r) => r.city) } : value;
			} else if (
				(key === "AND" || key === "OR" || key === "NOT") &&
				value !== null &&
				typeof value === "object"
			) {
				out[key] = Array.isArray(value)
					? await Promise.all(
							value.map((v) =>
								v && typeof v === "object"
									? rewrite(v as Record<string, unknown>)
									: v,
							),
						)
					: await rewrite(value as Record<string, unknown>);
			} else {
				out[key] = value;
			}
		}
		return out;
	};

	const keys = Object.keys(whereClause);
	if (keys.length === 1 && keys[0] === "city") {
		const rows = await resolve(whereClause.city);
		return rows
			? {
					whereClause: { city: { in: rows.map((r) => r.city) } },
					cityOnlyRows: rows,
				}
			: { whereClause };
	}
	return {
		whereClause: (await rewrite(
			whereClause as Record<string, unknown>,
		)) as Prisma.PropertyWhereInput,
	};
}

/** The total and answer statistics for a city-only search, from city_stats. */
export function statisticsFromCityRows(rows: CityStatsRow[]): {
	total: number;
	statistics: AnswerStatistics;
} {
	const total = rows.reduce((n, r) => n + r.property_count, 0);
	const totalValue = rows.reduce((n, r) => n + r.total_value, 0);
	const top = rows.reduce((a, b) =>
		b.property_count > a.property_count ? b : a,
	);
	const types = new Map<string, number>();
	for (const row of rows) {
		for (const t of parsePropTypes(row.prop_types)) {
			types.set(t.type, (types.get(t.type) ?? 0) + t.count);
		}
	}
	return {
		total,
		statistics: {
			avgValue: total > 0 ? totalValue / total : undefined,
			totalValue,
			priceRange: {
				min: Math.min(...rows.map((r) => r.min_value)),
				max: Math.max(...rows.map((r) => r.max_value)),
			},
			topCity: { name: top.city, count: top.property_count },
			propertyTypes: [...types]
				.map(([type, count]) => ({ type, count }))
				.sort((a, b) => b.count - a.count)
				.slice(0, 5),
		},
	};
}

function parsePropTypes(json: string): Array<{ type: string; count: number }> {
	try {
		const parsed: unknown = JSON.parse(json);
		return Array.isArray(parsed)
			? parsed.filter(
					(t): t is { type: string; count: number } =>
						typeof t?.type === "string" && typeof t?.count === "number",
				)
			: [];
	} catch {
		return [];
	}
}

/**
 * A city name needs this many properties to count as a real city in
 * `majorCityCount`. TCAD's city field is free text: of 399 distinct values
 * (2026-12-19), 28 had 100+ properties and 349 had fewer than 10, mostly
 * misspellings and stray spaces ("AUSITN", "AUSTIN ", " ").
 */
export const MAJOR_CITY_MIN_PROPERTIES = 100;

export interface CityCounts {
	/** Distinct non-blank cities, with misspellings and variants folded. */
	cityCount: number;
	/** Of those, the names with at least MAJOR_CITY_MIN_PROPERTIES properties. */
	majorCityCount: number;
}

/** Count distinct cities from per-city property counts. */
export function countCities(
	rows: Array<{ city: string | null; count: number }>,
): CityCounts {
	const byName = new Map<string, number>();
	for (const { city, count } of rows) {
		// A combined value counts toward each city it names, not as its own.
		for (const name of citiesOf(city)) {
			byName.set(name, (byName.get(name) ?? 0) + count);
		}
	}
	let majorCityCount = 0;
	for (const n of byName.values()) {
		if (n >= MAJOR_CITY_MIN_PROPERTIES) majorCityCount++;
	}
	return { cityCount: byName.size, majorCityCount };
}
