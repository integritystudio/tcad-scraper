import { describe, expect, it } from "vitest";
import { type CityTypeGroup, statisticsFromGroups } from "../answer-statistics";

const group = (
	city: string | null,
	propType: string,
	count: number,
	sum: number,
	min: number,
	max: number,
): CityTypeGroup => ({
	city,
	propType,
	_count: count,
	_sum: { appraisedValue: sum },
	_min: { appraisedValue: min },
	_max: { appraisedValue: max },
});

describe("statisticsFromGroups", () => {
	it("matches what the aggregate and two groupBys returned", () => {
		const { total, statistics } = statisticsFromGroups([
			group("AUSTIN", "R", 3, 600, 100, 300),
			group("AUSTIN", "P", 1, 50, 50, 50),
			group("MANOR", "R", 2, 1000, 400, 600),
			// NULL city: counted in totals and types, never the top city.
			group(null, "MH", 5, 250, 10, 90),
		]);

		expect(total).toBe(11);
		expect(statistics).toEqual({
			avgValue: 1900 / 11,
			totalValue: 1900,
			priceRange: { min: 10, max: 600 },
			topCity: { name: "AUSTIN", count: 4 },
			propertyTypes: [
				{ type: "R", count: 5 },
				{ type: "MH", count: 5 },
				{ type: "P", count: 1 },
			],
		});
	});

	it("keeps the top five prop types", () => {
		const types = ["A", "B", "C", "D", "E", "F"];
		const { statistics } = statisticsFromGroups(
			types.map((t, i) => group("AUSTIN", t, i + 1, 1, 1, 1)),
		);
		expect(statistics.propertyTypes?.map((t) => t.type)).toEqual([
			"F",
			"E",
			"D",
			"C",
			"B",
		]);
	});

	it("reports nothing for no groups", () => {
		expect(statisticsFromGroups([])).toEqual({
			total: 0,
			statistics: {
				avgValue: undefined,
				totalValue: undefined,
				priceRange: undefined,
				topCity: undefined,
				propertyTypes: [],
			},
		});
	});
});
