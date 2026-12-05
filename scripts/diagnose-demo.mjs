// Run from the repository root against built API modules. No credentials,
// questions, paths, document text, model output or provider errors are printed.
// --generate makes paid calls through the normal quota-controlled pipeline.
void (async () => {
  const { pathToFileURL } = await import("node:url");
  const api = (name) => import(pathToFileURL(`${process.cwd()}/apps/api/dist/${name}.js`).href);
  const { env } = await api("config/env");
  const { pool } = await api("db/index");
  try {
    const { assertDemoDatabase } = await api("services/demo-service");
    if (!env.demoMode) throw new Error("Demo required");
    await assertDemoDatabase();
    const { loadCorpus } = await api("services/corpus-service");
    const { chunkDocument } = await api("services/chunking-service");
    const { buildEvidenceContext } = await api("services/grounding-service");
    const corpus = await loadCorpus(env.corpusPath);
    const stored = (await pool.query(`select c.id, c.document_id, c.chunk_index, c.content,
      vector_dims(c.embedding) as dimensions, d.path, d.status, d.embedding_model,
      d.embedding_dimensions from document_chunks c join documents d on d.id=c.document_id order by c.id`)).rows;
    console.log(JSON.stringify({ config: { model: env.geminiChatModel, embeddingModel: env.geminiEmbeddingModel,
      retrievalMode: env.retrievalMode, dailyLimit: env.demoDailyCallLimit, minuteLimit: env.demoMinuteCallLimit },
      chunks: stored.map((row) => ({ chunkId: row.id, documentId: row.document_id, chunkIndex: row.chunk_index,
        characters: row.content.length, dimensions: row.dimensions, status: row.status,
        compatibleEmbedding: row.embedding_model === env.geminiEmbeddingModel && row.embedding_dimensions === row.dimensions,
        matchesBundledCorpus: corpus.some((doc) => doc.path === row.path &&
          chunkDocument(doc.content).some((chunk) => chunk.index === row.chunk_index && chunk.content === row.content)) })) }));
    console.log(JSON.stringify({ budgets: (await pool.query(`select key,used,expires_at from request_budgets
      where key in ('gemini:day','gemini:minute') and expires_at > now() order by key`)).rows }));
    if (!process.argv.includes("--generate")) return;

    // Kept in this standalone script so it can diagnose the previous deployment
    // without requiring any new production files. Tests assert parity with the UI.
    const questions = [
      "Which languages does Aurora Garden version 1.1 support?",
      "What caused the missing moonflower icons?",
      "What must the fictional release checklist include?",
      "When will the color-blind palette ship?",
      "How much revenue does Aurora Garden earn?",
    ];
    const originalFetch = globalThis.fetch;
    let lastCall = 0;
    const pace = async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, 16000 - (Date.now() - lastCall))));
      lastCall = Date.now();
    };
    let generation;
    globalThis.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (String(args[0]).includes(":generateContent") && response.ok) {
        const body = await response.clone().json();
        const text = (body.candidates?.[0]?.content?.parts ?? []).filter((part) => !part.thought).map((part) => part.text ?? "").join("");
        let parsed;
        try { parsed = JSON.parse(text); } catch { /* Only emit structural metadata. */ }
        generation = { outputCharacters: text.length, finishReason: body.candidates?.[0]?.finishReason ?? null,
          promptTokens: body.usageMetadata?.promptTokenCount ?? null,
          outputTokens: body.usageMetadata?.candidatesTokenCount ?? null,
          thoughtsTokens: body.usageMetadata?.thoughtsTokenCount ?? null,
          totalTokens: body.usageMetadata?.totalTokenCount ?? null,
          validJson: parsed !== undefined, answered: typeof parsed?.answered === "boolean" ? parsed.answered : null,
          claimCount: Array.isArray(parsed?.claims) ? parsed.claims.length : null };
      }
      return response;
    };
    const { searchDocuments } = await api("services/retrieval-service");
    const { answerUsingEvidence } = await api("services/rag-service");
    const { getQueryCacheNamespace } = await api("services/query-cache");
    const namespace = await getQueryCacheNamespace();
    const selection = process.argv.find((argument) => argument.startsWith("--questions="))?.slice(12).split(",").map(Number);
    for (const [index, question] of questions.entries()) {
      if (selection && !selection.includes(index + 1)) continue;
      // Pace outside the SDK's 15-second HTTP deadline.
      await pace();
      const results = await searchDocuments(question, 8, namespace);
      const sources = buildEvidenceContext(results);
      console.log(JSON.stringify({ questionNumber: index + 1, retrieval: sources.map((source) => ({
        sourceId: source.sourceId, chunkIndex: source.result.chunkIndex, similarity: source.result.similarity,
        relevance: source.result.relevance, denseRank: source.result.denseRank, lexicalRank: source.result.lexicalRank,
        passages: source.passages.map((passage) => passage.passageId),
      })) }));
      const repeats = process.argv.includes("--repeat-failures") && [0, 4].includes(index) ? 2 : 1;
      for (let attempt = 1; attempt <= repeats; attempt++) {
        await pace();
        generation = undefined;
        const { response, telemetry } = await answerUsingEvidence(question, results);
        console.log(JSON.stringify({ questionNumber: index + 1, attempt, generation,
          status: response.status, reason: response.reason, telemetry }));
      }
    }
  } finally { await pool.end(); }
})().catch(() => { console.error("Demo diagnostic failed; check configuration, connectivity and remaining quota."); process.exitCode = 1; });
