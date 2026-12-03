import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import { LLMBusyError } from "./extraction-error.ts";
import { buildPrompt } from "./prompt.ts";
import { toExtractionResult } from "./result.ts";
import type { ExtractOptions, ExtractionResult, LLMProvider } from "./types";

const MODEL = "claude-haiku-5-5";

// Two calls plus one backoff stay below the 45 s budget (see gemini-request.ts).
const CALL_TIMEOUT_MS = 21_000;
const BACKOFF_MS = 1_000;
const JITTER_MS = 500;
const TEMPORARY_STATUS = [429, 500, 503, 504, 529]; // 529 = overloaded

// HEIC is missing on purpose: https://platform.claude.com/docs/en/build-with-claude/vision
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
type ImageType = (typeof IMAGE_TYPES)[number];

const ReceiptSchema = z.object({
  type: z.enum(["income", "expense"]),
  document_type: z.enum(["invoice", "bill"]),
  status: z.enum(["pending", "paid", "unpaid"]),
  counterparty: z.string().nullable(),
  description: z.string().nullable(),
  // Nullable so the model can say "not found" instead of inventing a number.
  amount: z.number().nullable(),
  currency: z.string(),
  payment_method: z.enum(["cash", "bank", "twint", "card", "other"]).nullable(),
  document_ref: z.string().nullable(),
  document_date: z.string().nullable(),
  due_date: z.string().nullable(),
  vat_amount: z.number().nullable(),
  vat_rate: z.number().nullable(),
  confidence: z.number(),
});

export interface AnthropicDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  timeoutSignal: (ms: number) => AbortSignal;
  log: (line: string) => void;
}

const defaultDeps: AnthropicDeps = {
  fetch: (input, init) => fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutSignal: (ms) => AbortSignal.timeout(ms),
  log: (line) => console.warn(line),
};

export class AnthropicProvider implements LLMProvider {
  name = "anthropic";
  private apiKey: string;
  private deps: AnthropicDeps;
  private client: Anthropic;

  constructor(apiKey: string, overrides: Partial<AnthropicDeps> = {}) {
    this.apiKey = apiKey.trim();
    this.deps = { ...defaultDeps, ...overrides };
    // maxRetries 0: we retry ourselves, and the SDK would also wait for long retry-after values.
    this.client = new Anthropic({ apiKey: this.apiKey, maxRetries: 0, fetch: this.deps.fetch });
  }

  supports(mimeType: string): boolean {
    return mimeType === "application/pdf" || (IMAGE_TYPES as readonly string[]).includes(mimeType);
  }

  async extractInvoice(
    fileBase64: string,
    mimeType: string,
    { timeoutMs = CALL_TIMEOUT_MS, attempts = 2 }: ExtractOptions = {}
  ): Promise<ExtractionResult> {
    if (!this.supports(mimeType)) {
      throw new AppError(415, "HEIC photos can't be read right now. Please use JPEG, PNG, WebP or PDF.");
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return this.parse(await this.request(fileBase64, mimeType, timeoutMs));
      } catch (err) {
        // Error texts may echo the request, so the key is always removed.
        const text = String(err).replaceAll(this.apiKey, "[redacted]").slice(0, 1000);
        this.deps.log(`[anthropic] ${MODEL} failed: ${text}`);
        if (!isTemporary(err)) throw new Error(text);
        if (attempt >= attempts) throw new LLMBusyError(text);
        await this.deps.sleep(BACKOFF_MS + Math.round(Math.random() * JITTER_MS));
      }
    }
  }

  private request(data: string, mimeType: string, timeoutMs: number) {
    const file: Anthropic.ContentBlockParam =
      mimeType === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data } }
        : { type: "image", source: { type: "base64", media_type: mimeType as ImageType, data } };
    return this.client.messages.create(
      {
        model: MODEL,
        max_tokens: 16_000, // thinking (on by default) counts too
        output_config: { effort: "low", format: zodOutputFormat(ReceiptSchema) },
        messages: [{ role: "user", content: [file, { type: "text", text: buildPrompt() }] }],
      },
      // The SDK's timeout ends with the response headers; the signal also covers the body.
      { timeout: timeoutMs, signal: this.deps.timeoutSignal(timeoutMs) }
    );
  }

  private parse(response: Anthropic.Message): ExtractionResult {
    if (response.stop_reason !== "end_turn") {
      throw new Error(`Claude stopped with ${response.stop_reason}`);
    }
    const text = response.content.find((block) => block.type === "text")?.text;
    if (!text) throw new Error("No text in Claude response");
    const parsed = ReceiptSchema.parse(JSON.parse(text));
    if (parsed.amount === null) throw new Error("Claude found no amount");
    return { ...toExtractionResult(parsed, { ...response }), provider: this.name };
  }
}

function isTemporary(err: unknown): boolean {
  if (err instanceof Anthropic.APIError) {
    // No status: connection error, timeout or our abort signal.
    return err.status === undefined || TEMPORARY_STATUS.includes(err.status);
  }
  // Aborted while reading the response body.
  return err instanceof Error && ["AbortError", "TimeoutError"].includes(err.name);
}
