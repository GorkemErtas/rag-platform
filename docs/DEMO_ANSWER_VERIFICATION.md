# Demo answer verification investigation — 5 December 2026

The confirmed defect is an insufficient combined thinking/output token budget in
demo generation. The deployed Gemini 3.6 Flash request specifies
`maxOutputTokens: 1024` without controlling thinking. For suggested question 1,
thinking consumed 980–984 tokens and Gemini returned incomplete JSON with
`finishReason: MAX_TOKENS`. The strict parser correctly rejected it as
`invalid-json`; this was not a citation-ID or retrieval failure.

The requested branch `fix/demo-answer-verification` was already checked out with
a clean working tree when this investigation began. All changes remain on that
branch. The branch is published separately for review; nothing was merged or
deployed. No Railway service variables,
corpus rows, authentication settings or limits were changed. Controlled provider
calls consumed the existing PostgreSQL usage counters normally.

## Verified production findings

Inspected the Railway production backend through the connected Railway tools and
SSH. The active backend deployment remained
`faf22d67-ad69-4779-a759-94dabcd2de5e`, created at 10:43:33 UTC, throughout the
investigation. There were no staged changes at the final check.

- `DEMO_MODE=true`, `GEMINI_CHAT_MODEL=gemini-3.6-flash`, embedding model
  `gemini-embedding-001`, retrieval mode `hybrid`.
- The existing 40/day and 6/minute provider-call limits were preserved.
- `RAG_DIAGNOSTICS` was false. Historical validation details were therefore
  unavailable; the reported question 5 failure cannot be attributed conclusively.
- All three documents are `INDEXED`, with 768-dimensional embeddings and the
  same indexing fingerprint. Every stored chunk matches the bundled synthetic
  Markdown after the production chunker runs.
- Chunk 1 is `demo/overview.md` (629 characters, 4 paragraphs); chunk 2 is
  `demo/releases.md` (621 characters, 5 paragraphs); chunk 3 is
  `demo/runbook.md` (781 characters, 5 paragraphs). All have chunk index 0.
- Every suggested question retrieved all three chunks: 2,031 content characters
  and 14 passages, below the eight-chunk/12,000-character bounds. No supporting
  chunk was lost through deduplication or the context budget.

