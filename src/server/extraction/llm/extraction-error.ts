import { AppError } from "../../errors.ts";

/** The LLM stayed overloaded or unreachable; trying again later should work. */
export class LLMBusyError extends Error {}

/** Client-safe error for a failed LLM call. `busyMessage` is in the route's language. */
export function toExtractionError(err: unknown, busyMessage: string): AppError {
  if (err instanceof LLMBusyError) return new AppError(503, busyMessage);
  return new AppError(500, "Extraction failed. Please try again.");
}
