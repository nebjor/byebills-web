import type { LLMProvider, ExtractionResult } from "./types";
import { EXTRACTION_PROMPT } from "./prompt.ts";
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
    mimeType: string
  ): Promise<ExtractionResult> {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const year = now.getFullYear();
    const prompt =
      `${EXTRACTION_PROMPT}\n\nToday's date is ${today} (current year ${year}). ` +
      `Receipts are almost always from ${year}, occasionally the previous year, and never in the future. ` +
      `If a printed year digit is ambiguous (e.g. a "6" that looks like a "0"), choose the most recent plausible year (prefer ${year}). ` +
      `Do not output a year more than one year before ${year}.`;

    const body = {
      contents: [
        {
          parts: [
            { text: prompt },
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
      { apiKey: this.apiKey, model: this.model, fallbackModel: this.fallbackModel, body },
      this.deps
    )) as GeminiResponse;
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error("No content in Gemini response");

    const parsed = JSON.parse(text);
    const confidence = parsed.confidence ?? 0.5;

    return {
      data: {
        type: parsed.type,
        document_type: parsed.document_type,
        status: parsed.status ?? "pending",
        counterparty: parsed.counterparty ?? null,
        description: parsed.description ?? null,
        amount: Number(parsed.amount),
        currency: parsed.currency ?? "CHF",
        vat_amount: parsed.vat_amount != null ? Number(parsed.vat_amount) : null,
        vat_rate: parsed.vat_rate != null ? Number(parsed.vat_rate) : null,
        payment_method: parsed.payment_method ?? null,
        document_ref: parsed.document_ref ?? null,
        document_date: parsed.document_date ?? null,
        due_date: parsed.due_date ?? null,
      },
      confidence,
      raw: json,
    };
  }
}
