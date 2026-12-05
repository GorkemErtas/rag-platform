import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { SearchResult } from "@playable-factory/shared";
import { env, rootDir } from "../config/env.js";
import { chunkDocument } from "../services/chunking-service.js";
import { buildEvidenceContext, parseGroundedAnswer } from "../services/grounding-service.js";
import { balanceRankings } from "../services/retrieval-ranking.js";
import { generationLimits } from "../services/generation-config.js";

const questions = [
  "Which languages does Aurora Garden version 1.1 support?",
  "What caused the missing moonflower icons?",
  "What must the fictional release checklist include?",
  "When will the color-blind palette ship?",
  "How much revenue does Aurora Garden earn?",
];
const orders = [[2, 1, 3], [3, 1, 2], [3, 2, 1], [2, 3, 1], [1, 2, 3]];
const scores = [[0.700807, 0.669078, 0.643726], [0.692978, 0.58407, 0.580517],
  [0.707385, 0.697547, 0.636452], [0.58474, 0.542627, 0.531455], [0.669542, 0.641448, 0.605084]];

async function demoChunks(): Promise<SearchResult[]> {
  const results: SearchResult[] = [];
  for (const [index, name] of ["overview", "releases", "runbook"].entries()) {
    const content = await readFile(path.join(rootDir, "demo-corpus", `${name}.md`), "utf8");
    const chunks = chunkDocument(content);
    assert.equal(chunks.length, 1, "Published synthetic documents each fit in one chunk");
    results.push({ chunkId: index + 1, documentId: index + 1, documentPath: `demo/${name}.md`,
      documentTitle: name, chunkIndex: 0, content: chunks[0].content, similarity: 0, relevance: 0 });
  }
  return results;
}

