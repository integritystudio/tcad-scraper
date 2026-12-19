import { describe, expect, it } from "vitest";
import {
	abbreviateStreetAddress,
	sanitizeWhereClause,
} from "../claude.service";

// T20: TCAD stores `OAK ST`, never `OAK STREET`, so a filter copied from the
// user's words matched nothing.
describe("abbreviateStreetAddress", () => {
	it.each([
		["Oak Street", "Oak ST"],
		["oak street.", "oak ST."],
		["Ridge Crest Drive", "Ridge Crest DR"],
		["Congress Avenue", "Congress AVE"],
		["Riverside Boulevard", "Riverside BLVD"],
		["West 6th Street", "W 6th ST"],
		["north 1st street", "N 1st ST"],
	])("%s -> %s", (input, expected) => {
		expect(abbreviateStreetAddress(input)).toBe(expected);
	});

	it.each([
		// A street type that is part of the name, not its last word.
		"Avenue F",
		"Grand Avenue Pkwy",
		// A direction that is part of a name, not before a number.
		"West Lake Hills",
		// Whole words only.
		"Streetman",
		// Already abbreviated.
		"123 Main St",
		// No street name before the type: "ST" alone would match WEST, EAST.
		"Street",
		" Drive",
	])("leaves %s alone", (input) => {
		expect(abbreviateStreetAddress(input)).toBe(input);
	});
});

describe("sanitizeWhereClause", () => {
	it("abbreviates address filters at any depth and drops mode", () => {
		expect(
			sanitizeWhereClause({
				AND: [
					{
						propertyAddress: { contains: "Oak Street", mode: "insensitive" },
					},
					{ OR: [{ fullSitus: { endsWith: "Congress Avenue" } }] },
				],
			}),
		).toEqual({
			AND: [
				{ propertyAddress: { contains: "Oak ST" } },
				{ OR: [{ fullSitus: { endsWith: "Congress AVE" } }] },
			],
		});
	});

	it("does not touch non-address fields", () => {
		const clause = { name: { contains: "Street Holdings LLC" } };
		expect(sanitizeWhereClause(clause)).toEqual(clause);
	});

	it("leaves a bare street type in an address filter as written", () => {
		const clause = { propertyAddress: { contains: "Street" } };
		expect(sanitizeWhereClause(clause)).toEqual(clause);
	});

	it("abbreviates a suffix list", () => {
		expect(
			sanitizeWhereClause({ streetSuffix: { in: ["Street", "Avenue"] } }),
		).toEqual({ streetSuffix: { in: ["ST", "AVE"] } });
	});
});
