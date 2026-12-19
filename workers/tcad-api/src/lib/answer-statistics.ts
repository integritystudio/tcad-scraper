/**
 * Answer statistics from one grouped pass (T19).
 *
 * The answer path used to run an aggregate (count, sum, avg, min, max) and
 * two groupBys (top city, top prop types) — three passes over every matching
 * row, ~160,000 for a city-plus-zoning search in Austin, enough to trip D1's
 * per-database rate limit. One `groupBy(["city", "propType"])` carrying
 * `_count`, `_sum`, `_min` and `_max` holds everything those three returned:
 * at most a few thousand groups (~400 cities × 4 prop types), reduced here.
 */
import type { AnswerStatistics } from "../types/property.types";

export interface CityTypeGroup {
	city: string | null;
	propType: string;
	_count: number;
	_sum: { appraisedValue: number | null };
	_min: { appraisedValue: number | null };
	_max: { appraisedValue: number | null };
}

/** The total and statistics the three separate queries used to return. */
export function statisticsFromGroups(groups: CityTypeGroup[]): {
	total: number;
	statistics: AnswerStatistics;
} {
	let total = 0;
	let totalValue = 0;
	let min: number | null = null;
	let max: number | null = null;
	const byCity = new Map<string, number>();
	const byType = new Map<string, number>();

	for (const g of groups) {
		total += g._count;
		totalValue += g._sum.appraisedValue ?? 0;
		const lo = g._min.appraisedValue;
		const hi = g._max.appraisedValue;
		if (lo !== null && (min === null || lo < min)) min = lo;
		if (hi !== null && (max === null || hi > max)) max = hi;
		// The old top-city query excluded NULL cities; keep that.
		if (g.city !== null)
			byCity.set(g.city, (byCity.get(g.city) ?? 0) + g._count);
		byType.set(g.propType, (byType.get(g.propType) ?? 0) + g._count);
	}

	let topCity: AnswerStatistics["topCity"];
	for (const [name, count] of byCity) {
		if (!topCity || count > topCity.count) topCity = { name, count };
	}

	return {
		total,
		statistics: {
			avgValue: total > 0 ? totalValue / total : undefined,
			totalValue: total > 0 ? totalValue : undefined,
			priceRange: min !== null && max !== null ? { min, max } : undefined,
			topCity,
			propertyTypes: [...byType]
				.map(([type, count]) => ({ type, count }))
				.sort((a, b) => b.count - a.count)
				.slice(0, 5),
		},
	};
}
