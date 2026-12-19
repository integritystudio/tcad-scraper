-- 0006: Mark each property's most recent roll-year record.
--
-- `properties` holds one row per (property_id, year), and TCAD serves 2025 and
-- 2026 side by side. Natural-language search covers both years but must show
-- each property once — its newest record — or every count and total doubles.
-- "Newest record for this property" is a correlated NOT EXISTS that took 9 s
-- over the full table (measured 2026-12-18), too slow per request, so it is
-- stored instead.
--
-- is_latest = 1 when no row for the same property_id has a later year. The
-- scraper's upsert step (bulkUpsert in scraper.workflow.ts) recomputes it for
-- every property_id it writes, in the same db.batch(), so a new roll year
-- clears the flag on the older rows as it is scraped.
--
-- DEFAULT 1 makes this ALTER a metadata-only change in SQLite, and is correct
-- for every property seen in only one year. Rows superseded by a later year
-- are set to 0 by scripts/backfill-is-latest.ts, NOT here: that touches
-- ~480,000 rows, and D1 requires updates of that size to run in batches.

ALTER TABLE properties ADD COLUMN is_latest INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS properties_is_latest_idx ON properties (is_latest);
