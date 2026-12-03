import type { ExtractOptions, LLMProvider, ExtractionResult } from "./types";
import { buildPrompt } from "./prompt.ts";
import { toExtractionResult } from "./result.ts";
import {
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODEL,
  generateContent,
  type GeminiDeps,
} from "./gemini-request.ts";

type GeminiResponse = Record<string, unknown> & {
  candidates?: { content?: { parts?: { text?: string }[] } }[];
};

export class GeminiProvider implements LLMProvider {
  name = "gemini";
  private apiKey: string;
  private model: string;
  private fallbackModel: string;
  private deps: Partial<GeminiDeps>;

  constructor(
    apiKey: string,
    model?: string,
    fallbackModel?: string,
    deps: Partial<GeminiDeps> = {}
  ) {
    this.apiKey = apiKey;
    this.model = model || DEFAULT_MODEL;
    this.fallbackModel = fallbackModel || DEFAULT_FALLBACK_MODEL;
    this.deps = deps;
  }

  async extractInvoice(
    fileBase64: string,
    mimeType: string,
    { reserveMs = 0 }: ExtractOptions = {}
  ): Promise<ExtractionResult> {
    const body = {
      contents: [
        {
          parts: [
            { text: buildPrompt() },
            {
              inline_data: {
                mime_type: mimeType,
                data: fileBase64,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
      },
    };

    const json = (await generateContent(
      { apiKey: this.apiKey, model: this.model, fallbackModel: this.fallbackModel, body, reserveMs },
      this.deps
    )) as GeminiResponse;
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error("No content in Gemini response");

    return toExtractionResult(JSON.parse(text), json);
  }
}
