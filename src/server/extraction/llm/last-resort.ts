import { LLMBusyError } from "./extraction-error.ts";
import { TOTAL_BUDGET_MS } from "./gemini-request.ts";
import type { ExtractOptions, ExtractionResult, LLMProvider } from "./types";

/** Kept free for the last provider when the first one uses up all its time. */
const RESERVE_MS = 13_000;
const MAX_CALL_MS = 25_000;

interface LastProvider {
  name: string;
  supports(mimeType: string): boolean;
  extractInvoice(
    fileBase64: string,
    mimeType: string,
    opts: ExtractOptions
  ): Promise<ExtractionResult>;
}

/** Asks `last` once when `first` stays unavailable, within the same total budget. */
export class LastResortProvider implements LLMProvider {
  name: string;
  private first: LLMProvider;
  private last: LastProvider;
  private now: () => number;
  private log: (line: string) => void;

  constructor(
    first: LLMProvider,
    last: LastProvider,
    deps: { now?: () => number; log?: (line: string) => void } = {}
  ) {
    this.name = first.name;
    this.first = first;
    this.last = last;
    this.now = deps.now ?? (() => performance.now());
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  async extractInvoice(fileBase64: string, mimeType: string): Promise<ExtractionResult> {
    const start = this.now();
    const usable = this.last.supports(mimeType);
    try {
      return await this.first.extractInvoice(fileBase64, mimeType, {
        reserveMs: usable ? RESERVE_MS : 0,
      });
    } catch (err) {
      // A rate limit may be the cost ceiling set at Google, so it is not bypassed.
      if (!usable || !(err instanceof LLMBusyError) || err.rateLimited) throw err;
      const left = Math.floor(start + TOTAL_BUDGET_MS - this.now());
      this.log(`[extraction] ${this.first.name} unavailable, trying ${this.last.name}`);
      try {
        return await this.last.extractInvoice(fileBase64, mimeType, {
          timeoutMs: Math.max(1, Math.min(MAX_CALL_MS, left)),
          attempts: 1,
        });
      } catch {
        throw err; // already logged by the provider; trying again later still makes sense
      }
    }
  }
}
