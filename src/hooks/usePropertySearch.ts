import { useCallback, useEffect, useRef, useState } from "react";
import { getApiBaseUrl } from "../lib/api-config";
import mixpanel from "../lib/mixpanel";
import type {
	AnswerBoxState,
	AnswerStatistics,
	AnswerType,
	Property,
} from "../types";
import { getErrorMessage } from "../utils/error-helpers";

/** Rows fetched per request, for the first page and every loadMore(). */
export const RESULTS_BATCH_SIZE = 50;

/** What the loaded rows came from, so loadMore() can fetch the next batch. */
type PagingSource = { kind: "search"; query: string } | { kind: "list" };

interface SearchResult {
	data: Property[];
	pagination: {
		total: number;
		limit: number;
		offset: number;
		hasMore: boolean;
	};
	query?: {
		original: string;
		explanation: string;
		answer?: string;
		answerType?: AnswerType;
		statistics?: AnswerStatistics;
	};
}

interface UsePropertySearchReturn {
	results: Property[];
	loading: boolean;
	error: string;
	totalResults: number;
	explanation: string;
	answer: string;
	answerType: AnswerType | null;
	answerState: AnswerBoxState;
	statistics: AnswerStatistics | undefined;
	search: (
		query: string,
		limit?: number,
	) => Promise<{ total: number; hasExplanation: boolean } | null>;
	clearResults: () => void;
	initialLoad: boolean;
	/** The server has rows beyond those loaded. */
	hasMore: boolean;
	loadingMore: boolean;
	/** Append the next batch. Resolves true when rows were added. */
	loadMore: () => Promise<boolean>;
}

/**
 * Hook for property search functionality
 * Handles API calls, loading states, and error handling
 */
