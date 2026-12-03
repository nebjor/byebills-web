import test from "node:test";
import assert from "node:assert/strict";
import { GeminiProvider } from "./gemini.ts";
import { DEFAULT_FALLBACK_MODEL, TOTAL_BUDGET_MS, type GeminiDeps } from "./gemini-request.ts";
import { LLMBusyError, toExtractionError } from "./extraction-error.ts";

const KEY = "secret-key-123";
const PRIMARY = "primary-model";
const FALLBACK = "fallback-model";

type Step = number | "network" | "hang" | { status: number; body: string } | { okAfterMs: number };

const okBody = JSON.stringify({
  candidates: [{ content: { parts: [{ text: JSON.stringify({ type: "expense", amount: "12.5", confidence: 0.9 }) }] } }],
});

/** Scripted Gemini with a fake clock: hangs and sleeps only advance `clock`. */
function world(steps: Step[], opts: { model?: string; fallback?: string; key?: string; failMs?: number } = {}) {
  const calls: { url: string; model: string; headers: Headers; startedAt: number; timeoutMs: number }[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const state = { clock: 0 };
  let timeoutMs = 0;
  const deps: GeminiDeps = {
    now: () => state.clock,
    random: () => 1,
    log: (line) => void logs.push(line),
    sleep: async (ms) => {
      sleeps.push(ms);
      state.clock += ms;
    },
    timeoutSignal: (ms) => {
      timeoutMs = ms;
      return new AbortController().signal;
    },
    fetch: (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, model: /models\/([^:]+):/.exec(url)![1], headers: new Headers(init?.headers), startedAt: state.clock, timeoutMs });
      const step = steps[calls.length - 1];
      if (step === undefined) throw new Error("unexpected extra call");
      const failMs = opts.failMs ?? 100;
      const slowFailure = typeof step !== "object" && step !== 200 && failMs > timeoutMs;
      if (step === "hang" || slowFailure || (typeof step === "object" && "okAfterMs" in step && step.okAfterMs > timeoutMs)) {
        state.clock += timeoutMs;
        throw new DOMException("timed out", "TimeoutError");
      }
      if (typeof step === "object" && "okAfterMs" in step) {
        state.clock += step.okAfterMs;
        return new Response(okBody);
      }
      state.clock += failMs;
      if (step === "network") throw new TypeError("fetch failed");
      if (step === 200) return new Response(okBody);
      if (typeof step === "number") return new Response(`error ${step}`, { status: step });
      return new Response(step.body, { status: step.status });
    }) as typeof fetch,
  };
  const provider = new GeminiProvider(opts.key ?? KEY, opts.model ?? PRIMARY, opts.fallback ?? FALLBACK, deps);
  return { calls, sleeps, logs, state, run: () => provider.extractInvoice("AAAA", "image/jpeg") };
}

const models = (w: ReturnType<typeof world>) => w.calls.map((c) => c.model);

async function failure(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (err) {
    return err as Error;
  }
  return assert.fail("expected a rejection");
}

test("one successful call: no retry, parsed result", async () => {
  const w = world([200]);
  const result = await w.run();
  assert.equal(result.data.amount, 12.5);
  assert.deepEqual(models(w), [PRIMARY]);
  assert.deepEqual(w.sleeps, []);
});

for (const step of [500, 503, 504, 429, "network"] as Step[]) {
  test(`temporary failure ${step} is retried once on the same model after a short backoff`, async () => {
    const w = world([step, 200]);
    await w.run();
    assert.deepEqual(models(w), [PRIMARY, PRIMARY]);
    assert.deepEqual(w.sleeps, [1500]); // 1 s + full jitter
  });
}

test("a still overloaded model is replaced by the fallback model", async () => {
  const w = world([503, 503, 200]);
  assert.equal((await w.run()).data.amount, 12.5);
  assert.deepEqual(models(w), [PRIMARY, PRIMARY, FALLBACK]);
});

test("empty model settings use the defaults", async () => {
  const w = world([503, 503, 200], { model: "", fallback: "" });
  await w.run();
  assert.deepEqual(models(w), ["gemini-flash-latest", "gemini-flash-latest", DEFAULT_FALLBACK_MODEL]);
});

