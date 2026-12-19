/**
 * Claude AI natural language search — Workers-compatible.
 * Ported from server/src/lib/claude.service.ts.
 * Key changes: no module-level Anthropic client, API key passed as argument,
 * uses fetch directly instead of Anthropic SDK (lighter for Workers bundle).
 * Providers are tried in order (Anthropic, then OpenAI, then xAI/Grok); any
 * failure moves on to the next provider that has a key.
 */

import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { getErrorMessage } from "../utils/error-helpers";

// Models send null for an optional field they have nothing to put in:
// grok-4.20 returned "orderBy": null for 2 of 8 test queries (a count and an
// average, which have no natural ordering). .optional() rejected that, so a
// usable filter failed the whole parse and the search fell to keyword
// matching. Accept null and normalize it to undefined, so nothing downstream
// sees a null.
const absentIfNull = <T extends z.ZodTypeAny>(schema: T) =>
	schema.nullish().transform((value) => value ?? undefined);

const searchFiltersSchema = z.object({
	whereClause: z.record(z.any()),
	orderBy: absentIfNull(z.record(z.any())),
	explanation: z.string(),
	answer: absentIfNull(z.string()),
	answerType: absentIfNull(z.enum(["count", "statistical", "descriptive"])),
});

export type SearchFilters = z.infer<typeof searchFiltersSchema> & {
	whereClause: Prisma.PropertyWhereInput;
	orderBy?: Prisma.PropertyOrderByWithRelationInput;
};

// Haiku 5.5 thinks by default and its thinking counts against MAX_TOKENS, so
// the request sets effort "low": this is a short JSON-extraction task, and the
// cap must leave room for the answer. The previous id, claude-3-haiku-20240307,
// was retired; Anthropic answers a retired id with 404 not_found_error.
const CLAUDE_MODEL = "claude-haiku-5-5";
const CLAUDE_EFFORT = "low";
// Pinned to a dated snapshot. Must be a real id
// from GET /v1/models: xAI silently serves a *substitute* for an unknown name
// rather than erroring (a request for the nonexistent "grok-3" came back
// served_as "grok-4.3"), so a typo here degrades quietly instead of failing.
// Non-reasoning is deliberate — reasoning variants spend MAX_TOKENS on
// reasoning_content before emitting the JSON this prompt requires. Measured
// against the real SYSTEM_PROMPT: 1.4s here vs 6.7s for grok-4.3, and
// grok-4.5 returned assessedValue where appraisedValue was asked for.
const GROK_MODEL = "grok-4.20-0309-non-reasoning";
// gpt-6-luna reasons by default and rejects max_tokens (it takes
// max_completion_tokens). At reasoning_effort "low" it answered the real
// SYSTEM_PROMPT in 2.3s with ~112 reasoning tokens, vs 4.3s and ~416 at the
// default. Priced like Haiku 5.5 ($0.10/$0.50 per MTok, models.dev).
const OPENAI_MODEL = "gpt-6-luna";
const OPENAI_REASONING_EFFORT = "low";
const MAX_TOKENS = 1024;
const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
// xAI exposes an OpenAI-compatible chat-completions surface, so the request
// and response shapes below are unchanged from the previous OpenAI fallback.
const XAI_API_URL = "https://api.x.ai/v1/chat/completions";
const OPENAI_API_URL = "https://api.openai.com/v1/chat/completions";
// Total budget for parseNaturalLanguageQuery, shared across every provider
// rather than granted per call: a per-call timeout lets a slow Anthropic spend
// the full budget and *then* hand a slow Grok another one, so the keyword
// fallback would not start until N x this value had elapsed. Sharing one
// signal means an exhausted budget aborts the next fetch immediately, capping
// the whole parse at this value.
// Measured Grok latency: 0.54 s–10.6 s across four calls; one hung past 300 s.
// 20 s clears the observed maximum with margin while bounding the whole parse.
export const AI_PROVIDER_TIMEOUT_MS = 20_000;

