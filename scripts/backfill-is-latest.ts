/**
 * Backfill properties.is_latest after migration 0006.
 *
 * The migration adds the column with DEFAULT 1, which is right for every
 * property seen in only one roll year. This clears it on rows that a later
 * year supersedes (~480,000 of the 2025 rows when it was written).
 *
 * D1 caps a query at 30 s and requires large UPDATEs to run in batches, so the
 * table is walked in rowid ranges. Each range is one statement; the EXISTS
 * probe uses the (property_id, year) unique index. Safe to re-run: a range
 * with nothing left to clear updates 0 rows.
 *
 * Every cleared row also fires the FTS AFTER UPDATE trigger (migration 0004),
 * which rewrites the row's search-index entry, so the write cost is several
 * times the row count and the reported "changes" include those writes. Run
 * back to back, 13 ranges in ~10 s tripped "D1 DB is overloaded" (2026-12-18),
 * so ranges are paced and an overloaded range is retried with backoff.
 *
 * Usage:
 *   doppler run -- npx tsx scripts/backfill-is-latest.ts            # dry run: counts only
 *   doppler run -- npx tsx scripts/backfill-is-latest.ts --apply    # write
 *   ... --range 20000                                                # rowids per statement
 *   ... --from 260001                                                # resume at a rowid
 */

import { prisma } from "./lib/d1-prisma";

const APPLY = process.argv.includes("--apply");
const rangeArg = process.argv.indexOf("--range");
const RANGE = rangeArg > 0 ? Number(process.argv[rangeArg + 1]) : 20_000;
const fromArg = process.argv.indexOf("--from");
const FROM = fromArg > 0 ? Number(process.argv[fromArg + 1]) : 1;
const PAUSE_MS = 2_000;
const MAX_ATTEMPTS = 6;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry D1's transient overload error with exponential backoff. */
async function withRetry<T>(run: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await run();
		} catch (err) {
			const overloaded = String(err).includes("overloaded");
			if (!overloaded || attempt >= MAX_ATTEMPTS) throw err;
			const wait = PAUSE_MS * 2 ** attempt;
			console.log(`    D1 overloaded; retrying in ${wait / 1000}s`);
			await sleep(wait);
		}
	}
}

const SUPERSEDED = `is_latest = 1 AND EXISTS (
	SELECT 1 FROM properties newer
	WHERE newer.property_id = properties.property_id AND newer.year > properties.year
)`;

async function main(): Promise<void> {
	if (!Number.isInteger(FROM) || FROM <= 0) {
		throw new Error(`--from must be a positive integer, got ${FROM}`);
	}
	if (!Number.isInteger(RANGE) || RANGE <= 0) {
		throw new Error(`--range must be a positive integer, got ${RANGE}`);
	}
	const [{ max_rowid: maxRowid }] = await prisma.$queryRawUnsafe<
		Array<{ max_rowid: number | null }>
	>("SELECT MAX(rowid) AS max_rowid FROM properties");
	if (!maxRowid) {
		console.log("properties is empty; nothing to do.");
		return;
	}

	console.log(
		`${APPLY ? "Applying" : "Dry run"}: rowids 1..${maxRowid} in ranges of ${RANGE}`,
	);
	let total = 0;
	for (let start = FROM; start <= maxRowid; start += RANGE) {
		const end = Math.min(start + RANGE - 1, maxRowid);
		const t0 = Date.now();
		const changed = await withRetry(async () =>
			APPLY
				? await prisma.$executeRawUnsafe(
						`UPDATE properties SET is_latest = 0 WHERE rowid BETWEEN ? AND ? AND ${SUPERSEDED}`,
						start,
						end,
					)
				: Number(
						(
							await prisma.$queryRawUnsafe<Array<{ n: number }>>(
								`SELECT COUNT(*) AS n FROM properties WHERE rowid BETWEEN ? AND ? AND ${SUPERSEDED}`,
								start,
								end,
							)
						)[0].n,
					),
		);
		total += changed;
		console.log(
			`  rowids ${start}-${end}: ${changed} ${APPLY ? "writes" : "to clear"} (${Date.now() - t0} ms)`,
		);
		await sleep(PAUSE_MS);
	}
	console.log(
		APPLY
			? `Done: ${total} writes (rows cleared plus FTS index writes).`
			: `Would clear ${total} rows.`,
	);

	const summary = await prisma.$queryRawUnsafe<
		Array<{ year: number; total: number; latest: number }>
	>(
		"SELECT year, COUNT(*) AS total, SUM(is_latest) AS latest FROM properties GROUP BY year ORDER BY year",
	);
	console.table(summary);
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
