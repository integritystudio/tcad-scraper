/**
 * POST /api/properties/search must degrade when no AI provider is reachable
 * (e.g. exhausted credits on both Anthropic and xAI) instead of
 * returning 503: first to FTS5 keyword search, then to plain contains
 * filters if the FTS table is unavailable.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_QUERY_LIMIT } from "../../../../utils/constants";
import { app } from "../index";
import { parseNaturalLanguageQuery } from "../lib/claude.service";
import { FTS_MAX_PAGE_SIZE } from "../utils/constants";

// Captured before any test fakes timers, for settle()'s real-time yields.
const realSetTimeout = globalThis.setTimeout;
const mockFindMany = vi.fn();
const mockGroupBy = vi.fn();
const mockEarlierYears = vi.fn();
const mockCount = vi.fn();
const mockQueryRaw = vi.fn();
let capturedWhere: unknown;

vi.mock("../db", () => ({
	createPrisma: () => ({
		property: {
			findMany: (args: { where: { isLatest?: boolean } }) => {
				// The route makes a second findMany for each result's earlier
				// roll years (isLatest: false); record only the search itself.
				if (args.where.isLatest === false) return mockEarlierYears(args);
				capturedWhere = args.where;
				return mockFindMany(args);
			},
			count: () => mockCount(),
			// The answer path's statistics; values are irrelevant to these tests.
			aggregate: () =>
				Promise.resolve({
					_count: 1,
					_avg: { appraisedValue: null },
					_sum: { appraisedValue: null },
					_min: { appraisedValue: null },
					_max: { appraisedValue: null },
				}),
			// The answer path's single grouped pass (one city, one prop type).
			groupBy: (...args: unknown[]) => mockGroupBy(...args),
		},
		$queryRaw: (...args: unknown[]) => mockQueryRaw(...args),
	}),
}));

vi.mock("../lib/claude.service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/claude.service")>();
	return {
		...actual,
		parseNaturalLanguageQuery: vi
			.fn()
			.mockRejectedValue(
				new Error("Claude API error 400: credit balance is too low"),
			),
	};
});

// D1 binding is consumed only by the mocked createPrisma
const TEST_ENV = { DB: {} };

const searchRequest = () =>
	app.request(
		"/api/properties/search",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ query: "Oak Street" }),
		},
		TEST_ENV,
	);

describe("POST /api/properties/search — keyword fallback", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		capturedWhere = undefined;
		mockFindMany.mockResolvedValue([]);
		mockEarlierYears.mockResolvedValue([]);
		mockCount.mockResolvedValue(0);
		mockGroupBy.mockResolvedValue([
			{
				city: "AUSTIN",
				propType: "R",
				_count: 1,
				_sum: { appraisedValue: 100 },
				_min: { appraisedValue: 100 },
				_max: { appraisedValue: 100 },
			},
		]);
	});

	it("attaches each result's earlier roll years, newest first", async () => {
		mockQueryRaw.mockImplementation((...args: unknown[]) => {
			const sql = Array.from(args[0] as TemplateStringsArray).join("?");
			return Promise.resolve(
				sql.includes("COUNT(*)") ? [{ total: 2 }] : [{ id: "row-a" }],
			);
		});
		mockFindMany.mockResolvedValue([
			{ id: "row-a", propertyId: "A", year: 2026, appraisedValue: 500_000 },
			{ id: "row-b", propertyId: "B", year: 2025, appraisedValue: 300_000 },
		]);
		mockEarlierYears.mockResolvedValue([
			{
				propertyId: "A",
				year: 2025,
				appraisedValue: 450_000,
				assessedValue: 400_000,
			},
		]);

		const res = await searchRequest();

		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			data: Array<{
				property_id: string;
				year: number;
				earlier_years: unknown[];
			}>;
		};
		expect(body.data.map((p) => [p.property_id, p.year])).toEqual([
			["A", 2026],
			["B", 2025],
		]);
		expect(body.data[0].earlier_years).toEqual([
			{ year: 2025, appraised_value: 450_000, assessed_value: 400_000 },
		]);
		// B has no other year on record: an empty list, not a missing field.
		expect(body.data[1].earlier_years).toEqual([]);
		expect(mockEarlierYears).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { propertyId: { in: ["A", "B"] }, isLatest: false },
			}),
		);
	});

	it("serves FTS5 keyword results instead of 503", async () => {
		// T13: FTS now runs two queries per ftsQueryPage call (page + COUNT) so
		// the mock must route by SQL shape rather than returning the same value.
		mockQueryRaw.mockImplementation((...args: unknown[]) => {
			const sql = Array.from(args[0] as TemplateStringsArray).join("?");
			return Promise.resolve(
				sql.includes("COUNT(*)")
					? [{ total: 2 }]
					: [{ id: "prop-1" }, { id: "prop-2" }],
			);
		});

		const res = await searchRequest();

		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			query: { explanation: string; answer?: string };
		};
		expect(body.query.explanation).toContain('Keyword search for "Oak Street"');
		expect(body.query.answer).toBeUndefined();
		// One AND ftsQueryPage call = 2 $queryRaw calls (page + count)
		expect(mockQueryRaw).toHaveBeenCalledTimes(2);
		expect(capturedWhere).toMatchObject({
			isLatest: true,
			id: { in: ["prop-1", "prop-2"] },
		});
	});

	it("serves the GET /search variant with identical fallback semantics", async () => {
		mockQueryRaw.mockImplementation((...args: unknown[]) => {
			const sql = Array.from(args[0] as TemplateStringsArray).join("?");
			return Promise.resolve(
				sql.includes("COUNT(*)") ? [{ total: 1 }] : [{ id: "prop-1" }],
			);
		});

		const res = await app.request(
			"/api/properties/search?query=Oak%20Street",
			{ method: "GET" },
			TEST_ENV,
		);

		expect(res.status).toBe(200);
		const body = (await res.json()) as { query: { explanation: string } };
		expect(body.query.explanation).toContain('Keyword search for "Oak Street"');
		expect(capturedWhere).toMatchObject({
			isLatest: true,
			id: { in: ["prop-1"] },
		});
	});

	// Defect 3: a degraded (keyword-fallback) response must not be cached for
	// the full TTL. hono/cache skips cache.put() when the response carries
	// Cache-Control: no-store, so the next request retries the AI providers
	// rather than serving the stale fallback from the edge.
	it("sets Cache-Control: no-store on GET /search fallback responses", async () => {
		mockQueryRaw.mockImplementation((...args: unknown[]) => {
			const sql = Array.from(args[0] as TemplateStringsArray).join("?");
			return Promise.resolve(
				sql.includes("COUNT(*)") ? [{ total: 1 }] : [{ id: "prop-1" }],
			);
		});

		const res = await app.request(
			"/api/properties/search?query=Oak%20Street",
			{ method: "GET" },
			TEST_ENV,
		);

		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toContain("no-store");
	});

	// The counterpart to the no-store test above, and the reason it is not enough
	// on its own: an unconditional c.header("Cache-Control", "no-store") satisfies
	// that test while silently disabling the response cache for every successful
	// search. Only the degraded path may opt out of caching.
	it("leaves a successful AI response cacheable", async () => {
		vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce({
			filters: {
				whereClause: { city: { contains: "Austin" } },
				explanation: "Properties in Austin",
			},
			provider: "anthropic",
		});

		const res = await app.request(
			"/api/properties/search?query=properties%20in%20Austin",
			{ method: "GET" },
			TEST_ENV,
		);

		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control") ?? "").not.toContain("no-store");
	});

	// T19: D1 rate-limits the whole database ("D1 DB is overloaded. Too many
	// resources consumed within a 10 second window"); 21 of 35 large searches
	// sent back-to-back 503'd on it (2026-12-19).
	describe("when D1 is overloaded", () => {
		const overloaded = () => {
			const err = new Error(
				"D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
			);
			err.name = "PrismaClientUnknownRequestError";
			return err;
		};
		const aiFilter = {
			filters: {
				whereClause: { city: { contains: "Austin" } },
				explanation: "Properties in Austin",
			},
			provider: "anthropic" as const,
		};
		// Advance the fake clock until the request settles. Its retry timer is
		// scheduled only after awaits that take real time (a dynamic import), so
		// a tight loop of fake-clock steps can finish before the timer exists:
		// that timed out on CI (2026-12-19). Yield real time between steps.
		const settle = async (pending: Promise<Response>) => {
			let done = false;
			pending.then(() => {
				done = true;
			});
			for (let i = 0; i < 400 && !done; i++) {
				await vi.advanceTimersByTimeAsync(100);
				await new Promise((r) => realSetTimeout(r, 5));
			}
			return pending;
		};

		it("retries once and answers", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout"] });
			try {
				vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce(aiFilter);
				mockFindMany.mockRejectedValueOnce(overloaded()).mockResolvedValue([]);

				const res = await settle(Promise.resolve(searchRequest()));

				expect(res.status).toBe(200);
				expect(mockFindMany).toHaveBeenCalledTimes(2);
			} finally {
				vi.useRealTimers();
			}
		});

		it("503s with Retry-After when the retry is also overloaded, keeping the cached filter", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout"] });
			try {
				vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce(aiFilter);
				mockFindMany.mockRejectedValue(overloaded());
				const kv = {
					get: vi.fn(async () => null),
					put: vi.fn(async () => undefined),
					delete: vi.fn(async () => undefined),
				};

				const res = await settle(
					Promise.resolve(
						app.request(
							"/api/properties/search?query=Austin",
							{ method: "GET" },
							{ ...TEST_ENV, RESPONSE_CACHE: kv },
						),
					),
				);

				expect(res.status).toBe(503);
				expect(res.headers.get("Retry-After")).toBe("5");
				expect(mockFindMany).toHaveBeenCalledTimes(2);
				// Busy, not wrong: page 2 must still use page 1's filter.
				expect(kv.delete).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("answer statistics", () => {
		const answerFilter = {
			filters: {
				whereClause: { city: { contains: "Austin" } },
				explanation: "Properties in Austin",
				answer: "There are {count} properties",
			},
			provider: "anthropic" as const,
		};
		const at = (offset: number) =>
			app.request(
				`/api/properties/search?query=Austin&offset=${offset}`,
				{ method: "GET" },
				TEST_ENV,
			);

		it("come from one grouped pass on the first page, with no separate count", async () => {
			vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce(answerFilter);

			const body = (await (await at(0)).json()) as {
				pagination: { total: number };
				query: { answer?: string };
			};

			expect(body.query.answer).toBe("There are 1 properties");
			expect(body.pagination.total).toBe(1);
			expect(mockCount).not.toHaveBeenCalled();
			expect(mockGroupBy).toHaveBeenCalledTimes(1);
			expect(mockGroupBy).toHaveBeenCalledWith(
				expect.objectContaining({ by: ["city", "propType"] }),
			);
		});

		it("are skipped on later pages, which only need the rows and a count", async () => {
			vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce(answerFilter);
			mockCount.mockResolvedValue(120);

			const body = (await (await at(50)).json()) as {
				pagination: { total: number };
				query: { answer?: string };
			};

			expect(body.query.answer).toBeUndefined();
			expect(body.pagination.total).toBe(120);
			expect(mockCount).toHaveBeenCalledTimes(1);
		});
	});

	describe("parsed-query cache", () => {
		const fakeKv = () => {
			const store = new Map<string, string>();
			return {
				store,
				get: vi.fn(async (k: string) => store.get(k) ?? null),
				put: vi.fn(async (k: string, v: string) => {
					store.set(k, v);
				}),
				delete: vi.fn(async (k: string) => {
					store.delete(k);
				}),
			};
		};
		const aiFilter = {
			filters: {
				whereClause: { city: { contains: "Austin" } },
				explanation: "Properties in Austin",
			},
			provider: "anthropic" as const,
		};
		const page = (kv: ReturnType<typeof fakeKv>, offset: number) =>
			app.request(
				"/api/properties/search",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						query: "properties in Austin",
						limit: 50,
						offset,
					}),
				},
				{ ...TEST_ENV, RESPONSE_CACHE: kv },
			);

		it("parses a query once and reuses the filter for later pages", async () => {
			// Models vary their filter run to run; page 2 must page through the
			// same result set as page 1.
			vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce(aiFilter);
			const kv = fakeKv();

			expect((await page(kv, 0)).status).toBe(200);
			expect((await page(kv, 50)).status).toBe(200);

			expect(parseNaturalLanguageQuery).toHaveBeenCalledTimes(1);
			expect(kv.put).toHaveBeenCalledTimes(1);
			expect(mockFindMany).toHaveBeenLastCalledWith(
				expect.objectContaining({
					where: { city: { contains: "Austin" }, isLatest: true },
					skip: 50,
				}),
			);
		});

		it("evicts a cached filter that Prisma rejects", async () => {
			vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce(aiFilter);
			mockQueryRaw.mockResolvedValue([{ total: 0 }]);
			const err = new Error("Argument `name` is missing.");
			err.name = "PrismaClientValidationError";
			mockFindMany.mockRejectedValueOnce(err).mockResolvedValue([]);
			const kv = fakeKv();

			expect((await page(kv, 0)).status).toBe(200);

			expect(kv.delete).toHaveBeenCalledTimes(1);
			expect(kv.store.size).toBe(0);
		});

		it("evicts the cached filter when the query fails for any reason", async () => {
			vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce(aiFilter);
			mockFindMany.mockRejectedValueOnce(new Error("D1_ERROR: overloaded"));
			const kv = fakeKv();

			expect((await page(kv, 0)).status).toBe(503);

			expect(kv.delete).toHaveBeenCalledTimes(1);
			expect(kv.store.size).toBe(0);
		});

		it("does not cache a keyword-fallback answer", async () => {
			// parseNaturalLanguageQuery rejects by default in this file.
			mockQueryRaw.mockResolvedValue([{ total: 0 }]);
			const kv = fakeKv();

			expect((await page(kv, 0)).status).toBe(200);

			expect(kv.put).not.toHaveBeenCalled();
		});
	});

	// 2026-12-18: for "unclaimed" the model sometimes wrote { name: null }.
	// `name` is required, so Prisma rejected the query before it reached D1 and
	// the route answered 503 "Database query failed" about 1 request in 7.
	describe("when Prisma rejects the AI's filter", () => {
		const prismaRejects = () => {
			const err = new Error("Argument `name` is missing.");
			err.name = "PrismaClientValidationError";
			return err;
		};

		beforeEach(() => {
			vi.mocked(parseNaturalLanguageQuery).mockResolvedValueOnce({
				filters: {
					whereClause: { name: null } as never,
					explanation: "Properties with no owner name",
					answer: "There are {count} unclaimed properties",
				},
				provider: "anthropic",
			});
			mockQueryRaw.mockImplementation((...args: unknown[]) => {
				const sql = Array.from(args[0] as TemplateStringsArray).join("?");
				return Promise.resolve(
					sql.includes("COUNT(*)") ? [{ total: 1 }] : [{ id: "prop-1" }],
				);
			});
		});

		it("answers with the keyword search instead of a 503", async () => {
			mockFindMany.mockRejectedValueOnce(prismaRejects()).mockResolvedValue([]);

			const res = await app.request(
				"/api/properties/search?query=unclaimed%20properties%20in%20Austin",
				{ method: "GET" },
				TEST_ENV,
			);

			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				query: { explanation: string; answer?: string };
			};
			expect(body.query.explanation).toContain("Keyword search");
			// The AI's answer template described the rejected filter, not these rows.
			expect(body.query.answer).toBeUndefined();
			expect(capturedWhere).toMatchObject({
				isLatest: true,
				id: { in: ["prop-1"] },
			});
			// Degraded, so the edge must not cache it.
			expect(res.headers.get("Cache-Control")).toContain("no-store");
		});

		it("still 503s when the database itself fails", async () => {
			mockFindMany.mockRejectedValue(new Error("D1_ERROR: overloaded"));

			const res = await searchRequest();

			expect(res.status).toBe(503);
		});
	});

	it("degrades to tokenized contains filters when the FTS table is unavailable", async () => {
		mockQueryRaw.mockRejectedValue(new Error("no such table: properties_fts"));

		const res = await searchRequest();

		expect(res.status).toBe(200);
		// Tokens are lowercased signal words, AND'd across all seven text columns.
		const colsFor = (t: string) => ({
			OR: [
				{ name: { contains: t } },
				{ propertyAddress: { contains: t } },
				{ city: { contains: t } },
				{ description: { contains: t } },
				{ ownerName: { contains: t } },
				{ nameSecondary: { contains: t } },
				{ dba: { contains: t } },
			],
		});
		expect(capturedWhere).toMatchObject({
			isLatest: true,
			AND: [colsFor("oak"), colsFor("street")],
		});
	});

	// T15: an explicit limit above one FTS page used to be echoed back verbatim,
	// so a client paging on the reported limit stepped past the rows it never got.
	it("reports the clamped page size when FTS cannot serve the requested limit", async () => {
		mockQueryRaw.mockImplementation((...args: unknown[]) => {
			const sql = Array.from(args[0] as TemplateStringsArray).join("?");
			return Promise.resolve(
				sql.includes("COUNT(*)") ? [{ total: 500 }] : [{ id: "prop-1" }],
			);
		});

		const res = await app.request(
			"/api/properties/search",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ query: "Oak Street", limit: MAX_QUERY_LIMIT }),
			},
			TEST_ENV,
		);

		expect(res.status).toBe(200);
		const body = (await res.json()) as { pagination: { limit: number } };
		expect(body.pagination.limit).toBe(FTS_MAX_PAGE_SIZE);
	});

	// The contains-filter path pages in Prisma, so it can honour the full limit —
	// clamping its reported value would under-report rows that were served.
	it("keeps the requested limit on the contains path, which pages in Prisma", async () => {
		mockQueryRaw.mockRejectedValue(new Error("no such table: properties_fts"));

		const res = await app.request(
			"/api/properties/search",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ query: "Oak Street", limit: MAX_QUERY_LIMIT }),
			},
			TEST_ENV,
		);

		expect(res.status).toBe(200);
		const body = (await res.json()) as { pagination: { limit: number } };
		expect(body.pagination.limit).toBe(MAX_QUERY_LIMIT);
		expect(mockFindMany).toHaveBeenCalledWith(
			expect.objectContaining({ take: MAX_QUERY_LIMIT }),
		);
	});
});