const SYSTEM_PROMPT = `You are a database query generator for a property search system. Convert the user's natural language query into Prisma query filters.

Available fields in the properties table:
- propertyId (text): property ID from TCAD
- name (text): owner name
- propType (text): TCAD property type code, exactly one of "R" (real property: land and buildings, both homes and businesses), "P" (business personal property: equipment and inventory), "MH" (mobile home), "MN" (mineral interest). It does NOT say residential, commercial or industrial; never filter propType on those words.
- city (text): city name
- propertyAddress (text): full address, as TCAD writes it: upper case with USPS abbreviations ("1803 FAIR OAKS DR", "301 W 6TH ST"). Write street types and directions abbreviated (ST, AVE, DR, RD, LN, BLVD, CV, CIR, CT, TRL, PKWY; N, S, E, W) and leave out the house number unless the user gave one.
- assessedValue (number): assessed value in dollars
- appraisedValue (number): appraised value in dollars
- geoId (text): geographic ID
- description (text): property description
- dba (text): "doing business as" name; altDba (text): alternate DBA
- ownerName (text): raw owner name; firstName, lastName, spouseFirstName, spouseLastName, nameSecondary (text): owner name parts
- latitude, longitude (number): coordinates
- zip (text): property ZIP code; state (text); country (text)
- fullSitus (text): full address including city/state/zip
- streetNum, streetName, streetPrefix, streetSuffix, streetSecondary (text): address parts
- addrDeliveryLine, addrCity, addrZip, addrState (text): owner mailing address (differs from property address for absentee owners)
- landValue, improvementValue (number): land/building value breakdown in dollars
- legalAcreage, effectiveSizeAcres (number): parcel size in acres
- zoning (text): zoning code (e.g., "CBD"); useCd (text): use code; sicCd (text): SIC industry code; marketArea (text): market area code
- block, lot, tract (text): plat references
- ownerId (number): TCAD owner ID; ownerPct (number): ownership percentage
- active, arbHearing (text): "Yes"/"No" flags (arbHearing = ARB protest)

Fields from dba onward are null for rows not re-scraped since 2026-08-08 — mention this caveat in "explanation" when filtering on them.
name, propType, propertyAddress, propertyId and appraisedValue always have a value: never compare them to null (no {"name": null} or {"name": {"equals": null}}). To find a missing name or address, use {"equals": ""}. Only the nullable fields (everything else) may be compared to null.

Residential, commercial and industrial are not recorded directly. When the query asks for one of them, approximate it with zoning prefixes using "startsWith" inside an "OR":
- residential: "SF", "MF", "R-", "RR", "MH", "I-SF", "I-RR"
- commercial: "CS", "GR", "LR", "LO", "GO", "CBD", "DMU", "CH", "MU-", "C-"
- industrial: "LI", "MI", "IP"
For example, commercial: {"OR": [{"zoning": {"startsWith": "CS"}}, {"zoning": {"startsWith": "GR"}}, ...]}. Combine it with the query's other conditions using "AND".
When you do this, the "explanation" MUST say that the category is approximated from zoning codes, and that only about half of records have zoning, so many matching properties will be missing from the results.

Generate a JSON response with these fields:
1. "whereClause": Prisma where clause as JSON (use "contains" for text searches — do NOT include "mode": "insensitive", use "gte"/"lte" for number ranges)
2. "orderBy": Prisma orderBy clause (optional)
3. "explanation": Brief explanation of what you're searching for
4. "answer": (REQUIRED for quantitative questions) Natural language answer template. Placeholders:
   - {count}: the number of matching PROPERTIES. It never counts anything else.
   - {totalValue}: total appraised value of the matching properties.
   - {cityCount}: distinct city names among the matching properties; {majorCityCount}: those with at least 100 properties. Use these for "how many cities" questions, with a whereClause of {}, and say that the other names are mostly misspellings and variants: "There are {majorCityCount} cities with at least 100 properties; {cityCount} distinct city names appear in the records, most of the rest misspellings and variants."
   No other distinct count (owners, ZIP codes, streets…) is available. For one, do not use {count}; say in "answer" that the count is not available, and search for the matching properties instead.
5. "answerType": One of "count", "statistical", or "descriptive"

Respond with ONLY valid JSON, no markdown fences.`;

/**
 * Remove "mode": "insensitive" from AI-generated where clauses.
 * D1/SQLite doesn't support Prisma's mode: "insensitive" option.
 * SQLite LIKE is case-insensitive for ASCII by default.
 */
