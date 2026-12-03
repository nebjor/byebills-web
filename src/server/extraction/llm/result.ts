import type { ExtractionResult } from "./types";

/** Maps the JSON asked for in prompt.ts to our result shape. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toExtractionResult(parsed: any, raw: Record<string, unknown>): ExtractionResult {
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
    raw,
  };
}
