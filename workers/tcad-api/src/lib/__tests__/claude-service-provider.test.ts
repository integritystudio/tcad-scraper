/**
 * Contract for what parseNaturalLanguageQuery reports about its source.
 *
 * /search/test is a diagnostic, so "which provider answered" has to track
 * reality: the endpoint previously claimed "Claude API connection successful"
 * while the Grok fallback was serving every request, which made the one thing
 * it exists to tell you the one thing it got wrong.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { parseNaturalLanguageQuery } from "../claude.service";

const FILTERS_JSON = JSON.stringify({
	whereClause: { city: { contains: "Austin" } },
	explanation: "Properties in Austin",
});

function anthropicOk(model = "claude-haiku-5-5") {
	return new Response(
		JSON.stringify({ content: [{ type: "text", text: FILTERS_JSON }], model }),
		{ status: 200 },
	);
}

/** Anthropic reports an exhausted balance as 400, not 402. */
function anthropicCreditExhausted() {
	return new Response(
		JSON.stringify({
			error: { message: "Your credit balance is too low to access the API" },
		}),
		{ status: 400 },
	);
}

function grokOk(model = "grok-4.20-0309-non-reasoning") {
	return new Response(
		JSON.stringify({
			choices: [{ message: { content: FILTERS_JSON } }],
			model,
		}),
		{ status: 200 },
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("parseNaturalLanguageQuery provider reporting", () => {
	it("reports anthropic when Anthropic answers", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => anthropicOk()),
		);

		const result = await parseNaturalLanguageQuery("q", {
			anthropic: "sk-ant",
			grok: "xai-key",
		});

		expect(result.provider).toBe("anthropic");
		expect(result.model).toBe("claude-haiku-5-5");
		expect(result.filters.whereClause).toEqual({
			city: { contains: "Austin" },
		});
	});

	it("reports grok when the fallback answers", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(anthropicCreditExhausted())
			.mockResolvedValueOnce(grokOk());
		vi.stubGlobal("fetch", fetchMock);

		const result = await parseNaturalLanguageQuery("q", {
			anthropic: "sk-ant",
			grok: "xai-key",
		});

		expect(result.provider).toBe("grok");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.filters.whereClause).toEqual({
			city: { contains: "Austin" },
		});
	});

	it("reports the model the provider served, not the one requested", async () => {
		// xAI substitutes silently for an unknown model name: a request for the
		// nonexistent "grok-3" came back served_as "grok-4.3". Surfacing the
		// served value is what makes that visible instead of silent.
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(anthropicCreditExhausted())
				.mockResolvedValueOnce(grokOk("grok-4.3")),
		);

		const result = await parseNaturalLanguageQuery("q", {
			anthropic: "sk-ant",
			grok: "xai-key",
		});

		expect(result.model).toBe("grok-4.3");
	});

	// Each of these went straight to a 503 under the old status allow-list,
	// with a funded Grok key unused. The 404 is what a retired model id returns.
	it.each([
		[
			"404 for a retired model",
			() =>
				Promise.resolve(
					new Response(
						JSON.stringify({
							error: { type: "not_found_error", message: "model: x" },
						}),
						{ status: 404 },
					),
				),
		],
		[
			"500",
			() => Promise.resolve(new Response("upstream error", { status: 500 })),
		],
		["a network error", () => Promise.reject(new TypeError("fetch failed"))],
		[
			"an unparseable reply",
			() =>
				Promise.resolve(
					new Response(
						JSON.stringify({ content: [{ type: "text", text: "not json" }] }),
						{ status: 200 },
					),
				),
		],
	])("falls back to grok on %s", async (_label, anthropicFailure) => {
		const fetchMock = vi
			.fn()
			.mockImplementationOnce(anthropicFailure)
			.mockResolvedValueOnce(grokOk());
		vi.stubGlobal("fetch", fetchMock);

		const result = await parseNaturalLanguageQuery("q", {
			anthropic: "sk-ant",
			grok: "xai-key",
		});

		expect(result.provider).toBe("grok");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("asks Anthropic for low effort, leaving room under max_tokens", async () => {
		const fetchMock = vi.fn(async () => anthropicOk());
		vi.stubGlobal("fetch", fetchMock);

		await parseNaturalLanguageQuery("q", {
			anthropic: "sk-ant",
			grok: "xai-key",
		});

		const [, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		const body = JSON.parse(init.body as string);
		expect(body.model).toBe("claude-haiku-5-5");
		expect(body.output_config).toEqual({ effort: "low" });
	});

	it("reports openai when it answers after Anthropic fails", async () => {
		// OpenAI is second in the chain, so Grok is never called here.
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(anthropicCreditExhausted())
			.mockResolvedValueOnce(grokOk("gpt-6-luna"));
		vi.stubGlobal("fetch", fetchMock);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});

		const result = await parseNaturalLanguageQuery("q", {
			anthropic: "sk-ant",
			grok: "xai-key",
			openai: "sk-oai",
		});

		expect(result.provider).toBe("openai");
		expect(result.model).toBe("gpt-6-luna");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("sends OpenAI max_completion_tokens and low reasoning effort", async () => {
		// gpt-6-luna rejects max_tokens with a 400 unsupported_parameter.
		const fetchMock = vi.fn(async () => grokOk("gpt-6-luna"));
		vi.stubGlobal("fetch", fetchMock);

		await parseNaturalLanguageQuery("q", { anthropic: "", openai: "sk-oai" });

		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		const body = JSON.parse(init.body as string);
		expect(url).toBe("https://api.openai.com/v1/chat/completions");
		expect(body).toMatchObject({
			model: "gpt-6-luna",
			max_completion_tokens: 1024,
			reasoning_effort: "low",
		});
		expect(body).not.toHaveProperty("max_tokens");
		expect(init.headers).toMatchObject({ Authorization: "Bearer sk-oai" });
	});

	it("treats null optional fields as absent instead of rejecting the reply", async () => {
		// grok-4.20 sends "orderBy": null for counts and averages; that used to
		// fail the parse and push a usable filter into the keyword fallback.
		const reply = JSON.stringify({
			whereClause: { name: { contains: "trust" } },
			orderBy: null,
			explanation: "Trust-owned properties",
			answer: null,
			answerType: null,
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({ content: [{ type: "text", text: reply }] }),
						{ status: 200 },
					),
			),
		);

		const result = await parseNaturalLanguageQuery("q", {
			anthropic: "sk-ant",
		});

		expect(result.provider).toBe("anthropic");
		expect(result.filters.whereClause).toEqual({
			name: { contains: "trust" },
		});
		expect(result.filters.orderBy).toBeUndefined();
		expect(result.filters.answer).toBeUndefined();
		expect(result.filters.answerType).toBeUndefined();
	});

	it("still rejects a null whereClause", async () => {
		const reply = JSON.stringify({ whereClause: null, explanation: "x" });
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({ content: [{ type: "text", text: reply }] }),
						{ status: 200 },
					),
			),
		);

		await expect(
			parseNaturalLanguageQuery("q", { anthropic: "sk-ant" }),
		).rejects.toThrow(/Failed to parse Claude response/);
	});

	it("does not claim a provider when no provider answered", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => anthropicCreditExhausted()),
		);

		// No fallback key, so the Anthropic error propagates rather than
		// resolving to a misleading success.
		await expect(
			parseNaturalLanguageQuery("q", { anthropic: "sk-ant" }),
		).rejects.toThrow(/credit balance/i);
	});
});
