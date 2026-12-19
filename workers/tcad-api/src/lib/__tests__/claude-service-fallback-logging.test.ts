/**
 * Contract for how a provider fallback (Anthropic → Grok → OpenAI) is logged.
 *
 * The fallback hides provider failures from users, so the logs are the only
 * place they show. An exhausted credit balance in particular persists until
 * someone adds credits, and production once ran entirely on Grok without
 * anyone noticing — so it must be logged at error level and be filterable.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	describeProviderFailure,
	parseNaturalLanguageQuery,
} from "../claude.service";

const FILTERS_JSON = JSON.stringify({
	whereClause: { city: { contains: "Austin" } },
	explanation: "Properties in Austin",
});

const ALL_KEYS = { anthropic: "sk-ant", grok: "xai-key", openai: "sk-oai" };

type FetchStep = () => Promise<Response>;

const status =
	(code: number, body = ""): FetchStep =>
	() =>
		Promise.resolve(new Response(body, { status: code }));

const chatOk: FetchStep = () =>
	Promise.resolve(
		new Response(
			JSON.stringify({
				choices: [{ message: { content: FILTERS_JSON } }],
				model: "served",
			}),
			{ status: 200 },
		),
	);

function stubFetch(...steps: FetchStep[]) {
	const fetchMock = vi.fn();
	for (const step of steps) fetchMock.mockImplementationOnce(step);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function spyConsole() {
	return {
		error: vi.spyOn(console, "error").mockImplementation(() => {}),
		warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
	};
}

/** The fallback entry logged for the first provider, at whichever level. */
async function firstFallback(anthropicFailure: FetchStep) {
	const { error, warn } = spyConsole();
	stubFetch(anthropicFailure, chatOk);
	await parseNaturalLanguageQuery("q", ALL_KEYS);
	const calls = [...error.mock.calls, ...warn.mock.calls].map(
		([entry]) => entry as Record<string, unknown>,
	);
	return calls.find((entry) => entry.event === "ai_provider_fallback");
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("failure classification", () => {
	it.each([
		[
			"credit_exhausted",
			status(400, '{"error":{"message":"Your credit balance is too low"}}'),
		],
		["credit_exhausted", status(402)],
		["auth", status(401)],
		["auth", status(403)],
		["model_not_found", status(404)],
		["rate_limited", status(429, '{"error":{"code":"rate_limit_exceeded"}}')],
		["server_error", status(529)],
		["unknown", status(400, "messages: field required")],
		["network", () => Promise.reject(new TypeError("fetch failed"))],
		["bad_response", status(200, '{"content":[{"type":"text","text":"x"}]}')],
		["bad_response", status(200, '{"content":[]}')],
	])("classifies as %s", async (reason, anthropicFailure) => {
		expect((await firstFallback(anthropicFailure))?.reason).toBe(reason);
	});

	it("classifies an AbortSignal timeout without relying on Error", async () => {
		const signal = AbortSignal.timeout(0);
		await new Promise((resolve) => setTimeout(resolve, 5));

		expect(describeProviderFailure("anthropic", signal.reason).reason).toBe(
			"timeout",
		);
	});

	it("records the provider, status and the model that was asked for", async () => {
		const entry = await firstFallback(status(404));

		expect(entry).toMatchObject({
			provider: "anthropic",
			status: 404,
			model: "claude-haiku-5-5",
		});
	});

	it("truncates a long error body", async () => {
		const entry = await firstFallback(status(500, "x".repeat(5000)));

		expect(String(entry?.detail).length).toBeLessThanOrEqual(301);
	});

	it("labels anything else unknown", () => {
		expect(describeProviderFailure("grok", "not an error").reason).toBe(
			"unknown",
		);
	});
});

describe("fallback logging", () => {
	it("logs an exhausted Anthropic balance at error level", async () => {
		const { error, warn } = spyConsole();
		stubFetch(
			status(400, '{"error":{"message":"Your credit balance is too low"}}'),
			chatOk,
		);

		await parseNaturalLanguageQuery("q", ALL_KEYS);

		expect(warn).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "ai_provider_fallback",
				from: "anthropic",
				to: "openai",
				reason: "credit_exhausted",
				status: 400,
				message: expect.stringMatching(/credit balance exhausted/i),
			}),
		);
	});

	it("logs an exhausted OpenAI quota (a 429) as credit_exhausted", async () => {
		// OpenAI reports an empty balance as 429, so without the body check it
		// would be logged as a transient rate limit and never get attention.
		const { error } = spyConsole();
		stubFetch(
			status(404),
			status(429, '{"error":{"code":"insufficient_quota"}}'),
			chatOk,
		);

		const result = await parseNaturalLanguageQuery("q", ALL_KEYS);

		expect(result.provider).toBe("grok");
		expect(error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "ai_provider_fallback",
				from: "openai",
				to: "grok",
				reason: "credit_exhausted",
				status: 429,
				message: expect.stringMatching(/OpenAI .*credit balance exhausted/i),
			}),
		);
	});

	it("logs other fallbacks at warn level with their reason", async () => {
		const { error, warn } = spyConsole();
		stubFetch(status(429, '{"error":{"type":"rate_limit_error"}}'), chatOk);

		await parseNaturalLanguageQuery("q", ALL_KEYS);

		expect(error).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "ai_provider_fallback",
				from: "anthropic",
				to: "openai",
				reason: "rate_limited",
				status: 429,
			}),
		);
	});

	it("tries Anthropic, then OpenAI, then Grok, logging each hop", async () => {
		const { error, warn } = spyConsole();
		const fetchMock = stubFetch(status(404), status(503), chatOk);

		const result = await parseNaturalLanguageQuery("q", ALL_KEYS);

		expect(result.provider).toBe("grok");
		expect(fetchMock.mock.calls.map(([url]) => new URL(url).host)).toEqual([
			"api.anthropic.com",
			"api.openai.com",
			"api.x.ai",
		]);
		expect(error).not.toHaveBeenCalled();
		expect(warn.mock.calls.map(([entry]) => [entry.from, entry.to])).toEqual([
			["anthropic", "openai"],
			["openai", "grok"],
		]);
	});

	it("logs every cause when all providers fail", async () => {
		const { error } = spyConsole();
		stubFetch(status(404), status(503), status(500));

		await expect(parseNaturalLanguageQuery("q", ALL_KEYS)).rejects.toThrow(
			/xAI API error 500/,
		);

		expect(error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "ai_provider_fallback_failed",
				failures: [
					expect.objectContaining({
						provider: "anthropic",
						reason: "model_not_found",
					}),
					expect.objectContaining({
						provider: "openai",
						reason: "server_error",
					}),
					expect.objectContaining({ provider: "grok", reason: "server_error" }),
				],
			}),
		);
	});

	it("skips providers without a key and logs no hop to them", async () => {
		const { warn } = spyConsole();
		const fetchMock = stubFetch(status(404), chatOk);

		const result = await parseNaturalLanguageQuery("q", {
			anthropic: "sk-ant",
			openai: "sk-oai",
		});

		expect(result.provider).toBe("openai");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({ from: "anthropic", to: "openai" }),
		);
	});

	it("logs nothing when Anthropic answers", async () => {
		const { error, warn } = spyConsole();
		stubFetch(() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						content: [{ type: "text", text: FILTERS_JSON }],
						model: "claude-haiku-5-5",
					}),
					{ status: 200 },
				),
			),
		);

		await parseNaturalLanguageQuery("q", ALL_KEYS);

		expect(error).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
	});
});
