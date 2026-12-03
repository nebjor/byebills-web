// Opt-in check against the REAL Gemini API (`npm run e2e:live`). Costs money, not part of CI.
// Reads GOOGLE_GEMINI_API_KEY (and optionally GEMINI_MODEL / GEMINI_FALLBACK_MODEL) from
// the environment or .env.local and never prints the key.
import { DEFAULT_FALLBACK_MODEL, DEFAULT_MODEL } from "../src/server/extraction/llm/gemini-request.ts";
import { GeminiProvider } from "../src/server/extraction/llm/gemini.ts";
import { makeReceipts, renderReceipts } from "./receipts.ts";

async function main() {
  const apiKey = process.env.GOOGLE_GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error("GOOGLE_GEMINI_API_KEY is not set (environment or .env.local)");
  const models = {
    primary: process.env.GEMINI_MODEL || DEFAULT_MODEL,
    fallback: process.env.GEMINI_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL,
  };

  const receipts = makeReceipts();
  const files = await renderReceipts(receipts);
  const table: Record<string, string>[] = [];
  let calls = 0;
  let failures = 0;

  for (const [role, model] of Object.entries(models)) {
    // The same model as its own fallback: no other model can answer in its place.
    const provider = new GeminiProvider(apiKey, model, model, {
      fetch: (input, init) => {
        calls++;
        return fetch(input, init);
      },
    });
    for (const [i, { fileName, mimeType, expected }] of receipts.entries()) {
      const row: Record<string, string> = { role, model, receipt: fileName };
      table.push(row);
      try {
        const { data, raw } = await provider.extractInvoice(files[i].toString("base64"), mimeType);
        row.model = String(raw.modelVersion ?? model);
        let ok = true;
        for (const field of ["amount", "document_date", "currency", "vat_amount", "vat_rate"] as const) {
          const match = data[field] === expected[field];
          row[field] = match ? `${data[field]}` : `${data[field]} (expected ${expected[field]})`;
          ok &&= match;
        }
        row.result = ok ? "ok" : "WRONG";
        if (!ok) failures++;
      } catch (err) {
        failures++;
        row.result = `ERROR ${String(err).replaceAll(apiKey, "[redacted]").slice(0, 80)}`;
      }
    }
  }

  console.table(table);
  console.log(`${table.length - failures} of ${table.length} correct, ${calls} Gemini API calls`);
  if (failures) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
