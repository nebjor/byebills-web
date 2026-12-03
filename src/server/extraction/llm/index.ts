import type { LLMProvider } from "./types";
import { AnthropicProvider } from "./anthropic.ts";
import { GeminiProvider } from "./gemini.ts";
import { LastResortProvider } from "./last-resort.ts";

// TODO: Add OpenAIProvider when testing it

export function getLLMProvider(env: Record<string, string | undefined> = process.env): LLMProvider {
  const provider = env.LLM_PROVIDER ?? "gemini";
  const anthropic = env.ANTHROPIC_API_KEY ? new AnthropicProvider(env.ANTHROPIC_API_KEY) : null;

  switch (provider) {
    case "gemini": {
      const key = env.GOOGLE_GEMINI_API_KEY;
      if (!key) throw new Error("GOOGLE_GEMINI_API_KEY not set");
      // Both models can be switched without a code change.
      const gemini = new GeminiProvider(key, env.GEMINI_MODEL, env.GEMINI_FALLBACK_MODEL);
      return anthropic ? new LastResortProvider(gemini, anthropic) : gemini;
    }
    case "anthropic":
      if (!anthropic) throw new Error("ANTHROPIC_API_KEY not set");
      return anthropic;
    // case "openai": {
    //   const key = process.env.OPENAI_API_KEY;
    //   if (!key) throw new Error("OPENAI_API_KEY not set");
    //   return new OpenAIProvider(key);
    // }
    default:
      throw new Error(`Unknown LLM_PROVIDER: ${provider}`);
  }
}