Google documents [structured output and thinking support for Gemini 3.6 Flash](https://aistudio.google.com/docs/models/gemini-3.6-flash).
Its [thinking documentation](https://aistudio.google.com/docs/thinking#thinking-levels)
describes supported levels, dynamic thinking and output-budget exhaustion.
The production requests and candidate requests also verified SDK/schema
compatibility directly. A model replacement or SDK upgrade is not required.

## Suggested questions and retrieval comparison

The questions are in `apps/web/app/chat/page.tsx`, in the `NEXT_PUBLIC_DEMO_MODE`
suggestion list (original lines 262–266). The regression suite checks the exact
UI list against its fixtures so all suggested questions stay covered.

| # | Exact question | Retrieved chunk order | Cosine scores in that order |
| --- | --- | --- | --- |
| 1 | Which languages does Aurora Garden version 1.1 support? | 2, 1, 3 | 0.700807, 0.669078, 0.643726 |
| 2 | What caused the missing moonflower icons? | 3, 1, 2 | 0.692978, 0.584070, 0.580517 |
| 3 | What must the fictional release checklist include? | 3, 2, 1 | 0.707385, 0.697547, 0.636452 |
| 4 | When will the color-blind palette ship? | 2, 3, 1 | 0.584740, 0.542627, 0.531455 |
| 5 | How much revenue does Aurora Garden earn? | 1, 2, 3 | 0.669542, 0.641448, 0.605084 |

For hybrid retrieval, `relevance` equals the original cosine score; order comes
from balancing the dense and lexical rankings, not a confidence threshold.
For question 5 the lexical order was 2, 1, 3 while dense order was 1, 2, 3;
the balanced result still included the explicit absence of revenue data.

Source IDs are `chunk-<database chunk ID>`. Passage IDs append the one-based
paragraph number, e.g. `chunk-2:p4`. They are issued by the server after splitting
the actual retrieved chunk, not read from possibly stale corpus metadata.
Question 1's supporting release paragraphs are `chunk-2:p3` and `chunk-2:p4`;
question 2 uses runbook incident paragraph `chunk-3:p4`; question 3 uses
`chunk-3:p5`; the undecided palette date and absent revenue figures are both in
`chunk-2:p5`. No source or paragraph renumbering fix was needed.

## Deployed behavior reproduction

Executed the deployed retrieval and generation functions in a separate SSH
process, without altering service files or configuration. A fetch observer
recorded only lengths, counts, finish reasons and JSON validity. It did not print
prompts, output text, document content, API keys or JWTs. Calls were sequentially
paced outside the SDK's 15-second deadline; all used the existing quota guard.

| Question / attempt | Finish | Thinking tokens | Visible output tokens | JSON | Validation/result |
| --- | --- | --- | --- | --- | --- |
| 1 / 1 | MAX_TOKENS | 980 | 27 | Invalid, 79 characters | invalid-json / error |
| 1 / 2 | MAX_TOKENS | 984 | 26 | Invalid, 116 characters | invalid-json / error |
| 2 / 1 | STOP | 443 | 50 | Valid | valid / answered |
| 3 / 1 | STOP | 303 | 52 | Valid | valid / answered |
| 4 / 1 | STOP | 303 | 41 | Valid | valid / answered |
| 5 / 1 | STOP | 620 | 24 | Valid | insufficient-evidence / unanswered |
| 5 / 2 | STOP | 851 | 28 | Valid | insufficient-evidence / unanswered |

Question 1 failed consistently in these two attempts. This small sample does not
prove model output is deterministic, even with temperature 0. The server's
rejection of a given malformed payload is deterministic. Question 5's reported
failure was **not reproduced**: both attempts correctly abstained.

**Hypothesis:** dynamic thinking can also exhaust the 1,024-token budget on
question 5. Its variable thinking usage supports that possibility, but there is
no captured failing question 5 response to establish the cause. The new automatic
failure diagnostics distinguish truncation from citation/shape failures if it
recurs. No claim is made that question 5 previously failed because of a citation
or model compatibility problem.

## Complete pipeline and exact error conditions

1. `/api/chat` validates an expiring JWT and consumes the existing HTTP/IP rate
   limit before running the handler. Demo sessions remain USER-only. The handler
   accepts trimmed questions of 1–2,000 characters.
2. `createQuestionAnswerer` reads the published index revision and constructs a
   cache namespace containing corpus, embedding/model, retrieval, context and
   generation settings. Valid cached answers and abstentions can avoid provider
   calls; error and unavailable-index responses are not cached.
3. `searchDocuments` obtains one cached or quota-controlled query embedding,
   normalizes it, and filters for INDEXED documents with the configured model,
   dimensions and an actual embedding. Demo queries additionally require the
   three approved paths. Dense pgvector and lexical PostgreSQL candidates are
   balanced into the final retrieval order.
4. `buildEvidenceContext` removes blank/duplicate content, keeps whole chunks
   within context bounds, and issues source/paragraph IDs. Empty retrieval gives
   `index-not-ready`; unusable context gives `context-unavailable`. These are
   separate from `invalid-generation`.
5. `answerUsingEvidence` reserves a Gemini call and sends the untrusted question
   and passages under the grounding system instructions, with temperature 0,
   `application/json`, and a JSON schema whose citation enum contains only the
   supplied paragraph IDs. Demo requests retain disabled retries and a 15-second
   deadline.
6. The new completion guard requires `STOP`. `MAX_TOKENS` becomes
   `generation-token-limit`, prompt/content blocks become `generation-blocked`,
   other/missing finish reasons become `generation-incomplete`, and an empty
   completed response becomes `empty-response`. Every such failure returns the
   existing generic `invalid-generation` response, with no sources. No incomplete
   response is accepted merely because its text happens to parse as JSON.
7. `parseGroundedAnswer` then checks the following conditions. These existing
   provenance requirements remain enforced; it now also reports failing indexes.

| Diagnostic reason | Rejected condition |
| --- | --- |
| invalid-json | JSON.parse fails; includes incomplete JSON and surrounding Markdown fences |
| invalid-response-shape | Not an object with boolean answered, array claims and string missingInformation; answered response has zero or more than 30 claims, or missingInformation exceeds 2,000 characters |
| inconsistent-answer | answered=false with nonempty claims |
| invalid-claim | Claim is not an object with nonblank string text, text exceeds 4,000 characters, or text embeds a `[Source` marker |
| missing-citations | No nonempty citationIds array and no valid legacy citations array |
| invalid-citation | Non-string paragraph ID, mixed citation protocols, or malformed legacy citation object |
| unknown-passage | ID is not an exact member of the supplied paragraph map, including source IDs incorrectly used as paragraph IDs |
| unknown-source | Legacy source ID or resolved source is not in the supplied source map |
| quote-not-found | Legacy quote is empty or is not an exact substring after NFC/whitespace normalization |
| citation-in-missing-information | Missing-information prose embeds a `[Source` marker |

8. For accepted paragraph IDs, the server resolves quotations from the original
   evidence, maps them to document/chunk metadata, deduplicates quotes and emits
   source markers. Only cited sources are returned. `answered=false` plus no
   claims remains a normal `insufficient-evidence` abstention. Missing details
   in otherwise supported answers remain explicit partial answers.
9. The chat route returns the typed response. The frontend displays “Answer
   could not be verified” for error status, with the quoted message specifically
   coming from `invalid-generation`. Provider exceptions, authentication failures
   and exhausted quotas take separate HTTP error paths.

The validator proves citation provenance and structural consistency. As its
existing code comment states, selecting an existing passage is not by itself a
semantic entailment proof. This change preserves that boundary and the grounding
instructions; it does not claim to add a semantic verifier or hardcode facts.

## Fix and candidate verification

- Add a bounded demo combined budget, default 2,048 tokens, configurable through
  `GEMINI_MAX_OUTPUT_TOKENS` (integer 1024–8192).
- Set LOW thinking on Gemini 3 demo requests. Older model families do not receive
  an unsupported thinking-level field. Non-demo generation retains its prior
  provider settings.
- Keep claims concise and align schema maxima with the existing parser limits.
  Citation enums, strict parsing, abstention and exact legacy quote checks remain.
- Reject incomplete/blocked generation before parsing, including parseable JSON
  carrying MAX_TOKENS. There is no repair, fallback answer or automatic paid retry.
- Add single-line sanitized failure logs even when `RAG_DIAGNOSTICS=false`.
  Success logs remain opt-in. Logs contain request UUID, known model/finish name,
  token counts including thinking, output length, precise failure code and
  claim/citation indexes, chunk/source/paragraph IDs and numeric ranking data.
  Raw queries, output, document text, titles, paths, credentials and provider
  exception messages are excluded.
- Include generation settings in cache invalidation. Existing bounded caches,
  demand-only DB pooling, service sleep behavior and quota reservations remain.
- Add a guarded synthetic-only operator diagnostic and package it in the API
  image. It compares stored chunks with the bundled corpus before optional calls.

Loaded the compiled candidate generation module and its generation-settings
helper **only in memory** in a separate SSH process. Used the deployed retrieval,
quota service and strict provenance parser against the same live synthetic index.
The candidate parser's diagnostic-index additions were separately tested locally;
the live comparison used the deployed parser with identical acceptance rules.

| Question / attempt | Finish | Visible output tokens | Validation/result |
| --- | --- | --- | --- |
| 1 / 1 | STOP | 103 | valid / answered |
| 1 / 2 | STOP | 103 | valid / answered |
| 5 / 1 | STOP | 30 | insufficient-evidence / unanswered |
| 5 / 2 | STOP | 42 | insufficient-evidence / unanswered |

The candidate responses did not report a thinking-token count; this is recorded
as null, not assumed to be zero. They used less total generation usage than the
original attempts despite the higher ceiling. The fix does not guarantee that
every arbitrary question fits a finite budget: future truncations still fail
closed and now identify their cause. Questions 2–4 were verified live on the
deployed code and through the candidate's offline mocked SDK tests, not through
additional paid candidate calls.

## Changed files

| File | Change |
| --- | --- |
| `.env.example` | Document the combined generation budget |
| `apps/api/src/config/env.ts` | Validate the bounded token setting |
| `apps/api/src/services/generation-config.ts` | Shared model-compatible demo generation settings |
| `apps/api/src/services/rag-service.ts` | Apply limits, guard completion, align schema bounds and emit sanitized diagnostics |
| `apps/api/src/services/grounding-service.ts` | Failure codes and claim/citation positions; preserve citation acceptance rules |
| `apps/api/src/services/query-cache.ts` | Include generation profile/settings in cache identity |
| `apps/api/src/tests/demo-generation.test.ts` | All UI suggestions using actual synthetic chunks, real SDK/mocked fetch, observed rankings, strict citation/abstention, truncation, redaction and quotas |
| `apps/api/src/tests/grounding.test.ts` | Exact structural/provenance rejection reasons |
| `apps/api/src/tests/query-cache.test.ts` | Budget changes invalidate demo answers |
| `scripts/diagnose-demo.mjs` | Synthetic-only metadata and optional paced generation diagnostics |
| `railway/api.Dockerfile` | Include the operator diagnostic script |
| `docs/RAILWAY_DEPLOYMENT.md` | Update environment/budget guidance |
| `docs/DEMO_ANSWER_VERIFICATION.md` | This evidence and release report |

The frontend and synthetic corpus are unchanged. The tests derive the UI
suggestion list and use fixtures only in test code. No production question router
or answer-specific exception was added.

## Validation and remaining limits

| Check | Result |
| --- | --- |
| `pnpm test` | 62 passed, 0 failed, 2 skipped; 64 total |
| `pnpm lint` | API and web passed |
| `pnpm build` | Shared, API, MCP and Next.js production/standalone builds passed |
| `pnpm build:api` after final API edits | Passed |
| `pnpm test:smoke:api` | Passed: compiled health/readiness, safe startup failure and disabled production seeding |
| `pnpm test:smoke:web` | Passed: standalone health/demo/assets/security headers and client secret-marker checks |
| `node --check scripts/diagnose-demo.mjs` | Passed |
| `git diff --check` | Passed |

The two existing PostgreSQL integration tests require an isolated
`TEST_DATABASE_URL`; none is configured. They were not pointed at production.
Docker Desktop's engine is unavailable, so Linux image builds were not run.
Live corpus metadata and retrieval were verified directly through Railway SSH.
Initial sandbox-only test/build attempts hit child-process EPERM; approved local
execution succeeded without code workarounds.

## Railway settings and operator follow-up

No mandatory variable change is required after deploying this branch: the new
default is 2,048. For an explicit production configuration, set backend
`GEMINI_MAX_OUTPUT_TOKENS=2048` at the reviewed release. Optionally enable
`RAG_DIAGNOSTICS=true` temporarily for successful-request comparisons; failures
are logged automatically. Keep the current Gemini models and 40/day, 6/minute
limits. No migration, reingestion, quota reset or frontend variable change is
needed.

After an operator-reviewed deployment, the packaged script can run from `/app`:

```sh
node scripts/diagnose-demo.mjs
node scripts/diagnose-demo.mjs --generate --repeat-failures --questions=1,5
```

The first command performs metadata checks without Gemini calls. The second can
reserve up to six provider calls (two query embeddings and four generations),
subject to all existing caps. Inspect the printed remaining quota first. The
investigation began at 16 daily reservations and made 20 additional reservations,
including the first observer attempt that timed out. The final controlled run
therefore reached 36/40 daily reservations; no counters were refunded or reset.
Other live visitors may consume the remainder. The daily window expires at
00:00 UTC (03:00 Istanbul) on 6 December 2026.

Review and deploy remain separate operator actions. The live demo continues to
run the previous code until that deployment occurs.