for (const status of [400, 401, 403, 404]) {
  test(`permanent error ${status} fails at once`, async () => {
    const w = world([status, 200, 200]);
    const err = toExtractionError(await failure(w.run), "busy");
    assert.equal(w.calls.length, 1);
    assert.equal(err.status, 500);
  });
}

test("429 never moves on to the fallback model (keeps a per-model quota ceiling)", async () => {
  const w = world([429, 429, 200]);
  const raw = await failure(w.run);
  assert.ok(raw instanceof LLMBusyError && raw.rateLimited); // keeps Claude out, too
  const err = toExtractionError(raw, "busy");
  assert.deepEqual(models(w), [PRIMARY, PRIMARY]);
  assert.equal(err.status, 503);
});

test("a hanging call goes straight to the fallback with at least 20 s left", async () => {
  const w = world(["hang", { okAfterMs: 19_000 }]);
  await w.run();
  assert.deepEqual(models(w), [PRIMARY, FALLBACK]);
  assert.ok(w.calls[1].timeoutMs >= 20_000, `fallback got ${w.calls[1].timeoutMs} ms`);
});

test("a slow but healthy scan of 24 s still succeeds on the first call", async () => {
  const w = world([{ okAfterMs: 24_000 }]);
  await w.run();
  assert.equal(w.calls.length, 1);
});

test("the total never exceeds the 45 s budget, whatever mix of failures", async () => {
  assert.ok(TOTAL_BUDGET_MS <= 45_000);
  const kinds: Step[] = ["hang", 503, "network"];
  for (const failMs of [100, 15_000, 22_000]) {
    for (const a of kinds) for (const b of kinds) for (const c of kinds) {
      const w = world([a, b, c], { failMs });
      const err = toExtractionError(await failure(w.run), "busy");
      assert.equal(err.status, 503);
      assert.ok(w.calls.length <= 3);
      assert.equal(w.calls.at(-1)!.model, FALLBACK);
      assert.ok(w.calls.at(-1)!.timeoutMs >= 20_000);
      for (const c of w.calls) {
        assert.ok(c.startedAt + c.timeoutMs <= 45_000, `call may end at ${c.startedAt + c.timeoutMs}`);
        assert.ok(c.timeoutMs <= 25_000);
      }
    }
  }
});

test("all overloaded: 503 with the caller's busy message only", async () => {
  const w = world([503, 503, 503]);
  const raw = await failure(w.run);
  assert.ok(raw instanceof LLMBusyError && !raw.rateLimited);
  const err = toExtractionError(raw, "bitte warten");
  assert.equal(err.status, 503);
  assert.equal(err.message, "bitte warten");
  assert.equal(err.extra, undefined);
});

test("the key travels in the header, never in the URL", async () => {
  const w = world([503, 503, 200]);
  await w.run();
  for (const c of w.calls) {
    assert.ok(!c.url.includes(KEY));
    assert.equal(c.headers.get("x-goog-api-key"), KEY);
  }
});

test("the key is redacted from errors and logs even if the response echoes it", async () => {
  const w = world([{ status: 503, body: `oops ${KEY}` }, { status: 400, body: `bad key ${KEY}` }], { key: `${KEY}\n` });
  const err = await failure(w.run);
  assert.match(err.message, /400/);
  assert.ok(!`${err.message}${err.stack}${String(err.cause)}`.includes(KEY));
  assert.equal(w.logs.length, 2);
  assert.ok(!w.logs.join().includes(KEY));
});

test("the real timeout signal is passed to fetch and aborts a hanging call", async () => {
  let seen: AbortSignal | undefined;
  const hanging = ((_: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      seen = init!.signal!;
      const keepAlive = setTimeout(() => reject(new Error("not aborted")), 5_000);
      seen.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(seen!.reason);
      });
    })) as typeof fetch;
  const provider = new GeminiProvider(KEY, PRIMARY, FALLBACK, {
    fetch: hanging,
    log: () => {},
    sleep: async () => {},
    timeoutSignal: () => AbortSignal.timeout(20),
  });
  const err = toExtractionError(await failure(() => provider.extractInvoice("AAAA", "image/jpeg")), "busy");
  assert.equal(err.status, 503);
  assert.ok(seen?.aborted);
});
