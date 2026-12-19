-- T19: replace the city-leading indexes with is_latest-leading ones.
--
-- Every query on properties now filters on `year` (list, stats and filter
-- routes) or on `is_latest = 1` (search, city_stats). The four indexes below
-- lead with `city` alone, so they span every roll year, and D1 keeps no
-- sqlite_stat1, so the planner still prefers them whenever they avoid a sort.
-- For the answer statistics' GROUP BY city, prop_type it picked
-- properties_city_prop_type_idx and read 316,156 rows where the is_latest
-- index reads 162,469 (2026-12-19). They also cost a write on every upsert.
DROP INDEX IF EXISTS properties_city_idx;
DROP INDEX IF EXISTS properties_city_prop_type_idx;
DROP INDEX IF EXISTS properties_city_appraised_value_idx;
DROP INDEX IF EXISTS properties_city_prop_type_appraised_value_idx;

-- Answer statistics: GROUP BY city, prop_type over one city's latest rows.
CREATE INDEX IF NOT EXISTS properties_is_latest_city_prop_type_idx
  ON properties (is_latest, city, prop_type);

-- "Most valuable in <city>" (AI orderBy appraisedValue, and the keyword
-- fallback's superlative): walk one city's latest rows in value order and
-- stop at the page, instead of sorting the whole city. Replaces
-- properties_city_appraised_value_idx, which did this across both years.
CREATE INDEX IF NOT EXISTS properties_is_latest_city_appraised_value_idx
  ON properties (is_latest, city, appraised_value);
