/**
 * T19: city_stats (migration 0007) and the city-filter rewrite, run against
 * real SQLite (node:sqlite), the engine D1 is built on.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import MIGRATION from "../../../prisma/migrations/0007_city_stats.sql?raw";
import {
	CITY_IN_MAX_VALUES,
	type CityStatsRow,
	countCities,
	expandCityVariants,
	MAJOR_CITY_MIN_PROPERTIES,
	planCityFilter,
	refreshCityStats,
	statisticsFromCityRows,
} from "../city-stats";

/** The slice of D1Database that city-stats uses, over node:sqlite. */
function d1(db: DatabaseSync): D1Database {
	const statement = (sql: string, params: unknown[] = []) => ({
		bind: (...p: unknown[]) => statement(sql, p),
		all: async () => ({
			results: db.prepare(sql).all(...(params as never[])),
		}),
		run: async () => {
			const r = db.prepare(sql).run(...(params as never[])) as {
				changes: number;
			};
			return { meta: { changes: Number(r.changes) } };
		},
	});
	return {
		prepare: (sql: string) => statement(sql),
		batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
			const out = [];
			for (const s of stmts) out.push(await s.run());
			return out;
		},
	} as unknown as D1Database;
}

function database() {
	const db = new DatabaseSync(":memory:");
	db.exec(`CREATE TABLE properties (
		id TEXT PRIMARY KEY,
		city TEXT,
		prop_type TEXT NOT NULL,
		appraised_value REAL NOT NULL,
		is_latest INTEGER NOT NULL DEFAULT 1,
		scraped_at TEXT NOT NULL DEFAULT '0'
	)`);
	db.exec(MIGRATION);
	let n = 0;
	const add = (city: string | null, type: string, value: number, latest = 1) =>
		db
			.prepare(
				"INSERT INTO properties (id, city, prop_type, appraised_value, is_latest) VALUES (?, ?, ?, ?, ?)",
			)
			.run(`p${n++}`, city, type, value, latest);
	return { db, add, d1: d1(db) };
}

describe("refreshCityStats", () => {
	it("summarizes each city's latest rows, skipping blank cities", async () => {
		const { add, d1: db } = database();
		add("AUSTIN", "R", 100);
		add("AUSTIN", "R", 300);
		add("AUSTIN", "P", 200);
		add("AUSTIN", "R", 9_999, 0); // an earlier roll year: not counted
		add("MANOR", "R", 50);
		add(null, "R", 1);
		add("", "R", 1);

		expect(await refreshCityStats(db)).toBe(2);

		const { results } = await db
			.prepare("SELECT * FROM city_stats ORDER BY city")
			.all<Record<string, unknown>>();
		expect(results).toHaveLength(2);
		expect(results[0]).toMatchObject({
			city: "AUSTIN",
			property_count: 3,
			total_value: 600,
			min_value: 100,
			max_value: 300,
		});
		expect(JSON.parse(results[0].prop_types as string)).toEqual([
			{ type: "R", count: 2 },
			{ type: "P", count: 1 },
		]);
	});

	it("replaces the previous contents", async () => {
		const { add, d1: db } = database();
		add("AUSTIN", "R", 100);
		await refreshCityStats(db);
		add("AUSTIN", "R", 100);
		await refreshCityStats(db);

		const { results } = await db
			.prepare("SELECT property_count FROM city_stats")
			.all<{ property_count: number }>();
		expect(results).toEqual([{ property_count: 2 }]);
	});
});

