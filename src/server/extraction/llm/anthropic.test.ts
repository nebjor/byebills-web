import test from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider } from "./anthropic.ts";
import { LLMBusyError, toExtractionError } from "./extraction-error.ts";
import { LastResortProvider } from "./last-resort.ts";
import { getLLMProvider } from "./index.ts";
import { generateContent } from "./gemini-request.ts";
import type { ExtractionResult, LLMProvider } from "./types";

const KEY = "sk-ant-secret";
const FIELDS = {
  type: "expense",
  document_type: "bill",
  status: "paid",
  counterparty: "Migros",
  description: null,
  amount: 12.5,
  currency: "CHF",
  payment_method: "card",
  document_ref: null,
  document_date: "2026-12-01",
  due_date: null,
  vat_amount: null,
  vat_rate: 2.6,
  confidence: 0.9,
};

function message(fields: unknown, extra: Record<string, unknown> = {}) {
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [
      { type: "thinking", thinking: "", signature: "x" },
      { type: "text", text: typeof fields === "string" ? fields : JSON.stringify(fields) },
    ],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
    ...extra,
  });
}

const apiError = (status: number, text = "nope") =>
  Response.json({ type: "error", error: { type: "api_error", message: text } }, { status });

/** The real SDK on a scripted fetch. */
function world(replies: (Response | "network")[], key = KEY) {
  const calls: { headers: Headers; body: Record<string, any> }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const sleeps: number[] = [];
  const logs: string[] = [];
  const provider = new AnthropicProvider(key, {
    sleep: async (ms) => void sleeps.push(ms),
    log: (line) => void logs.push(line),
    fetch: (async (_url: unknown, init?: RequestInit) => {
      calls.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      const reply = replies[calls.length - 1];
      if (!reply) throw new Error("unexpected extra call");
      if (reply === "network") throw new TypeError("fetch failed");
      return reply;
    }) as typeof fetch,
  });
  return { provider, calls, sleeps, logs };
}

async function failure(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (err) {
    return err as Error;
  }
  return assert.fail("expected a rejection");
}

test("Claude request: Haiku 5.5, low effort, JSON schema, no sampling or thinking settings", async () => {
  const w = world([message(FIELDS)]);
  await w.provider.extractInvoice("AAAA", "image/webp");
  const { headers, body } = w.calls[0];
  assert.equal(headers.get("authorization"), `Bearer ${KEY}`); // SDK 1.x
  assert.equal(body.model, "claude-haiku-5-5");
  assert.equal(body.output_config.effort, "low");
  assert.equal(body.output_config.format.type, "json_schema");
  assert.equal(body.output_config.format.schema.additionalProperties, false);
  for (const k of ["temperature", "top_p", "top_k", "thinking", "fallbacks"]) assert.ok(!(k in body), k);
  assert.deepEqual(body.messages[0].content[0], {
    type: "image",
    source: { type: "base64", media_type: "image/webp", data: "AAAA" },
  });
  assert.match(body.messages[0].content[1].text, /Today's date is/);
});

test("Claude gets PDFs as a document block", async () => {
  const w = world([message(FIELDS)]);
  await w.provider.extractInvoice("AAAA", "application/pdf");
  assert.deepEqual(w.calls[0].body.messages[0].content[0], {
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: "AAAA" },
  });
});

test("Claude result has the same shape as Gemini's", async () => {
  const { confidence, ...data } = FIELDS;
  const result = await world([message(FIELDS)]).provider.extractInvoice("AAAA", "image/png");
  assert.deepEqual(result.data, data);
  assert.equal(result.confidence, confidence);
  assert.equal(result.provider, "anthropic");
});

test("a missing amount is an error, never 0 or NaN", async () => {
  const withoutAmount: Record<string, unknown> = { ...FIELDS };
  delete withoutAmount.amount;
  for (const fields of [{ ...FIELDS, amount: null }, { ...FIELDS, amount: "" }, withoutAmount]) {
    const w = world([message(fields)]);
    await assert.rejects(w.provider.extractInvoice("AAAA", "image/png"));
    assert.equal(w.calls.length, 1);
  }
});

