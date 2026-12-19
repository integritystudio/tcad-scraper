import { useCallback, useEffect, useState } from "react";
import { BUILD_CONSTANTS } from "../../../constants/build";
import { useAnalytics, usePropertySearch } from "../../../hooks";
import { AttributionCard, HeaderBadge } from "../../layout";
import styles from "./PropertySearchContainer.module.css";
import { SearchBox } from "./SearchBox";
import { SearchResults } from "./SearchResults";

export const PropertySearchContainer = () => {
	const {
		results,
		loading,
		error,
		totalResults,
		explanation,
		answer,
		answerState,
		statistics,
		search,
		hasMore,
		loadingMore,
		loadMore,
	} = usePropertySearch();
	const { logSearch, logSearchResults, logError } = useAnalytics();
	const [searchQuery, setSearchQuery] = useState("");

	const handleSearch = useCallback(
		async (
			query: string,
		): Promise<{ total: number; hasExplanation: boolean } | null> => {
			setSearchQuery(query);

			// Track search initiation
			logSearch(query);

			const outcome = await search(query);

			// Log results using the values returned from the completed fetch, not
			// stale React state — an effect on `results` fires with the new query
			// but the previous render's results (finding 7 from the code review).
			if (outcome !== null) {
				logSearchResults(query, outcome.total, outcome.hasExplanation);
			}

			return outcome;
		},
		[search, logSearch, logSearchResults],
	);

	// Track errors
	useEffect(() => {
		if (error) {
			logError(error, "property_search");
		}
	}, [error, logError]);

	// Use build-time constant for property count (calculated during build)
	const propertyCount = BUILD_CONSTANTS.TOTAL_PROPERTIES;
	const formattedCount = BUILD_CONSTANTS.TOTAL_PROPERTIES_FORMATTED;

	// Show attribution card after user has searched
	const showAttributionCard = results.length > 0 || error;

	return (
		<div className={styles.container}>
			<div className={styles.hero}>
				<div className={styles.headerRow}>
					<HeaderBadge />
				</div>
				<div className={styles.header}>
					<h1>TCAD Property Explorer</h1>
					<p className={styles.subtitle}>
						{propertyCount !== null ? (
							<>
								Search {formattedCount} Travis County properties using natural
								language
							</>
						) : (
							<>Search Travis County properties using natural language</>
						)}
					</p>
				</div>

				<div className={styles.searchContainer}>
					<SearchBox onSearch={handleSearch} loading={loading} />
				</div>
			</div>

			{showAttributionCard && <AttributionCard />}

			<SearchResults
				results={results}
				totalResults={totalResults}
				explanation={explanation}
				error={error}
				loading={loading}
				searchQuery={searchQuery}
				answer={answer}
				answerState={answerState}
				statistics={statistics}
				hasMore={hasMore}
				loadingMore={loadingMore}
				onLoadMore={loadMore}
			/>
		</div>
	);
};
