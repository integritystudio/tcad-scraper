import { describe, expect, it } from "vitest";
import {
	CITY_MISSPELLINGS,
	COMBINED_CITIES,
	canonicalCity,
	citiesOf,
	normalizeCityKey,
} from "../city-aliases";

describe("canonicalCity", () => {
	it.each([
		["Austin", "AUSTIN"],
		["AUSTIN ", "AUSTIN"],
		[" AUSTIN", "AUSTIN"],
		["`AUSTIN ", "AUSTIN"],
		["AUSITN", "AUSTIN"],
		["BEE  CAVE", "BEE CAVE"],
		["PFLUGERVILLE  ", "PFLUGERVILLE"],
		["PLFUGERVILLE", "PFLUGERVILLE"],
		["DRIPPING SPGS", "DRIPPING SPRINGS"],
		["w lake hills", "WEST LAKE HILLS"],
	])("maps %j to %s", (raw, canonical) => {
		expect(canonicalCity(raw)).toBe(canonical);
	});

	it("leaves ambiguous and non-city values alone", () => {
		expect(canonicalCity("CEDAR")).toBe("CEDAR");
		expect(canonicalCity("LAKEWAY/BEE CAVE")).toBe("LAKEWAY/BEE CAVE");
		expect(canonicalCity("PFLUGERVILLE ISD")).toBe("PFLUGERVILLE ISD");
	});

	it("returns empty for blank values", () => {
		expect(canonicalCity(" ")).toBe("");
		expect(canonicalCity(null)).toBe("");
	});

	it("keys every misspelling in normalized form, never by a canonical name", () => {
		const canonical = new Set(CITY_MISSPELLINGS.values());
		for (const key of CITY_MISSPELLINGS.keys()) {
			expect(normalizeCityKey(key)).toBe(key);
			expect(canonical.has(key)).toBe(false);
		}
	});
});

describe("citiesOf", () => {
	it("lists every city a combined value names", () => {
		expect(citiesOf("LAKEWAY/BEE CAVE")).toEqual(["LAKEWAY", "BEE CAVE"]);
		expect(citiesOf("west lake hills / rollingwood")).toEqual([
			"WEST LAKE HILLS",
			"ROLLINGWOOD",
		]);
		expect(citiesOf("AUSTIN/OAK HILL/MANCHACA")).toEqual([
			"AUSTIN",
			"MANCHACA",
		]);
	});

	it("gives one city for a plain or misspelled value, none for a blank", () => {
		expect(citiesOf("AUSITN")).toEqual(["AUSTIN"]);
		expect(citiesOf("PFLUGERVILLE ISD")).toEqual(["PFLUGERVILLE ISD"]);
		expect(citiesOf(" ")).toEqual([]);
	});

	it("maps combined values only to canonical names, keyed in normalized form", () => {
		const misspelled = new Set(CITY_MISSPELLINGS.keys());
		for (const [key, cities] of COMBINED_CITIES) {
			expect(normalizeCityKey(key)).toBe(key);
			expect(misspelled.has(key)).toBe(false);
			for (const city of cities) {
				expect(canonicalCity(city)).toBe(city);
				expect(COMBINED_CITIES.has(city)).toBe(false);
			}
		}
	});
});