describe("planCityFilter", () => {
	const seeded = async () => {
		const t = database();
		t.add("AUSTIN", "R", 100);
		t.add("WEST AUSTIN", "R", 200);
		t.add("PFLUGERVILLE", "R", 300);
		t.add("CEDAR_PARK", "R", 1);
		await refreshCityStats(t.d1);
		return t;
	};

	it("turns a contains filter into an IN list, case-insensitively", async () => {
		const { d1: db } = await seeded();
		const plan = await planCityFilter(db, { city: { contains: "Austin" } });

		expect(plan.whereClause).toEqual({
			city: { in: expect.arrayContaining(["AUSTIN", "WEST AUSTIN"]) },
		});
		expect(plan.cityOnlyRows?.map((r) => r.city).sort()).toEqual([
			"AUSTIN",
			"WEST AUSTIN",
		]);
	});

	it("matches equals case-sensitively, then adds the city's other spellings", async () => {
		const { d1: db } = await seeded();
		// Prisma's equals is case-sensitive on SQLite, so "austin" matches no
		// row directly; its canonical spelling, AUSTIN, still resolves.
		expect(
			(await planCityFilter(db, { city: { equals: "austin" } })).whereClause,
		).toEqual({ city: { in: ["AUSTIN"] } });
		expect((await planCityFilter(db, { city: "AUSTIN" })).whereClause).toEqual({
			city: { in: ["AUSTIN"] },
		});
		// No row is LAKEWAY or a spelling of it: the filter stays as written.
		expect(
			(await planCityFilter(db, { city: { equals: "Lakeway" } })).whereClause,
		).toEqual({ city: { equals: "Lakeway" } });
	});

	it("adds misspelled and space variants of every matched city", async () => {
		const t = await seeded();
		t.add("PLFUGERVILLE", "R", 10);
		t.add("PFLUGERVILLE ", "R", 20);
		t.add("PFLUGERVILLE ISD", "R", 30); // a district, not a variant
		t.add("AUSITN", "R", 40);
		await refreshCityStats(t.d1);

		const plan = await planCityFilter(t.d1, {
			city: { contains: "Pflugerville" },
		});
		const cities = (plan.whereClause.city as { in: string[] }).in.sort();
		// contains matches the ISD row directly; the expansion adds PLFUGERVILLE.
		expect(cities).toEqual([
			"PFLUGERVILLE",
			"PFLUGERVILLE ",
			"PFLUGERVILLE ISD",
			"PLFUGERVILLE",
		]);
		expect(plan.cityOnlyRows).toHaveLength(4);

		// A misspelled query finds the city and its other spellings.
		const typo = await planCityFilter(t.d1, { city: { equals: "AUSITN" } });
		expect((typo.whereClause.city as { in: string[] }).in.sort()).toEqual([
			"AUSITN",
			"AUSTIN",
		]);
	});

	it("takes % and _ in the operand literally", async () => {
		const { d1: db } = await seeded();
		const plan = await planCityFilter(db, { city: { contains: "R_P" } });
		expect(plan.whereClause).toEqual({ city: { in: ["CEDAR_PARK"] } });
		expect(
			(await planCityFilter(db, { city: { contains: "%" } })).whereClause,
		).toEqual({ city: { contains: "%" } });
	});

	it("rewrites city inside AND/OR but reads stats only for a city-only filter", async () => {
		const { d1: db } = await seeded();
		const plan = await planCityFilter(db, {
			AND: [
				{ city: { startsWith: "Pflug" } },
				{ OR: [{ zoning: { startsWith: "CS" } }] },
			],
		});

		expect(plan.whereClause).toEqual({
			AND: [
				{ city: { in: ["PFLUGERVILLE"] } },
				{ OR: [{ zoning: { startsWith: "CS" } }] },
			],
		});
		expect(plan.cityOnlyRows).toBeUndefined();
	});

	it("leaves a city it does not know as written", async () => {
		// The hourly refresh may not have run since this city was scraped.
		const { d1: db } = await seeded();
		const where = { city: { contains: "Bee Cave" } };
		expect(await planCityFilter(db, where)).toEqual({ whereClause: where });
	});

	it("leaves every filter as written when city_stats is missing", async () => {
		const db = new DatabaseSync(":memory:");
		const where = { city: { contains: "Austin" } };
		expect(await planCityFilter(d1(db), where)).toEqual({ whereClause: where });
	});
});

describe("the IN rewrite uses the new index", () => {
	it("plans is_latest = 1 AND city IN (...) on properties_is_latest_city_scraped_at_idx", () => {
		const { db } = database();
		// Give the planner a reason to prefer the composite over the old index.
		db.exec("CREATE INDEX properties_is_latest_idx ON properties (is_latest)");
		const plan = db
			.prepare(
				"EXPLAIN QUERY PLAN SELECT id FROM properties WHERE is_latest = 1 AND city IN ('AUSTIN', 'WEST AUSTIN') ORDER BY scraped_at DESC LIMIT 50",
			)
			.all() as Array<{ detail: string }>;
		expect(plan.map((p) => p.detail).join(" | ")).toContain(
			"properties_is_latest_city_scraped_at_idx",
		);
	});
});