test("refusals, cut-off answers and invalid JSON are errors, not results", async () => {
  for (const reply of [
    message(FIELDS, { stop_reason: "refusal" }),
    message(FIELDS, { stop_reason: "max_tokens" }),
    message("not json"),
    message({ ...FIELDS, type: "gift" }),
    message(FIELDS, { content: [] }),
  ]) {
    const w = world([reply]);
    const err = toExtractionError(await failure(() => w.provider.extractInvoice("AAAA", "image/png")), "busy");
    assert.equal(err.status, 500);
    assert.equal(w.calls.length, 1);
  }
});

test("HEIC is rejected clearly and never sent", async () => {
  const w = world([message(FIELDS)]);
  assert.equal(w.provider.supports("image/heic"), false);
  const err = toExtractionError(await failure(() => w.provider.extractInvoice("AAAA", "image/heic")), "busy");
  assert.equal(err.status, 415);
  assert.match(err.message, /HEIC/);
  assert.equal(w.calls.length, 0);
});

for (const status of [429, 500, 503, 504, 529]) {
  test(`Claude ${status}: one own retry, none from the SDK, then busy`, async () => {
    const w = world([apiError(status), apiError(status), message(FIELDS)]);
    const err = await failure(() => w.provider.extractInvoice("AAAA", "image/png"));
    assert.ok(err instanceof LLMBusyError);
    assert.equal(w.calls.length, 2);
    assert.equal(w.sleeps.length, 1);
  });
}

test("Claude network errors are retried, permanent errors are not", async () => {
  const ok = world(["network", message(FIELDS)]);
  await ok.provider.extractInvoice("AAAA", "image/png");
  assert.equal(ok.calls.length, 2);
  for (const status of [400, 401, 403]) {
    const w = world([apiError(status), message(FIELDS)]);
    const err = await failure(() => w.provider.extractInvoice("AAAA", "image/png"));
    assert.ok(!(err instanceof LLMBusyError));
    assert.equal(w.calls.length, 1);
  }
});

test("the Claude key is redacted from errors and logs", async () => {
  const w = world([apiError(401, `bad ${KEY}`)], `${KEY}\n`);
  const err = await failure(() => w.provider.extractInvoice("AAAA", "image/png"));
  assert.ok(!`${err.message}${err.stack}${String(err.cause)}${w.logs.join()}`.includes(KEY));
});

/** Never answers, or answers with headers only: both must be cut by the time limit. */
for (const headersFirst of [false, true]) {
  test(`a hanging Claude call is aborted (headers first: ${headersFirst})`, { timeout: 5_000 }, async () => {
    const provider = new AnthropicProvider(KEY, {
      log: () => {},
      fetch: ((_: unknown, init?: RequestInit) => {
        const signal = init!.signal!;
        const keepAlive = setTimeout(() => {}, 3_000);
        const aborted = (reject: (e: unknown) => void) =>
          signal.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(new DOMException("aborted", "AbortError"));
          });
        if (!headersFirst) return new Promise((_resolve, reject) => aborted(reject));
        const body = new ReadableStream({ start: (c) => aborted((e) => c.error(e)) });
        return Promise.resolve(new Response(body, { headers: { "content-type": "application/json" } }));
      }) as typeof fetch,
    });
    const started = performance.now();
    const err = await failure(() => provider.extractInvoice("AAAA", "image/png", { timeoutMs: 50, attempts: 1 }));
    assert.ok(err instanceof LLMBusyError, String(err));
    assert.ok(performance.now() - started < 2_000);
  });
}

