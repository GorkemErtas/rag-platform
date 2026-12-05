import { ThinkingLevel, type GenerateContentConfig } from "@google/genai";
import { env } from "../config/env.js";

/** Gemini 3 supports thinking levels; older models must not receive this field. */
export function generationLimits(): Pick<GenerateContentConfig, "maxOutputTokens" | "thinkingConfig"> {
  if (!env.demoMode) return {};
  return {
    maxOutputTokens: env.geminiMaxOutputTokens,
    ...(/^(?:models\/)?gemini-3[.-]/.test(env.geminiChatModel)
      ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
  };
}
