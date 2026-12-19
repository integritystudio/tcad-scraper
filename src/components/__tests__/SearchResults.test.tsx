/**
 * SearchResults Component Tests
 *
 * Regression coverage for M42 / finding 2: the pagination footer must surface
 * the server's true match count (totalResults prop) and make clear that only
 * the first 50 rows were fetched when fewer results are loaded than total.
 */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Property } from "../../types";
import { SearchResults } from "../features/PropertySearch/SearchResults";

const buildProperty = (index: number): Property => ({
	id: `test-id-${index}`,
	property_id: `R${index}`,
	name: `Owner ${index}`,
	prop_type: "RESIDENTIAL",
	city: "Austin",
	property_address: `${index} Oak Street`,
	assessed_value: 100000,
	appraised_value: 100000,
	geo_id: `GEO${index}`,
	description: null,
	search_term: "Smith",
	scraped_at: new Date().toISOString(),
	created_at: new Date().toISOString(),
	updated_at: new Date().toISOString(),
});

describe("SearchResults", () => {
	it("labels the footer 'N loaded (M total)' when fewer results are loaded than the server total", () => {
		const fetchedBatch = Array.from({ length: 50 }, (_, i) => buildProperty(i));

		render(
			<SearchResults
				results={fetchedBatch}
				totalResults={3000}
				searchQuery="Smith"
			/>,
		);

		// Should surface both the fetched count and the server total.
		expect(screen.getByText(/50 loaded \(3000 total\)/)).toBeInTheDocument();
		// Must NOT show a bare "3000 results" or "50 results" that hides the gap.
		expect(screen.queryByText(/of 3000 results/)).not.toBeInTheDocument();
	});

	it("shows exact count when all results are loaded (results.length === totalResults)", () => {
		// 13 results, totalResults also 13 → all loaded, no "first N" label.
		const fullBatch = Array.from({ length: 13 }, (_, i) => buildProperty(i));

		render(
			<SearchResults
				results={fullBatch}
				totalResults={13}
				searchQuery="Smith"
			/>,
		);

		// RESULTS_PER_PAGE is 12, so page 1 shows items 1-12.
		expect(screen.getByText(/Showing 1-12 of 13 results/)).toBeInTheDocument();
	});

	it("still derives the X-Y range from the paginated slice, not totalResults", () => {
		const fetchedBatch = Array.from({ length: 50 }, (_, i) => buildProperty(i));

		render(
			<SearchResults
				results={fetchedBatch}
				totalResults={3000}
				searchQuery="Smith"
			/>,
		);

		// RESULTS_PER_PAGE is 12, so page 1 shows items 1-12.
		expect(
			screen.getByText(/Showing 1-12 of 50 loaded \(3000 total\)/),
		).toBeInTheDocument();
	});
});