export function sanitizeWhereClause(
	clause: Record<string, unknown>,
): Record<string, unknown> {
	const sanitized = { ...clause };
	for (const [key, value] of Object.entries(sanitized)) {
		if (ADDRESS_FIELDS.has(key)) {
			sanitized[key] = normalizeAddressFilter(
				value,
				key === "streetSuffix"
					? abbreviateStreetSuffix
					: abbreviateStreetAddress,
			);
			continue;
		}
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const obj = value as Record<string, unknown>;
			if ("mode" in obj && obj.mode === "insensitive") {
				delete obj.mode;
			}
			sanitized[key] = sanitizeWhereClause(obj);
		}
		if (Array.isArray(value)) {
			sanitized[key] = value.map((item) =>
				typeof item === "object" && item !== null
					? sanitizeWhereClause(item as Record<string, unknown>)
					: item,
			);
		}
	}
	return sanitized;
}

// ── Street-type normalization ────────────────────────────────────────

/**
 * TCAD writes street types as USPS abbreviations: 54,288 addresses end in
 * `ST` against 2 in `STREET`, and 152,465 in `DR` against 141 in `DRIVE`
 * (2026-12-18). A model that copies "Oak Street" into a `contains` filter
 * therefore matched nothing, though 249 properties sit on OAK ST.
 * BEND is left out: TCAD uses both BND (4,917) and BEND (568).
 */
const STREET_TYPE_ABBREVIATIONS: Record<string, string> = {
	STREET: "ST",
	AVENUE: "AVE",
	DRIVE: "DR",
	ROAD: "RD",
	LANE: "LN",
	BOULEVARD: "BLVD",
	TRAIL: "TRL",
	COVE: "CV",
	CIRCLE: "CIR",
	COURT: "CT",
	PLACE: "PL",
	PARKWAY: "PKWY",
	TERRACE: "TER",
	HOLLOW: "HOLW",
	TRACE: "TRCE",
	HIGHWAY: "HWY",
	CROSSING: "XING",
};

const DIRECTION_ABBREVIATIONS: Record<string, string> = {
	NORTH: "N",
	SOUTH: "S",
	EAST: "E",
	WEST: "W",
};

// The lookbehind requires a street name first. A bare "Street" stays as it
// is: as "ST" in a `contains` filter it would match WEST, EAST and FOREST.
const TRAILING_STREET_TYPE = new RegExp(
	`(?<=\\S\\s+)\\b(${Object.keys(STREET_TYPE_ABBREVIATIONS).join("|")})(\\W*)$`,
	"i",
);
const DIRECTION_BEFORE_NUMBER = new RegExp(
	`\\b(${Object.keys(DIRECTION_ABBREVIATIONS).join("|")})(\\s+)(?=\\d)`,
	"gi",
);

/**
 * Address columns whose values follow TCAD's abbreviated form.
 *
 * Known residue, accepted: the rewrite has no word boundary on its output, so
 * `contains: "Cedar ST"` also matches CEDAR STONE. Measured 2026-12-19 against
 * whole-word matches: 0 extra rows for OAK ST, MAIN ST, PARK RD, RIVER RD and
 * CONGRESS AVE; 1 for LAKE DR and HILL DR; 21 of 159 for CEDAR ST. Before the
 * rewrite these filters matched nothing at all.
 */
const ADDRESS_FIELDS = new Set([
	"propertyAddress",
	"fullSitus",
	"streetSuffix",
	"addrDeliveryLine",
]);

/**
 * Rewrite a searched address into TCAD's form: "Oak Street" -> "Oak ST",
 * "West 6th Street" -> "W 6th ST". Only a street type in the *last* position
 * is abbreviated, because that is where a street type sits; the word also
 * appears elsewhere as part of a name — `AVENUE F`, `GRAND AVENUE PKWY` —
 * and rewriting those would break them. A direction is abbreviated only
 * before a number (`W 6TH ST`), where it cannot be part of a name like
 * WEST LAKE. Matching stays case-insensitive: SQLite LIKE ignores ASCII case.
 */
export function abbreviateStreetAddress(value: string): string {
	return value
		.replace(
			TRAILING_STREET_TYPE,
			(_m, word: string, tail: string) =>
				`${STREET_TYPE_ABBREVIATIONS[word.toUpperCase()]}${tail}`,
		)
		.replace(
			DIRECTION_BEFORE_NUMBER,
			(_m, word: string, space: string) =>
				`${DIRECTION_ABBREVIATIONS[word.toUpperCase()]}${space}`,
		);
}

