// Preloaded into `next start` by playwright.config.ts (NODE_OPTIONS=--import), never
// part of the app. Sends Gemini calls to the fake server and blocks every other host,
// so the app itself needs no configurable Gemini URL that could be misused in production.
const fakeGemini = process.env.E2E_GEMINI_URL;
if (!fakeGemini) throw new Error("E2E_GEMINI_URL not set");

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === "https://generativelanguage.googleapis.com") {
    if (input instanceof Request) throw new Error("e2e: expected fetch(url, init)");
    return realFetch(new URL(url.pathname + url.search, fakeGemini), init);
  }
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
  const error = new TypeError(`e2e: blocked request to ${url.hostname}`);
  error.stack = error.message; // expected for the rate limiter: keep the log short
  throw error;
};
