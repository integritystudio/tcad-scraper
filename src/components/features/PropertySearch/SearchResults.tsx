import { usePagination } from "../../../hooks";
import type {
	AnswerBoxState,
	AnswerStatistics,
	Property,
} from "../../../types";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { AnswerBox } from "./AnswerBox";
import { PropertyCard } from "./PropertyCard";
import styles from "./SearchResults.module.css";

const RESULTS_PER_PAGE = 12;

interface PaginatedResultsGridProps {
	results: Property[];
	totalResults: number;
	loading?: boolean;
	/** The server holds rows beyond those loaded. */
	hasMore?: boolean;
	loadingMore?: boolean;
	/** Fetch the next batch; resolves true when rows were added. */
	onLoadMore?: () => Promise<boolean>;
}

// Keyed by searchQuery in the parent so a new search remounts this and
// resets pagination to page 1, instead of reaching for an effect.
const PaginatedResultsGrid = ({
	results,
	totalResults,
	loading,
	hasMore = false,
	loadingMore = false,
	onLoadMore,
}: PaginatedResultsGridProps) => {
	// Page over the server's total while more rows can be fetched, so every
	// match is reachable; once all are loaded, over exactly what is held.
	const totalItems =
		hasMore && onLoadMore
			? Math.max(totalResults, results.length)
			: results.length;
	const {
		currentPage,
		totalPages,
		startIndex,
		endIndex,
		canGoNext,
		canGoPrev,
		goToNextPage,
		goToPrevPage,
	} = usePagination({
		totalItems,
		itemsPerPage: RESULTS_PER_PAGE,
	});

	const handleNext = async () => {
		const nextPageEnd = Math.min(endIndex + RESULTS_PER_PAGE, totalItems);
		if (nextPageEnd > results.length && hasMore && onLoadMore) {
			// Don't advance onto a page that failed to load.
			if (!(await onLoadMore())) return;
		}
		goToNextPage();
	};

	return (
		<>
			<div className={styles.resultsGrid}>
				{results.slice(startIndex, endIndex).map((property) => (
					<PropertyCard key={property.id} property={property} />
				))}
			</div>

			{totalPages > 1 && (
				<div className={styles.pagination}>
					<p>
						Showing {startIndex + 1}-{Math.min(endIndex, results.length)} of{" "}
						{hasMore && onLoadMore
							? `${totalResults} results`
							: results.length < totalResults
								? `${results.length} loaded (${totalResults} total)`
								: `${totalResults} results`}
					</p>
					<div className={styles.pageControls}>
						<Button
							onClick={goToPrevPage}
							disabled={!canGoPrev || loading}
							variant="outline"
						>
							Previous
						</Button>
						<span className={styles.pageIndicator}>
							Page {currentPage} of {totalPages}
						</span>
						<Button
							onClick={handleNext}
							disabled={!canGoNext || loading || loadingMore}
							variant="outline"
						>
							{loadingMore ? "Loading…" : "Next"}
						</Button>
					</div>
				</div>
			)}
		</>
	);
};

interface SearchResultsProps {
	results: Property[];
	totalResults: number;
	explanation?: string;
	error?: string;
	loading?: boolean;
	searchQuery?: string;
	answer?: string;
	answerState?: AnswerBoxState;
	statistics?: AnswerStatistics;
	hasMore?: boolean;
	loadingMore?: boolean;
	onLoadMore?: () => Promise<boolean>;
}

export const SearchResults = ({
	results,
	totalResults,
	explanation,
	error,
	loading,
	searchQuery,
	answer,
	answerState = "idle",
	statistics,
	hasMore,
	loadingMore,
	onLoadMore,
}: SearchResultsProps) => {
	if (error) {
		return (
			<div className={styles.errorMessage}>
				<Icon name="alertCircle" />
				<div>
					<strong>Error:</strong> {error}
				</div>
			</div>
		);
	}

	if (!loading && results.length === 0 && searchQuery) {
		return (
			<div className={styles.noResults}>
				<Icon name="search" size={48} />
				<h3>No properties found</h3>
				<p>
					Try adjusting your search query or using one of the examples above
				</p>
			</div>
		);
	}

	if (results.length === 0) {
		return null;
	}

	return (
		<div className={styles.container}>
			{/* Answer Box for quantitative queries */}
			{(answer || answerState === "loading") && (
				<AnswerBox
					answer={answer || ""}
					totalResults={totalResults}
					statistics={statistics}
					searchQuery={searchQuery || ""}
					state={answerState}
					error={error}
				/>
			)}

			{/* Explanation for non-quantitative queries (only show if no answer) */}
			{explanation && !answer && answerState !== "loading" && (
				<div className={styles.explanation}>
					<div className={styles.explanationIcon}>
						<Icon name="chevron-right" size={16} />
					</div>
					<span>{explanation}</span>
					<span className={styles.resultCount}>({totalResults} results)</span>
				</div>
			)}

			<PaginatedResultsGrid
				key={searchQuery}
				results={results}
				totalResults={totalResults}
				loading={loading}
				hasMore={hasMore}
				loadingMore={loadingMore}
				onLoadMore={onLoadMore}
			/>
		</div>
	);
};