/** Apply abbreviateStreetAddress to an address field's filter, any shape. */
function normalizeAddressFilter(
	value: unknown,
	rewrite: (s: string) => string,
): unknown {
	if (typeof value === "string") return rewrite(value);
	if (Array.isArray(value))
		return value.map((v) => normalizeAddressFilter(v, rewrite));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [op, operand] of Object.entries(value)) {
			if (op === "mode") continue; // see sanitizeWhereClause
			out[op] = normalizeAddressFilter(operand, rewrite);
		}
		return out;
	}
	return value;
}

/** streetSuffix holds only the type, so map the whole value. */
function abbreviateStreetSuffix(value: string): string {
	return STREET_TYPE_ABBREVIATIONS[value.trim().toUpperCase()] ?? value;
}

/** Which upstream actually answered, in fallback order. */
export type AiProvider = "anthropic" | "openai" | "grok";

/** Human-readable provider names, for diagnostics that report the source. */
export const AI_PROVIDER_LABELS: Record<AiProvider, string> = {
	anthropic: "Anthropic (Claude)",
	grok: "xAI (Grok)",
	openai: "OpenAI (GPT)",
};

const PROVIDER_MODELS: Record<AiProvider, string> = {
	anthropic: CLAUDE_MODEL,
	grok: GROK_MODEL,
	openai: OPENAI_MODEL,
};

interface ProviderResult {
	filters: SearchFilters;
	/**
	 * Model the provider reports having served. This can differ from the model
	 * requested: xAI substitutes silently for an unknown name rather than
	 * erroring, so reporting the served value is what makes that visible.
	 */
	model?: string;
}

export interface ParsedQuery extends ProviderResult {
	provider: AiProvider;
}

/** A provider without a key is skipped, so every key is optional. */
export interface ProviderKeys {
	anthropic?: string;
	openai?: string;
	grok?: string;
}

type ProviderCall = (
	query: string,
	apiKey: string,
	signal: AbortSignal,
) => Promise<ProviderResult>;

const PROVIDER_CHAIN: ReadonlyArray<[AiProvider, ProviderCall]> = [
	["anthropic", callAnthropicAPI],
	["openai", callOpenAIAPI],
	["grok", callGrokAPI],
];

export async function parseNaturalLanguageQuery(
	query: string,
	keys: ProviderKeys,
): Promise<ParsedQuery> {
	// One deadline shared by every provider — see AI_PROVIDER_TIMEOUT_MS. A
	// timed-out provider leaves no budget, so each later fetch aborts at once
	// and the caller still reaches the keyword fallback.
	const signal = AbortSignal.timeout(AI_PROVIDER_TIMEOUT_MS);
	const chain = PROVIDER_CHAIN.filter(([provider]) => keys[provider]);
	const failures: ProviderFailure[] = [];
	let lastError: unknown = new Error("No AI provider key is configured");

	// Any failure moves on to the next provider. An allow-list of statuses
	// (401/402/429, 400 credit balance) once gated this, and it sent everything
	// else (a 404 for a retired model, a 5xx, a network error, an unparseable
	// reply) straight to a 503 while a funded fallback key sat unused. Each
	// provider is a separate account, so no failure of one says anything about
	// whether the next can answer.
	for (const [index, [provider, call]] of chain.entries()) {
		try {
			return {
				...(await call(query, keys[provider] as string, signal)),
				provider,
			};
		} catch (err) {
			lastError = err;
			const failure = describeProviderFailure(provider, err);
			failures.push(failure);
			const next = chain[index + 1]?.[0];
			if (next) logFallback(failure, next);
		}
	}

	if (failures.length > 0) {
		// Every provider failed: the caller degrades to keyword search. Log all
		// the causes together, or the 503 has no explanation in the logs.
		console.error({
			event: "ai_provider_fallback_failed",
			message: `All AI providers failed (${failures
				.map((f) => `${f.provider}: ${f.reason}`)
				.join(", ")}); degrading to keyword search`,
			failures,
		});
	}
	throw lastError;
}