export const usePropertySearch = (): UsePropertySearchReturn => {
	const [results, setResults] = useState<Property[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [totalResults, setTotalResults] = useState(0);
	const [explanation, setExplanation] = useState("");
	const [initialLoad, setInitialLoad] = useState(true);
	const [answer, setAnswer] = useState("");
	const [answerType, setAnswerType] = useState<AnswerType | null>(null);
	const [answerState, setAnswerState] = useState<AnswerBoxState>("idle");
	const [statistics, setStatistics] = useState<AnswerStatistics | undefined>(
		undefined,
	);
	const [hasMore, setHasMore] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const searchAbortRef = useRef<AbortController | null>(null);
	const initialLoadAbortRef = useRef<AbortController | null>(null);
	const loadMoreAbortRef = useRef<AbortController | null>(null);
	const pagingRef = useRef<PagingSource | null>(null);
	// Mirrors results.length for loadMore's offset without a stale closure.
	const loadedCountRef = useRef(0);

	const search = useCallback(
		async (
			query: string,
			limit = RESULTS_BATCH_SIZE,
		): Promise<{ total: number; hasExplanation: boolean } | null> => {
			if (!query.trim()) return null;

			// Cancel initial load, any in-flight search and any page fetch
			initialLoadAbortRef.current?.abort();
			searchAbortRef.current?.abort();
			loadMoreAbortRef.current?.abort();
			const abortController = new AbortController();
			searchAbortRef.current = abortController;

			setLoading(true);
			setError("");
			setAnswerState("loading");

			try {
				const apiBaseUrl = getApiBaseUrl();
				// GET so repeat queries can be served from the Workers edge cache
				// (hono/cache keys on the full URL) without re-invoking the AI parse.
				const params = new URLSearchParams({
					query,
					limit: String(limit),
				});
				const response = await fetch(
					`${apiBaseUrl}/properties/search?${params}`,
					{ signal: abortController.signal },
				);

				if (!response.ok) {
					let errorMessage = `Search failed (${response.status})`;
					try {
						const errorData = await response.json();
						if (errorData.message) errorMessage = errorData.message;
					} catch {
						// Response body wasn't JSON — use status-based message
					}
					throw new Error(errorMessage);
				}

				const data: SearchResult = await response.json();

				if (!data?.data || !data.pagination) {
					throw new Error("Received invalid data from server");
				}

				// If a newer search started while this response was in flight, discard
				// the results rather than overwriting the newer render.
				if (abortController.signal.aborted) return null;

				setResults(data.data);
				loadedCountRef.current = data.data.length;
				setTotalResults(data.pagination.total);
				setHasMore(data.pagination.hasMore);
				pagingRef.current = { kind: "search", query };
				setExplanation(data.query?.explanation || "");

				// Track search event
				mixpanel.track("Search", {
					search_query: query,
					results_count: data.pagination.total,
				});

				// Set answer-related state
				setAnswer(data.query?.answer || "");
				setAnswerType(data.query?.answerType || null);
				setStatistics(data.query?.statistics);

				// Determine answer state
				if (data.query?.answer) {
					if (data.pagination.total === 0) {
						setAnswerState("no-results");
					} else {
						setAnswerState("success");
					}
				} else {
					setAnswerState("idle");
				}

				return {
					total: data.pagination.total,
					hasExplanation: Boolean(data.query?.explanation),
				};
			} catch (err: unknown) {
				if (err instanceof DOMException && err.name === "AbortError")
					return null;
				setError(getErrorMessage(err, "An error occurred"));
				setResults([]);
				loadedCountRef.current = 0;
				setHasMore(false);
				pagingRef.current = null;
				setAnswerState("error");
				return null;
			} finally {
				// Only clear loading if this call wasn't superseded by a newer one —
				// otherwise a stale, aborted call's finally can clear the flag while
				// the newer call is still genuinely in flight.
				if (searchAbortRef.current === abortController) {
					setLoading(false);
				}
			}
		},
		[],
	);

	const loadMore = useCallback(async (): Promise<boolean> => {
		const source = pagingRef.current;
		if (!source || loadMoreAbortRef.current) return false;

		const abortController = new AbortController();
		loadMoreAbortRef.current = abortController;
		setLoadingMore(true);
		try {
			const params = new URLSearchParams({
				limit: String(RESULTS_BATCH_SIZE),
				offset: String(loadedCountRef.current),
			});
			// The server caches each query's parsed filter, so this page comes
			// from the same filter as the first one.
			if (source.kind === "search") params.set("query", source.query);
			const path =
				source.kind === "search" ? "properties/search" : "properties";
			const response = await fetch(`${getApiBaseUrl()}/${path}?${params}`, {
				signal: abortController.signal,
			});
			if (!response.ok) {
				throw new Error(`Loading more results failed (${response.status})`);
			}
			const data: SearchResult = await response.json();
			if (abortController.signal.aborted || !data?.data || !data.pagination) {
				return false;
			}

			// Advance the offset by what the server returned, not by what was
			// new: a row can repeat across pages if the data shifts mid-browse,
			// and counting only new rows would re-request the same page.
			loadedCountRef.current += data.data.length;
			setResults((prev) => {
				const seen = new Set(prev.map((p) => p.id));
				return [...prev, ...data.data.filter((p) => !seen.has(p.id))];
			});
			setHasMore(data.pagination.hasMore && data.data.length > 0);
			return data.data.length > 0;
		} catch (err: unknown) {
			if (err instanceof DOMException && err.name === "AbortError") {
				return false;
			}
			setError(getErrorMessage(err, "Failed to load more results"));
			return false;
		} finally {
			if (loadMoreAbortRef.current === abortController) {
				loadMoreAbortRef.current = null;
				setLoadingMore(false);
			}
		}
	}, []);

	const clearResults = useCallback(() => {
		loadMoreAbortRef.current?.abort();
		pagingRef.current = null;
		loadedCountRef.current = 0;
		setHasMore(false);
		setResults([]);
		setError("");
		setExplanation("");
		setTotalResults(0);
		setAnswer("");
		setAnswerType(null);
		setAnswerState("idle");
		setStatistics(undefined);
	}, []);

	// Load initial properties on mount
	useEffect(() => {
		const abortController = new AbortController();
		initialLoadAbortRef.current = abortController;

		const loadInitialProperties = async () => {
			setLoading(true);
			try {
				const apiBaseUrl = getApiBaseUrl();
				const response = await fetch(
					`${apiBaseUrl}/properties?limit=${RESULTS_BATCH_SIZE}`,
					{ signal: abortController.signal },
				);

				if (!response.ok) {
					throw new Error("Failed to load properties");
				}

				const data = await response.json();

				if (data?.data && data.pagination) {
					setResults(data.data);
					loadedCountRef.current = data.data.length;
					setTotalResults(data.pagination.total);
					setHasMore(Boolean(data.pagination.hasMore));
					pagingRef.current = { kind: "list" };
					setExplanation("Showing all properties");
				}
			} catch (err: unknown) {
				if (err instanceof DOMException && err.name === "AbortError") {
					// A user search aborted us. Mark initial load complete so the
					// hook doesn't stay in the "initialLoad" state indefinitely.
					setInitialLoad(false);
					return;
				}
				setError(getErrorMessage(err, "Failed to load properties"));
			} finally {
				// Skip state updates when aborted — a concurrent second mount (React
				// StrictMode) would clear loading while the real request is still pending.
				if (!abortController.signal.aborted) {
					setLoading(false);
					setInitialLoad(false);
				}
			}
		};

		loadInitialProperties();

		return () => {
			abortController.abort();
			searchAbortRef.current?.abort();
			loadMoreAbortRef.current?.abort();
		};
	}, []);

	return {
		results,
		loading,
		error,
		totalResults,
		explanation,
		answer,
		answerType,
		answerState,
		statistics,
		search,
		clearResults,
		initialLoad,
		hasMore,
		loadingMore,
		loadMore,
	};
};