test("all suggested UI questions run through synthetic chunks, SDK JSON schema and strict grounding", async (t) => {
  const frontend = await readFile(path.join(rootDir, "apps/web/app/chat/page.tsx"), "utf8");
  const suggested = frontend.match(/NEXT_PUBLIC_DEMO_MODE === "true" \? \[([\s\S]*?)\] : \[/)?.[1];
  assert.ok(suggested, "Locate the demo suggestion list");
  assert.deepEqual([...suggested.matchAll(/"([^"]+)"/g)].map((match) => match[1]), questions);
  const script = await readFile(path.join(rootDir, "scripts/diagnose-demo.mjs"), "utf8");
  for (const question of questions) assert.ok(script.includes(JSON.stringify(question)));

  env.databaseUrl = "postgresql://unused:unused@127.0.0.1:1/unused";
  env.geminiApiKey = "API_KEY_PRIVATE_SENTINEL";
  env.jwtSecret = "JWT_PRIVATE_SENTINEL";
  env.demoMode = true;
  env.geminiChatModel = "gemini-3.6-flash";
  env.geminiMaxOutputTokens = 2048;
  env.ragDiagnostics = false;
  const { answerUsingEvidence } = await import("../services/rag-service.js");
  const { pool } = await import("../db/index.js");
  const chunks = await demoChunks();
  let requests = 0;
  let minuteReservations = 0;
  let dailyReservations = 0;
  let quotaAllowed = true;
  t.mock.method(pool, "query", async (sql: string, parameters?: unknown[]) => {
    if (sql.includes("insert into request_budgets")) {
      if (parameters?.[0] === "gemini:minute") minuteReservations++;
      if (parameters?.[0] === "gemini:day") dailyReservations++;
      return { rowCount: quotaAllowed ? 1 : 0, rows: [] };
    }
    assert.ok(sql.includes("delete from request_budgets"), "Unexpected database work in offline test");
    return { rowCount: 0, rows: [] };
  });
  const logs: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => logs.push(args));
  t.mock.method(console, "info", (...args: unknown[]) => logs.push(args));
  let responseOverride: { raw: string; finishReason?: string; blocked?: boolean; noCandidates?: boolean } | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    requests++;
    assert.ok(String(_url).includes("generateContent"));
    const request = JSON.parse(String(init?.body));
    assert.equal(request.generationConfig.maxOutputTokens, 2048);
    assert.equal(request.generationConfig.thinkingConfig.thinkingLevel, "LOW");
    assert.equal(request.generationConfig.responseMimeType, "application/json");
    const prompt = JSON.parse(request.contents[0].parts[0].text);
    const sources = prompt.sources as { sourceId: string; passages: { passageId: string; content: string }[] }[];
    const ids = sources.flatMap((source) => source.passages.map((passage) => passage.passageId));
    assert.deepEqual(request.generationConfig.responseJsonSchema.properties.claims.items.properties.citationIds.items.enum, ids);
    if (!responseOverride) assert.equal(ids.length, 14);
    const evidence = (id: string) => {
      assert.ok(ids.includes(id));
      return id;
    };
    const answers = [
      { text: "Version 1.1 supports English and Spanish.", citationIds: [evidence("chunk-2:p3"), evidence("chunk-2:p4")] },
      { text: "An incorrect asset path caused missing moonflower icons.", citationIds: [evidence("chunk-3:p4")] },
      { text: "The checklist requires keyboard navigation, English and Spanish text checks, and a compressed asset bundle below 400 kilobytes, reviewed by an operator.", citationIds: [evidence("chunk-3:p5")] },
      { text: "No release date has been decided for the proposed color-blind palette.", citationIds: [evidence("chunk-2:p5")] },
    ];
    const questionIndex = questions.indexOf(prompt.question);
    const raw = responseOverride?.raw ?? JSON.stringify({ answered: questionIndex !== 4,
      claims: questionIndex === 4 ? [] : [answers[questionIndex]], missingInformation: "" });
    return Response.json({
      candidates: responseOverride?.noCandidates ? [] : [{ content: { parts: [{ text: raw }] },
        finishReason: responseOverride ? responseOverride.finishReason : "STOP" }],
      ...(responseOverride?.blocked ? { promptFeedback: { blockReason: "SAFETY" } } : {}),
      usageMetadata: { promptTokenCount: 986, candidatesTokenCount: 80, thoughtsTokenCount: 256, totalTokenCount: 1322 },
    });
  });

  const ranked = (index: number) => {
    const dense = orders[index].map((id, rank) => ({ ...chunks[id - 1], similarity: scores[index][rank], relevance: scores[index][rank] }));
    // Q5's lexical branch prefers the explicit no-revenue paragraph, as in production.
    const lexical = index === 4 ? [dense[1], dense[0], dense[2]] : index === 1 || index === 3 ? [dense[0]] : dense;
    return balanceRankings(dense, lexical, 8);
  };
  try {
    for (const [index, question] of questions.entries()) {
      await t.test(`suggestion ${index + 1}: ${question}`, async () => {
        const results = ranked(index);
        assert.deepEqual(results.map((result) => result.chunkId), orders[index]);
        const { response, telemetry } = await answerUsingEvidence(question, results);
        assert.equal(response.status, index === 4 ? "unanswered" : "answered");
        assert.equal(telemetry.thoughtsTokens, 256);
        assert.equal(telemetry.contextPassages, 14);
        assert.equal(telemetry.validation, index === 4 ? "insufficient-evidence" : "valid");
        if (index === 4) {
          assert.equal(response.reason, "insufficient-evidence");
          assert.deepEqual(response.sources, []);
        } else {
          for (const source of response.sources) {
            const original = results.find((result) => source.sourceId === `chunk-${result.chunkId}`)!;
            assert.equal(source.path, original.documentPath);
            assert.equal(source.similarity, original.similarity);
            assert.ok(source.quotes?.every((quote) => original.content.includes(quote)));
          }
          if (index === 0) assert.match(response.answer, /English and Spanish/);
          if (index === 3) assert.match(response.answer, /No release date has been decided/);
        }
      });
    }
    assert.equal(requests, 5);
    assert.equal(minuteReservations, 5);
    assert.equal(dailyReservations, 5);
    assert.equal(logs.length, 0, "Success diagnostics remain opt-in");

    await t.test("truncated and even parseable MAX_TOKENS answers fail closed without automatic retries", async () => {
      const complete = JSON.stringify({ answered: false, claims: [], missingInformation: "" });
      for (const index of [0, 4]) {
        for (const raw of ['{"answered":true,"claims":[{"text":"', complete]) {
          responseOverride = { raw, finishReason: "MAX_TOKENS" };
          const before = requests;
          const result = await answerUsingEvidence(questions[index], ranked(index));
          assert.equal(result.telemetry.validationReason, "generation-token-limit");
          assert.equal(result.response.reason, "invalid-generation");
          assert.deepEqual(result.response.sources, []);
          assert.equal(requests - before, 1);
        }
      }
    });

    await t.test("provider blocks, missing candidates, empty output and malformed completed JSON are distinct failures", async () => {
      for (const fixture of [
        { raw: "", finishReason: "SAFETY", reason: "generation-blocked" },
        { raw: "", blocked: true, noCandidates: true, reason: "generation-blocked" },
        { raw: "", noCandidates: true, reason: "generation-incomplete" },
        { raw: "", finishReason: "STOP", reason: "empty-response" },
        { raw: "API_KEY_PRIVATE_SENTINEL JWT_PRIVATE_SENTINEL", finishReason: "STOP", reason: "invalid-json" },
      ]) {
        responseOverride = fixture;
        const result = await answerUsingEvidence(questions[0], ranked(0));
        assert.equal(result.telemetry.validationReason, fixture.reason);
      }
    });

    await t.test("unknown passage diagnostics identify indexes without exposing untrusted text or credentials", async () => {
      const privateMarker = "PRIVATE_DOCUMENT_JWT_OR_PROVIDER_CONTENT";
      responseOverride = { finishReason: "STOP", raw: JSON.stringify({ answered: true,
        claims: [{ text: privateMarker, citationIds: [privateMarker] }], missingInformation: "" }) };
      const secretChunks = ranked(0).map((result) => ({ ...result, documentPath: privateMarker, documentTitle: privateMarker,
        content: `${result.content}\n\n${privateMarker}` }));
      const result = await answerUsingEvidence(privateMarker, secretChunks);
      assert.equal(result.telemetry.validationReason, "unknown-passage");
      assert.deepEqual(result.telemetry.validationLocation, { claimIndex: 0, citationIndex: 0 });
      assert.equal(result.response.status, "error");
      const emitted = JSON.stringify(logs);
      for (const marker of [privateMarker, env.geminiApiKey!, env.jwtSecret!]) assert.ok(!emitted.includes(marker));
      assert.ok(emitted.includes("thoughtsTokens"));
      assert.ok(emitted.includes("chunk-2:p4"));
    });

    await t.test("an exhausted Gemini budget stops generation before the SDK request", async () => {
      quotaAllowed = false;
      const before = requests;
      await assert.rejects(answerUsingEvidence(questions[0], ranked(0)), /Demo usage limit reached/);
      assert.equal(requests, before);
      quotaAllowed = true;
    });
  } finally { await pool.end(); }
});