describe("statisticsFromCityRows", () => {
	it("combines several cities' rows", () => {
		const { total, statistics } = statisticsFromCityRows([
			{
				city: "AUSTIN",
				property_count: 3,
				total_value: 600,
				min_value: 100,
				max_value: 300,
				prop_types: '[{"type":"R","count":2},{"type":"P","count":1}]',
			},
			{
				city: "WEST AUSTIN",
				property_count: 1,
				total_value: 1000,
				min_value: 1000,
				max_value: 1000,
				prop_types: '[{"type":"R","count":1}]',
			},
		]);

		expect(total).toBe(4);
		expect(statistics).toEqual({
			avgValue: 400,
			totalValue: 1600,
			priceRange: { min: 100, max: 1000 },
			topCity: { name: "AUSTIN", count: 3 },
			propertyTypes: [
				{ type: "R", count: 3 },
				{ type: "P", count: 1 },
			],
		});
	});
});

describe("countCities", () => {
	it("folds case, whitespace and misspellings, and drops blanks", () => {
		expect(
			countCities([
				{ city: "AUSTIN", count: 160_750 },
				{ city: "AUSTIN ", count: 247 },
				{ city: "austin", count: 3 },
				{ city: " ", count: 594 },
				{ city: null, count: 10 },
				{ city: "AUSITN", count: 34 },
				{ city: "MANOR", count: 6_174 },
			]),
		).toEqual({ cityCount: 2, majorCityCount: 2 });
	});

	it("counts a combined value toward each city it names", () => {
		expect(
			countCities([
				{ city: "LAKEWAY", count: 99 },
				{ city: "LAKEWAY/BEE CAVE", count: 1 },
			]),
		).toEqual({ cityCount: 2, majorCityCount: 1 });
	});

	it("counts a name as major at exactly the threshold", () => {
		expect(
			countCities([{ city: "X", count: MAJOR_CITY_MIN_PROPERTIES }]),
		).toEqual({ cityCount: 1, majorCityCount: 1 });
	});
});

describe("expandCityVariants", () => {
	const row = (city: string): CityStatsRow => ({
		city,
		property_count: 1,
		total_value: 0,
		min_value: 0,
		max_value: 0,
		prop_types: "[]",
	});

	it("keeps the direct matches when the expansion would not fit in one IN list", () => {
		const matched = [row("AUSTIN")];
		const all = [
			...matched,
			...Array.from({ length: CITY_IN_MAX_VALUES }, (_, i) =>
				row(`AUSTIN${" ".repeat(i + 1)}`),
			),
		];
		expect(expandCityVariants(matched, all, "Austin")).toBe(matched);
	});

	it("returns a combined value under each city it names, without widening to the others", () => {
		const all = [
			row("LAKEWAY"),
			row("BEE CAVE"),
			row("LAKEWAY/BEE CAVE"),
			row("KYLE"),
			row("DEL VALLE/BUDA/CREED/WEBB/KYL"),
		];
		const cities = (matched: CityStatsRow[], text: string) =>
			expandCityVariants(matched, all, text)
				.map((r) => r.city)
				.sort();

		expect(cities([row("BEE CAVE")], "BEE CAVE")).toEqual([
			"BEE CAVE",
			"LAKEWAY/BEE CAVE",
		]);
		// contains "Lakeway" matches the combined row directly; Bee Cave stays out.
		expect(
			cities([row("LAKEWAY"), row("LAKEWAY/BEE CAVE")], "Lakeway"),
		).toEqual(["LAKEWAY", "LAKEWAY/BEE CAVE"]);
		// An abbreviation inside a combined value: KYL is Kyle.
		expect(cities([row("KYLE")], "Kyle")).toEqual([
			"DEL VALLE/BUDA/CREED/WEBB/KYL",
			"KYLE",
		]);
	});

	it("expands only within the budget it is given", () => {
		const matched = [row("AUSTIN")];
		const all = [...matched, row("AUSITN"), row("AUSTN")];
		expect(expandCityVariants(matched, all, "Austin", 3)).toHaveLength(3);
		expect(expandCityVariants(matched, all, "Austin", 2)).toBe(matched);
	});

	it("does not treat blank values as a city", () => {
		const all = [row("AUSTIN"), row(" "), row("")];
		expect(expandCityVariants([], all, " ").map((r) => r.city)).toEqual([]);
	});
});