test("standalone Claude worst case stays within the 45 s budget", async () => {
  const timeouts: number[] = [];
  const sleeps: number[] = [];
  const provider = new AnthropicProvider(KEY, {
    log: () => {},
    sleep: async (ms) => void sleeps.push(ms),
    timeoutSignal: (ms) => {
      timeouts.push(ms);
      return new AbortController().signal;
    },
    fetch: (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch,
  });
  await failure(() => provider.extractInvoice("AAAA", "image/png"));
  assert.equal(timeouts.length, 2);
  assert.ok([...timeouts, ...sleeps].reduce((a, b) => a + b) <= 45_000);
});

// ---- last resort -----------------------------------------------------------
const result = { data: {}, confidence: 1, raw: {} } as unknown as ExtractionResult;

function chain(primary: Error | null, last: Error | null, opts: { primaryMs?: number } = {}) {
  const calls: { who: string; opts: unknown }[] = [];
  let clock = 0;
  const gemini: LLMProvider = {
    name: "gemini",
    extractInvoice: async (_b, _m, o) => {
      calls.push({ who: "gemini", opts: o });
      clock += opts.primaryMs ?? 1_000;
      if (primary) throw primary;
      return result;
    },
  };
  const claude = {
    name: "anthropic",
    supports: (mime: string) => mime !== "image/heic",
    extractInvoice: async (_b: string, _m: string, o: unknown) => {
      calls.push({ who: "anthropic", opts: o });
      if (last) throw last;
      return result;
    },
  };
  const provider = new LastResortProvider(gemini, claude, { now: () => clock, log: () => {} });
  return { calls, run: (mime = "image/png") => provider.extractInvoice("AAAA", mime) };
}

test("Claude is asked once, only after Gemini stays unavailable", async () => {
  const ok = chain(null, null);
  await ok.run();
  assert.deepEqual(ok.calls.map((c) => c.who), ["gemini"]);

  const busy = chain(new LLMBusyError("busy"), null);
  await busy.run();
  assert.deepEqual(busy.calls.map((c) => c.who), ["gemini", "anthropic"]);
  assert.equal((busy.calls[1].opts as { attempts: number }).attempts, 1);
});

test("permanent Gemini errors and Gemini rate limits never reach Claude", async () => {
  for (const err of [new Error("400"), new LLMBusyError("429", { rateLimited: true })]) {
    const c = chain(err, null);
    assert.equal(await failure(c.run), err);
    assert.equal(c.calls.length, 1);
  }
});

test("when Claude fails too, the user still gets the busy answer", async () => {
  const c = chain(new LLMBusyError("gemini busy"), new Error("refused"));
  assert.equal(toExtractionError(await failure(c.run), "busy").status, 503);
});

test("HEIC skips Claude and leaves Gemini its full time", async () => {
  const c = chain(new LLMBusyError("gemini busy"), null);
  assert.equal(toExtractionError(await failure(() => c.run("image/heic")), "busy").status, 503);
  assert.deepEqual(c.calls, [{ who: "gemini", opts: { reserveMs: 0 } }]);
});

test("Gemini's worst case plus Claude stays within 45 s and Claude gets at least 13 s", async () => {
  // Real Gemini request logic: every call hangs until its timeout.
  let clock = 0;
  const timeouts: number[] = [];
  const reserve = (chainCalls: { opts: unknown }[]) => (chainCalls[0].opts as { reserveMs: number }).reserveMs;
  const probe = chain(null, null);
  await probe.run();
  await failure(() =>
    generateContent(
      { apiKey: "k", model: "a", fallbackModel: "b", body: {}, reserveMs: reserve(probe.calls) },
      {
        now: () => clock,
        log: () => {},
        sleep: async () => {},
        timeoutSignal: (ms) => {
          timeouts.push(ms);
          return new AbortController().signal;
        },
        fetch: (async () => {
          clock += timeouts.at(-1)!;
          throw new DOMException("timed out", "TimeoutError");
        }) as typeof fetch,
      }
    )
  );
  assert.deepEqual(timeouts, [20_000, 12_000]);
  const c = chain(new LLMBusyError("busy"), null, { primaryMs: clock });
  await c.run();
  const { timeoutMs } = c.calls[1].opts as { timeoutMs: number };
  assert.ok(timeoutMs >= 13_000 && clock + timeoutMs <= 45_000, `${clock} + ${timeoutMs}`);
});

test("provider selection: Claude is only involved when its key is set", () => {
  const gemini = { GOOGLE_GEMINI_API_KEY: "g" };
  assert.equal(getLLMProvider(gemini).constructor.name, "GeminiProvider");
  assert.equal(getLLMProvider({ ...gemini, ANTHROPIC_API_KEY: "" }).constructor.name, "GeminiProvider");
  assert.equal(getLLMProvider({ ...gemini, ANTHROPIC_API_KEY: KEY }).constructor.name, "LastResortProvider");
  assert.equal(getLLMProvider({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: KEY }).name, "anthropic");
  assert.throws(() => getLLMProvider({ LLM_PROVIDER: "anthropic" }), /ANTHROPIC_API_KEY not set/);
});
