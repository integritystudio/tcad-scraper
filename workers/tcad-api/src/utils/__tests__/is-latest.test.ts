/**
 * Contract for buildIsLatestStatements (migration 0006): after the scraper
 * writes rows, exactly one row per property — its latest year — has
 * is_latest = 1. Search filters on that flag to show each property once
 * across roll years, so a wrong flag either hides a property or doubles it.
 *
 * The semantic tests run the generated SQL against real SQLite (node:sqlite),
 * the engine D1 is built on, rather than asserting on the SQL text.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { buildIsLatestStatements } from "../upsert-sql";

function database() {
	const db = new DatabaseSync(":memory:");
	db.exec(`CREATE TABLE properties (
		property_id TEXT NOT NULL,
		year INTEGER NOT NULL,
		is_latest INTEGER NOT NULL DEFAULT 1,
		UNIQUE (property_id, year)
	)`);
	return {
		insert(propertyId: string, year: number) {
			db.prepare(
				"INSERT INTO properties (property_id, year) VALUES (?, ?)",
			).run(propertyId, year);
		},
		/** What bulkUpsert does after each chunk's inserts. */
		/** Returns how many rows were written. */
		recompute(...propertyIds: string[]): number {
			let changes = 0;
			for (const { sql, params } of buildIsLatestStatements(propertyIds)) {
				const result = db.prepare(sql).run(...params) as { changes: number };
				changes += Number(result.changes);
			}
			return changes;
		},
		flags(): Record<string, number> {
			const rows = db
				.prepare(
					"SELECT property_id, year, is_latest FROM properties ORDER BY property_id, year",
				)
				.all() as Array<{
				property_id: string;
				year: number;
				is_latest: number;
			}>;
			return Object.fromEntries(
				rows.map((r) => [`${r.property_id}/${r.year}`, r.is_latest]),
			);
		},
	};
}

describe("buildIsLatestStatements", () => {
	it("returns no statements for no ids", () => {
		expect(buildIsLatestStatements([])).toEqual([]);
	});

	it("binds each distinct id once", () => {
		const [stmt] = buildIsLatestStatements(["a", "b", "a"]);
		expect(stmt.params).toEqual(["a", "b"]);
	});

	it("stays under D1's 100-bound-parameter limit", () => {
		const ids = Array.from({ length: 250 }, (_, i) => `p${i}`);
		const statements = buildIsLatestStatements(ids);

		expect(statements).toHaveLength(3);
		for (const stmt of statements) {
			expect(stmt.params.length).toBeLessThan(100);
		}
		expect(statements.flatMap((s) => s.params)).toEqual(ids);
	});
});

describe("is_latest after a scrape (real SQLite)", () => {
	it("moves the flag to a new roll year's row", () => {
		const db = database();
		db.insert("A", 2025);
		db.recompute("A");
		db.insert("A", 2026);
		db.recompute("A");

		expect(db.flags()).toEqual({ "A/2025": 0, "A/2026": 1 });
	});

	it("keeps the flag on a property seen in only one year", () => {
		const db = database();
		db.insert("B", 2025);
		db.recompute("B");

		expect(db.flags()).toEqual({ "B/2025": 1 });
	});

	it("does not make an older year latest when it is scraped after a newer one", () => {
		// e.g. re-running a 2025 backfill after 2026 is complete.
		const db = database();
		db.insert("C", 2026);
		db.recompute("C");
		db.insert("C", 2025);
		db.recompute("C");

		expect(db.flags()).toEqual({ "C/2025": 0, "C/2026": 1 });
	});

	it("writes only rows whose flag changes", () => {
		const db = database();
		db.insert("F", 2025);
		db.insert("F", 2026);
		db.recompute("F"); // clears F/2025: one row changes

		expect(db.recompute("F")).toBe(0); // already correct: nothing written
		db.insert("F", 2027);
		expect(db.recompute("F")).toBe(1); // only F/2026 flips
		expect(db.flags()).toEqual({ "F/2025": 0, "F/2026": 0, "F/2027": 1 });
	});

	it("only touches the properties it is given", () => {
		const db = database();
		db.insert("D", 2025);
		db.insert("D", 2026); // both still flagged 1: never recomputed
		db.insert("E", 2025);
		db.insert("E", 2026);
		db.recompute("E");

		expect(db.flags()).toEqual({
			"D/2025": 1,
			"D/2026": 1,
			"E/2025": 0,
			"E/2026": 1,
		});
	});
});
