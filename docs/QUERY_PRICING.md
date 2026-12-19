# Natural-Language Query Pricing

**Last Updated:** 2026-12-18
**Covers:** the AI query-parsing step behind `POST /api/properties/search` and `GET /api/properties/search` (`workers/tcad-api/src/lib/claude.service.ts`)
**Price source:** the `model-catalog` package (a dev dependency), which pulls the models.dev catalog. Treat these as list prices; each provider's billing dashboard is authoritative.

---

## What one search costs

Every natural-language search makes **one** model call to turn the query into Prisma filters. Providers are tried in order, and a provider only runs if every provider before it failed:

| Order | Provider  | Model                          | Request options                                          |
| ----- | --------- | ------------------------------ | -------------------------------------------------------- |
| 1     | Anthropic | `claude-haiku-5-5`             | `max_tokens: 1024`, `output_config.effort: "low"`        |
| 2     | OpenAI    | `gpt-6-luna`                   | `max_completion_tokens: 1024`, `reasoning_effort: "low"` |
| 3     | xAI       | `grok-4.20-0309-non-reasoning` | `max_tokens: 1024`, `temperature: 0`                     |

If all three fail, the route answers with an FTS5 keyword search instead (no model cost).

### List prices (USD per million tokens)

| Model                          | Input | Output | Cached input | Long-prompt tier                |
| ------------------------------ | ----- | ------ | ------------ | ------------------------------- |
| `claude-haiku-5-5`             | $0.10 | $0.50  | $0.01        | over 100K tokens: $0.50 / $2.50 |
| `gpt-6-luna`                   | $0.10 | $0.50  | $0.01        | over 272K tokens: $0.20 / $0.75 |
| `grok-4.20-0309-non-reasoning` | $1.25 | $2.50  | $0.20        | over 200K tokens: $2.50 / $5    |

A search prompt is about 900 tokens, so the long-prompt tiers never apply.

### Cost per search

| Provider              | Input tokens       | Output tokens                             | Typical latency | Cost per search             | Per 1,000 searches |
| --------------------- | ------------------ | ----------------------------------------- | --------------- | --------------------------- | ------------------ |
| Anthropic (Haiku 5.5) | 873–896 (measured) | ~100–400, including thinking (estimated)  | ~3.4 s          | **~$0.0003** (max ~$0.0006) | ~$0.30             |
| OpenAI (gpt-6-luna)   | 598 (measured)     | ~230, including ~110 reasoning (measured) | 2.3–3.6 s       | **~$0.0002**                | ~$0.20             |
| xAI (grok-4.20)       | ~767 (measured)    | ~109 (measured)                           | 1.2 s median    | **~$0.0012**                | ~$1.20             |

The 1,024-token output cap bounds the worst case for each provider. On Haiku and gpt-6-luna the cap includes thinking/reasoning tokens.

### Things that make the real cost lower

- **Repeat queries are free.** `GET /search` responses are cached, so a repeated query makes no model call.
- **A provider that is out of funds costs nothing.** Anthropic rejects the call with a 400 and OpenAI with a 429 (`insufficient_quota`) before any tokens are billed, so a fallback search costs only the provider that answered.
- **Prompt caching is not worth setting up.** The ~900-token prompt may be below Haiku's minimum cacheable size; even if it were cached, the saving is under $0.0001 per search.

---

## Models tested and rejected

| Model                             | Result                                                                                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `grok-composer-2.5-fast`          | **Not available on this xAI account.** xAI silently served `grok-4.5`, a reasoning model, in its place: 8/8 valid replies, but ~$0.007 per search (6× the current fallback) and 6.1 s median / 11.4 s max latency. |
| `claude-3-haiku-20240307`         | **Retired.** Anthropic answers 404 `not_found_error`. This was the production model until 2026-12-18, and the cause of natural-language search returning 503.                                                      |
| `gpt-6-luna` with `max_tokens`    | Rejected with 400 `unsupported_parameter`; the model takes `max_completion_tokens` instead.                                                                                                                        |
| `gpt-6-luna` at default reasoning | Works, but 4.3 s and ~416 reasoning tokens vs 2.3 s and ~112 at `reasoning_effort: "low"`.                                                                                                                         |