test("passage IDs and source mappings remain valid across arbitrary chunk IDs and ranking changes", async () => {
  const results = (await demoChunks()).map((result) => ({ ...result, chunkId: result.chunkId + 700 }));
  const context = buildEvidenceContext(results.reverse());
  const response = parseGroundedAnswer(JSON.stringify({ answered: true, missingInformation: "",
    claims: [{ text: "English and Spanish are supported.", citationIds: ["chunk-702:p3", "chunk-702:p4"] }] }), context);
  assert.equal(response.validation, "valid");
  assert.equal(response.response.sources[0].path, "demo/releases.md");
  assert.equal(response.response.sources[0].quotes?.length, 2);
  for (const id of ["chunk-702", "chunk-702:p99", "chunk-999:p4", "chunk-701:p5"]) {
    assert.equal(parseGroundedAnswer(JSON.stringify({ answered: true, missingInformation: "",
      claims: [{ text: "Unsupported reference.", citationIds: [id] }] }), context).validationReason, "unknown-passage");
  }
});

test("thinking settings respect Gemini model compatibility and keep non-demo behavior", () => {
  const original = { ...env };
  try {
    env.demoMode = true;
    for (const model of ["gemini-3.6-flash", "gemini-3.1-pro-preview", "models/gemini-3-flash-preview"]) {
      env.geminiChatModel = model;
      assert.equal(generationLimits().thinkingConfig?.thinkingLevel, "LOW");
    }
    env.geminiChatModel = "gemini-2.5-flash";
    assert.equal(generationLimits().thinkingConfig, undefined);
    assert.equal(generationLimits().maxOutputTokens, env.geminiMaxOutputTokens);
    env.demoMode = false;
    assert.deepEqual(generationLimits(), {});
  } finally { Object.assign(env, original); }
});
