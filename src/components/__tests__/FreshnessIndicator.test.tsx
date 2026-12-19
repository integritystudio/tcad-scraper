/**
 * FreshnessIndicator: labels how old a record's scrape is. An empty or invalid
 * timestamp (the API's epochToISO returns "" for a zero epoch) must read
 * "Unknown", not "Stale" — CODE_REVIEW.md finding 5.
 */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FreshnessIndicator } from "../features/PropertySearch/PropertyDetails/components/FreshnessIndicator";

const daysAgo = (days: number) =>
	new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

describe("FreshnessIndicator", () => {
	it.each([
		[1, "Fresh"],
		[14, "Aging"],
		[90, "Stale"],
	])("labels a scrape %i days old %s", (days, label) => {
		render(<FreshnessIndicator timestamp={daysAgo(days)} />);
		expect(screen.getByText(label)).toBeInTheDocument();
	});

	it.each(["", "not-a-date"])(
		"labels an invalid timestamp %j Unknown, not Stale",
		(timestamp) => {
			render(<FreshnessIndicator timestamp={timestamp} />);
			expect(screen.getByText("Unknown")).toBeInTheDocument();
			expect(screen.queryByText("Stale")).not.toBeInTheDocument();
		},
	);

	it("gives the dot variant an Unknown label too", () => {
		render(<FreshnessIndicator timestamp="" variant="dot" />);
		expect(
			screen.getByRole("img", { name: "Data freshness: Unknown" }),
		).toBeInTheDocument();
	});
});