/** A 200 whose body the provider call could not turn into SearchFilters. */
class BadResponseError extends Error {
	override name = "BadResponseError";
}

/** An error HTTP status from a provider, with its body for the logs. */
class ProviderHttpError extends Error {
	override name = "ProviderHttpError";
	constructor(
		label: string,
		readonly status: number,
		readonly body: string,
	) {
		super(`${label} API error ${status}: ${body}`);
	}
}

function parseFilters(text: string, label: string): SearchFilters {
	try {
		const validated = searchFiltersSchema.parse(JSON.parse(text));
		return {
			whereClause: validated.whereClause || {},
			orderBy: validated.orderBy,
			explanation: validated.explanation || "Search results",
			answer: validated.answer,
			answerType: validated.answerType,
		} as SearchFilters;
	} catch (err) {
		throw new BadResponseError(
			`Failed to parse ${label} response: ${getErrorMessage(err)}`,
		);
	}
}

async function callAnthropicAPI(
	query: string,
	apiKey: string,
	signal: AbortSignal,
): Promise<ProviderResult> {
	const response = await fetch(ANTHROPIC_API_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-api-key": apiKey,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify({
			model: CLAUDE_MODEL,
			max_tokens: MAX_TOKENS,
			output_config: { effort: CLAUDE_EFFORT },
			messages: [
				{ role: "user", content: `${SYSTEM_PROMPT}\n\nUser query: "${query}"` },
			],
		}),
		signal,
	});

	if (!response.ok) {
		throw new ProviderHttpError(
			"Claude",
			response.status,
			await response.text(),
		);
	}

	const data = (await response.json()) as {
		content: Array<{ type: string; text: string }>;
		model?: string;
	};

	const textBlock = data.content.find((b) => b.type === "text");
	if (!textBlock) {
		throw new BadResponseError("No text response from Claude");
	}
	return { filters: parseFilters(textBlock.text, "Claude"), model: data.model };
}

/**
 * xAI and OpenAI share the chat-completions shape; only the request options
 * differ (gpt-6-luna rejects max_tokens and reasons unless told otherwise).
 */
async function callChatCompletions(
	label: string,
	url: string,
	apiKey: string,
	body: Record<string, unknown>,
	query: string,
	signal: AbortSignal,
): Promise<ProviderResult> {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({
			...body,
			messages: [
				{ role: "system", content: SYSTEM_PROMPT },
				{ role: "user", content: `User query: "${query}"` },
			],
		}),
		signal,
	});

	if (!response.ok) {
		throw new ProviderHttpError(label, response.status, await response.text());
	}

	const data = (await response.json()) as {
		choices: Array<{ message: { content: string | null } }>;
		model?: string;
	};

	const content = data.choices[0]?.message?.content;
	if (!content) {
		throw new BadResponseError(`No text response from ${label}`);
	}
	return { filters: parseFilters(content, label), model: data.model };
}

function callGrokAPI(
	query: string,
	apiKey: string,
	signal: AbortSignal,
): Promise<ProviderResult> {
	return callChatCompletions(
		"xAI",
		XAI_API_URL,
		apiKey,
		{ model: GROK_MODEL, max_tokens: MAX_TOKENS, temperature: 0 },
		query,
		signal,
	);
}

function callOpenAIAPI(
	query: string,
	apiKey: string,
	signal: AbortSignal,
): Promise<ProviderResult> {
	return callChatCompletions(
		"OpenAI",
		OPENAI_API_URL,
		apiKey,
		{
			model: OPENAI_MODEL,
			max_completion_tokens: MAX_TOKENS,
			reasoning_effort: OPENAI_REASONING_EFFORT,
		},
		query,
		signal,
	);
}

/**
 * Why a provider call failed, as a value that log queries can filter on.
 * credit_exhausted is the one that needs a person: it persists until someone
 * adds credits, and the fallback hides it from users while it lasts.
 */
export type ProviderFailureReason =
	| "credit_exhausted"
	| "auth"
	| "rate_limited"
	| "model_not_found"
	| "server_error"
	| "timeout"
	| "network"
	| "bad_response"
	| "unknown";

export interface ProviderFailure {
	provider: AiProvider;
	reason: ProviderFailureReason;
	status?: number;
	model: string;
	detail: string;
}

