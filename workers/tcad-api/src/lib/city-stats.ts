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
 * Rewrite city filters into indexed `IN` lists. Walks AND/OR/NOT, the only
 * places the search prompt nests conditions. Leaves a filter as written when
 * city_stats is empty or missing, or holds no matching city — the cron may
 * not have run since that city was scraped.
 */
export async function planCityFilter(
	db: D1Database,
	whereClause: Prisma.PropertyWhereInput,
): Promise<CityPlan> {
	let statsAvailable = true;
	const resolve = async (value: unknown): Promise<CityStatsRow[] | null> => {
		const condition = cityCondition(value);
		if (!condition || !statsAvailable) return null;
		try {
			const rows = await matchCities(db, condition);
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