### xAI substitutes models without an error

A request for a model the xAI account cannot use is answered by a different model, with HTTP 200 and no warning (`grok-3-mini` came back as `grok-4.3`; `grok-composer-2.5-fast` as `grok-4.5`). Check the reply's `model` field, or list the account's models first:

```bash
doppler run -p integrity-studio -c prd -- sh -c \
  'curl -s https://api.x.ai/v1/models -H "Authorization: Bearer $XAI_API_KEY"' | jq -r '.data[].id'
```

---

## Quality notes from the test runs

- **`orderBy: null` (fixed 2026-12-18).** `grok-4.20` returned `"orderBy": null` for 2 of 8 queries (a count and an average). The response schema rejected `null`, so a usable filter fell through to keyword search. The schema now treats `null` as absent for `orderBy`, `answer` and `answerType`.
- **`assessedValue` vs `appraisedValue`.** For "most expensive property in Lakeway", both Haiku 5.5 and gpt-6-luna sorted by `assessedValue`; grok-4.20 sorted by `appraisedValue`. The prompt lists both fields without saying which one "expensive" means.
- **Undefined placeholder.** One Grok answer used `${avgValue}`, but the prompt only defines `{count}` and `{totalValue}`.

---

## Cost of the 2026-12-18 test runs

Every billed model call made while investigating and testing the above. "Measured" figures use the token counts the API returned; "estimated" ones did not capture usage.

| Provider  | Calls                                                           | Tokens                                                                             | Cost       |
| --------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------- |
| Anthropic | 1 key check on `claude-haiku-5-5`                               | 16 in, a few out                                                                   | ~$0.00001  |
| Anthropic | 2 order checks through the new code (1 real key, 1 invalid key) | ~900 in, ~300 out (estimated)                                                      | ~$0.0003   |
| xAI       | 2 one-token key checks                                          | ~200 in each                                                                       | ~$0.0006   |
| xAI       | 8 × `grok-4.20-0309-non-reasoning` comparison                   | avg 767 in / 109 out (measured)                                                    | $0.0099    |
| xAI       | 8 × composer request, served by `grok-4.5`                      | avg 1,841 in / 85 out + 212–773 reasoning (measured; priced at grok-4.5's $2 / $6) | $0.0554    |
| xAI       | 2 × `grok-4.20` re-run after the `orderBy` fix                  | estimated                                                                          | ~$0.0025   |
| OpenAI    | `gpt-6-luna` at default reasoning                               | 598 in / 489 out (measured)                                                        | $0.0003    |
| OpenAI    | `gpt-6-luna` at low reasoning                                   | 598 in / 227 out (measured)                                                        | $0.0002    |
| OpenAI    | 3 queries through the new code                                  | estimated, similar to the line above                                               | ~$0.0005   |
| **Total** |                                                                 |                                                                                    | **~$0.07** |

These calls cost nothing: token counting, model and key listings, requests rejected for a bad key, retired model or unsupported parameter, and every unit test (all use mocked responses).

80% of the total was the composer comparison, because xAI ran a reasoning model in its place.

---

## Re-checking prices

Prices change. To pull current catalog prices for the three models:

```bash
node --input-type=module -e '
import { refreshSnapshot } from "model-catalog";
const { providers } = await refreshSnapshot();
for (const [p, id] of [["anthropic","claude-haiku-5-5"],["openai","gpt-6-luna"],["xai","grok-4.20-0309-non-reasoning"]])
  console.log(id, JSON.stringify(providers[p].models[id]?.cost));'
```

`refreshSnapshot()` downloads `https://models.dev/api.json` and nothing else. To count a request's input tokens for free, use Anthropic's `POST /v1/messages/count_tokens`.