// Anthropic reports an exhausted credit balance as HTTP 400
// invalid_request_error ("Your credit balance is too low..."), not 402.
const CREDIT_BALANCE_ERROR = /credit balance/i;
// OpenAI reports it as HTTP 429 with code "insufficient_quota", which would
// otherwise read as a transient rate limit.
const INSUFFICIENT_QUOTA_ERROR = /insufficient_quota/;
// Error bodies can carry the whole upstream response; the start holds the
// error type, message and request id, which is what a reader needs.
const MAX_LOGGED_DETAIL = 300;

function truncateDetail(detail: string): string {
	return detail.length > MAX_LOGGED_DETAIL
		? `${detail.slice(0, MAX_LOGGED_DETAIL)}…`
		: detail;
}

function reasonForStatus(status: number, body: string): ProviderFailureReason {
	if (status === 402) return "credit_exhausted";
	if (status === 400 && CREDIT_BALANCE_ERROR.test(body)) {
		return "credit_exhausted";
	}
	if (status === 429 && INSUFFICIENT_QUOTA_ERROR.test(body)) {
		return "credit_exhausted";
	}
	if (status === 401 || status === 403) return "auth";
	if (status === 404) return "model_not_found";
	if (status === 429) return "rate_limited";
	if (status >= 500) return "server_error";
	return "unknown";
}

export function describeProviderFailure(
	provider: AiProvider,
	error: unknown,
): ProviderFailure {
	const base = {
		provider,
		model: PROVIDER_MODELS[provider],
		detail: truncateDetail(getErrorMessage(error)),
	};
	if (error instanceof ProviderHttpError) {
		return {
			...base,
			status: error.status,
			reason: reasonForStatus(error.status, error.body),
		};
	}
	if (error instanceof BadResponseError) {
		return { ...base, reason: "bad_response" };
	}
	// AbortSignal.timeout() rejects with a DOMException named "TimeoutError".
	// Checked structurally: DOMException is not guaranteed to subclass Error in
	// every runtime, and the suite runs under Node while production is workerd.
	const name =
		typeof error === "object" && error !== null
			? (error as { name?: unknown }).name
			: undefined;
	if (name === "TimeoutError") return { ...base, reason: "timeout" };
	// fetch() rejects with a TypeError when the request never got a response.
	if (error instanceof TypeError) return { ...base, reason: "network" };
	return { ...base, reason: "unknown" };
}

function logFallback(failure: ProviderFailure, next: AiProvider): void {
	const from = AI_PROVIDER_LABELS[failure.provider];
	const to = AI_PROVIDER_LABELS[next];
	const fields = {
		event: "ai_provider_fallback",
		from: failure.provider,
		to: next,
		...failure,
	};
	if (failure.reason === "credit_exhausted") {
		// Logged at error level: unlike the other reasons this will not clear on
		// its own, and every natural-language search skips this provider until
		// someone adds credits.
		console.error({
			...fields,
			message: `${from} credit balance exhausted; falling back to ${to} until credits are added`,
		});
		return;
	}
	console.warn({
		...fields,
		message: `${from} failed (${failure.reason}); falling back to ${to}`,
	});
}

// ── Parsed-query cache ───────────────────────────────────────────────

/** How long a parsed query is reused. Long enough to page through results. */
export const PARSE_CACHE_TTL_SECONDS = 3600;

/**
 * KV key for a query's parsed filters. Paging re-requests /search with a new
 * offset, and the models do not write the same filter twice — "unclaimed"
 * produced at least five different where clauses in 25 runs (2026-12-18) — so
 * without a shared parse, page 2 can page through a different result set than
 * page 1. Hashing SYSTEM_PROMPT into the key retires every entry when the
 * prompt changes. SHA-256 also keeps the key under KV's 512-byte limit for a
 * 500-character query.
 */
export async function parseCacheKey(query: string): Promise<string> {
	const bytes = new TextEncoder().encode(`${SYSTEM_PROMPT}\n${query.trim()}`);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	const hex = [...new Uint8Array(digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	return `nlq:${hex}`;
}

/** Parse a cached entry, or null if it is missing or no longer valid. */
export function readCachedFilters(raw: string | null): SearchFilters | null {
	if (raw === null) return null;
	try {
		return parseFilters(raw, "cache");
	} catch {
		return null;
	}
}
