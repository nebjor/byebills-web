import { LLMBusyError } from "./extraction-error.ts";

export const DEFAULT_MODEL = "gemini-flash-latest";
/** Stable, reads images and PDFs: https://ai.google.dev/gemini-api/docs/models */
export const DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash-lite";

// The routes have maxDuration = 60 and the /drop client gives up after 60 s
// (upload included), so everything here ends within 45 s. The rest is for the
// upload, the quota calls and the refund.
export const TOTAL_BUDGET_MS = 45_000;
/** Per call, and for all calls to the primary model together: leaves the fallback 20 s. */
const CALL_TIMEOUT_MS = 25_000;
/** Same, when a later provider needs part of the budget (opts.reserveMs). */
const CALL_TIMEOUT_WITH_RESERVE_MS = 20_000;
/** Don't start a second primary call with less time than this. */
const MIN_RETRY_MS = 5_000;
const BACKOFF_MS = 1_000;
const JITTER_MS = 500;

const TEMPORARY_STATUS = [429, 500, 503, 504];

export interface GeminiDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
  timeoutSignal: (ms: number) => AbortSignal;
  log: (line: string) => void;
}

const defaultDeps: GeminiDeps = {
  fetch: (input, init) => fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => performance.now(),
  random: Math.random,
  timeoutSignal: (ms) => AbortSignal.timeout(ms),
  log: (line) => console.warn(line),
};

type Outcome =
  | { ok: true; json: Record<string, unknown> }
  | { ok: false; temporary: boolean; status?: number; message: string };

/**
 * POSTs to generateContent: up to two calls to `model`, then one to `fallbackModel`.
 * Only temporary failures move on; if none succeeds, throws LLMBusyError.
 */
export async function generateContent(
  opts: { apiKey: string; model: string; fallbackModel: string; body: unknown; reserveMs?: number },
  overrides: Partial<GeminiDeps> = {}
): Promise<Record<string, unknown>> {
  const deps = { ...defaultDeps, ...overrides };
  const apiKey = opts.apiKey.trim(); // a stray newline would be an invalid header
  const body = JSON.stringify(opts.body);
  const reserveMs = opts.reserveMs ?? 0;
  const primaryMs = reserveMs > 0 ? CALL_TIMEOUT_WITH_RESERVE_MS : CALL_TIMEOUT_MS;
  const start = deps.now();
  const left = (budget: number) => Math.floor(start + budget - deps.now());

  const attempt = async (model: string, timeoutMs: number): Promise<Outcome> => {
    const outcome = await callOnce(deps, apiKey, model, body, timeoutMs);
    if (!outcome.ok) {
      // Error texts may echo the request, so the key is always removed.
      outcome.message = outcome.message.replaceAll(apiKey, "[redacted]").slice(0, 1000);
      deps.log(`[gemini] ${model} failed: ${outcome.message}`);
      if (!outcome.temporary) throw new Error(outcome.message);
    }
    return outcome;
  };

  let result = await attempt(opts.model, primaryMs);
  if (result.ok) return result.json;

  const backoff = BACKOFF_MS + Math.round(deps.random() * JITTER_MS);
  if (left(primaryMs) - backoff >= MIN_RETRY_MS) {
    await deps.sleep(backoff);
    result = await attempt(opts.model, Math.max(1, left(primaryMs)));
    if (result.ok) return result.json;
  }

  // Limits are per model: falling back on 429 would bypass a quota set as cost ceiling.
  if (result.status !== 429) {
    result = await attempt(
      opts.fallbackModel,
      Math.max(1, Math.min(CALL_TIMEOUT_MS, left(TOTAL_BUDGET_MS - reserveMs)))
    );
    if (result.ok) return result.json;
  }
  throw new LLMBusyError(result.message, { rateLimited: result.status === 429 });
}

async function callOnce(
  deps: GeminiDeps,
  apiKey: string,
  model: string,
  body: string,
  timeoutMs: number
): Promise<Outcome> {
  try {
    const res = await deps.fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body,
        signal: deps.timeoutSignal(timeoutMs), // also covers reading the response
      }
    );
    if (res.ok) return { ok: true, json: await res.json() };
    return {
      ok: false,
      temporary: TEMPORARY_STATUS.includes(res.status),
      status: res.status,
      message: `Gemini API error (${res.status}): ${await res.text().catch(() => "")}`,
    };
  } catch (err) {
    // Network error, timeout or a cut-off response.
    return { ok: false, temporary: true, message: `Gemini request failed: ${String(err)}` };
  }
}
