-- T19: natural-language search hit D1's per-database rate limit ("D1 DB is
-- overloaded. Too many resources consumed within a 10 second window"). Every
-- query of an "in Austin" search read 500,000-660,000 rows, because the planner
-- used properties_is_latest_idx and filtered city row by row; an answer query
-- runs four or five of them.
--
-- 1. An index that serves `is_latest = 1 AND city IN (...)`, ordered by the
--    default sort, so a city search reads only that city's rows.
CREATE INDEX IF NOT EXISTS properties_is_latest_city_scraped_at_idx
  ON properties (is_latest, city, scraped_at);

-- 2. Per-city statistics over each property's latest row, refreshed by the
--    hourly cron (src/lib/city-stats.ts). A search whose only filter is a city
--    reads its total and answer statistics from here instead of scanning, and
--    every search uses the city list to turn `city contains "Austin"` into an
--    indexed `city IN (...)`.
CREATE TABLE IF NOT EXISTS city_stats (
  city           TEXT PRIMARY KEY,
  property_count INTEGER NOT NULL,
  total_value    REAL NOT NULL,
  min_value      REAL NOT NULL,
  max_value      REAL NOT NULL,
  -- JSON array of the five largest prop_type counts: [{"type":"R","count":n}]
  prop_types     TEXT NOT NULL,
  -- epoch-ms string, like every date column in this database
  updated_at     TEXT NOT NULL
);
