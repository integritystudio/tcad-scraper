/**
 * Claude AI natural language search — Workers-compatible.
 * Ported from server/src/lib/claude.service.ts.
 * Key changes: no module-level Anthropic client, API key passed as argument,
 * uses fetch directly instead of Anthropic SDK (lighter for Workers bundle).
 * Supports fallback to Grok (xAI) when the Anthropic balance is unavailable.
 */

import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { getErrorMessage } from "../utils/error-helpers";

const searchFiltersSchema = z.object({
	whereClause: z.record(z.any()),
	orderBy: z.record(z.any()).optional(),
	explanation: z.string(),
	answer: z.string().optional(),
	answerType: z.enum(["count", "statistical", "descriptive"]).optional(),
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
const MAX_TOKENS = 1024;
const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
// xAI exposes an OpenAI-compatible chat-completions surface, so the request
// and response shapes below are unchanged from the previous OpenAI fallback.
const XAI_API_URL = "https://api.x.ai/v1/chat/completions";
// Total budget for parseNaturalLanguageQuery, shared across both providers
// rather than granted per call: a per-call timeout lets a slow Anthropic spend
// the full budget and *then* hand a slow Grok another one, so the keyword
// fallback would not start until 2x this value had elapsed. Sharing one signal
// means an exhausted budget aborts Grok's fetch immediately, capping the whole
// parse at this value.
// Measured Grok latency: 0.54 s–10.6 s across four calls; one hung past 300 s.
// 20 s clears the observed maximum with margin while bounding the whole parse.
export const AI_PROVIDER_TIMEOUT_MS = 20_000;

const SYSTEM_PROMPT = `You are a database query generator for a property search system. Convert the user's natural language query into Prisma query filters.

Available fields in the properties table:
- propertyId (text): property ID from TCAD
- name (text): owner name
- propType (text): property type (e.g., "Residential", "Commercial", "Industrial")
- city (text): city name
- propertyAddress (text): full address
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

Generate a JSON response with these fields:
1. "whereClause": Prisma where clause as JSON (use "contains" for text searches — do NOT include "mode": "insensitive", use "gte"/"lte" for number ranges)
2. "orderBy": Prisma orderBy clause (optional)
3. "explanation": Brief explanation of what you're searching for
4. "answer": (REQUIRED for quantitative questions) Natural language answer template using {count} and {totalValue} placeholders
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

/** Which upstream actually answered — the primary or the fallback. */
export type AiProvider = "anthropic" | "grok";

/** Human-readable provider names, for diagnostics that report the source. */
export const AI_PROVIDER_LABELS: Record<AiProvider, string> = {
	anthropic: "Anthropic (Claude)",
	grok: "xAI (Grok)",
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

export async function parseNaturalLanguageQuery(
	query: string,
	anthropicKey: string,
	grokKey?: string,
): Promise<ParsedQuery> {
	// One deadline shared by both providers — see AI_PROVIDER_TIMEOUT_MS.
	const signal = AbortSignal.timeout(AI_PROVIDER_TIMEOUT_MS);

	// Try Anthropic first
	try {
		return {
			...(await callAnthropicAPI(query, anthropicKey, signal)),
			provider: "anthropic",
		};
	} catch (err) {
		// Any Anthropic failure falls back to Grok. An allow-list of statuses
		// (401/402/429, 400 credit balance) used to gate this, and it left
		// everything else (a 404 for a retired model, a 5xx, a network error,
		// an unparseable reply) going straight to a 503 while a funded Grok key
		// sat unused. Grok is a separate account, so no Anthropic failure says
		// anything about whether Grok can answer. A timed-out Anthropic leaves
		// no budget on the shared signal, so Grok's fetch aborts at once and
		// the caller still reaches the keyword fallback.
		if (!grokKey) throw err;
		console.warn(
			`Anthropic API failed (${getErrorMessage(err)}), falling back to Grok`,
		);
		return {
			...(await callGrokAPI(query, grokKey, signal)),
			provider: "grok",
		};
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
		const errText = await response.text();
		const error = new Error(`Claude API error ${response.status}: ${errText}`);
		(error as Error & { status?: number }).status = response.status;
		throw error;
	}

	const data = (await response.json()) as {
		content: Array<{ type: string; text: string }>;
		model?: string;
	};

	const textBlock = data.content.find((b) => b.type === "text");
	if (!textBlock) {
		throw new Error("No text response from Claude");
	}

	try {
		const parsed = JSON.parse(textBlock.text);
		const validated = searchFiltersSchema.parse(parsed);
		return {
			filters: {
				whereClause: validated.whereClause || {},
				orderBy: validated.orderBy,
				explanation: validated.explanation || "Search results",
				answer: validated.answer,
				answerType: validated.answerType,
			} as SearchFilters,
			model: data.model,
		};
	} catch (err) {
		throw new Error(`Failed to parse Claude response: ${getErrorMessage(err)}`);
	}
}

async function callGrokAPI(
	query: string,
	apiKey: string,
	signal: AbortSignal,
): Promise<ProviderResult> {
	const response = await fetch(XAI_API_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({
			model: GROK_MODEL,
			max_tokens: MAX_TOKENS,
			messages: [
				{ role: "system", content: SYSTEM_PROMPT },
				{ role: "user", content: `User query: "${query}"` },
			],
			temperature: 0,
		}),
		signal,
	});

	if (!response.ok) {
		const errText = await response.text();
		throw new Error(`xAI API error ${response.status}: ${errText}`);
	}

	const data = (await response.json()) as {
		choices: Array<{ message: { content: string } }>;
		model?: string;
	};

	const textBlock = data.choices[0];
	if (!textBlock) {
		throw new Error("No text response from Grok");
	}

	try {
		const parsed = JSON.parse(textBlock.message.content);
		const validated = searchFiltersSchema.parse(parsed);
		return {
			filters: {
				whereClause: validated.whereClause || {},
				orderBy: validated.orderBy,
				explanation: validated.explanation || "Search results",
				answer: validated.answer,
				answerType: validated.answerType,
			} as SearchFilters,
			model: data.model,
		};
	} catch (err) {
		throw new Error(`Failed to parse Grok response: ${getErrorMessage(err)}`);
	}
}
