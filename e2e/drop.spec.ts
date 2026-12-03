import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { FakeGemini, type Reply } from "./fake-gemini.ts";
import { API_KEY, FALLBACK_MODEL, GEMINI_PORT, PASSWORD, PRIMARY_MODEL } from "./config.ts";
import { makeReceipts, renderReceipts } from "./receipts.ts";

const BUSY = "KI-Dienst überlastet. Bitte in ein paar Minuten erneut versuchen.";

// A different known answer per model proves which one the shown values come from.
// Amount, VAT, date and due date all differ, and every day is a possible month.
const common = { type: "expense", document_type: "bill", status: "paid", currency: "CHF", confidence: 0.9 };
const PRIMARY_ANSWER = {
  ...common, counterparty: "Antwort Hauptmodell", description: "Schrauben", amount: 47.85,
  vat_amount: 3.59, vat_rate: 8.1, document_date: "2026-11-05", due_date: "2026-12-06",
};
const FALLBACK_ANSWER = {
  ...common, counterparty: "Antwort Ersatzmodell", description: "Flyer", amount: 1351.25,
  vat_amount: 101.25, vat_rate: 8.1, document_date: "2026-02-07", due_date: "2026-03-09",
};

const gemini = new FakeGemini();
let png: Buffer;
let pdf: Buffer;

test.beforeAll(async () => {
  await gemini.start(GEMINI_PORT);
  const receipts = makeReceipts();
  [png, pdf] = await renderReceipts([receipts[1], receipts[2]]);
});
test.afterAll(() => gemini.stop());

test.beforeEach(async ({ context }) => {
  gemini.calls = [];
  // Nothing leaves the machine: no analytics (proxied through /ingest), no other hosts.
  await context.route(
    (url) => url.hostname !== "127.0.0.1" || url.pathname.startsWith("/ingest"),
    (route) => route.abort()
  );
});

function geminiReplies(primary: Reply, fallback: Reply) {
  gemini.reply = (model) =>
    model === PRIMARY_MODEL ? primary : model === FALLBACK_MODEL ? fallback : { status: 404 };
}

const calledModels = () => gemini.calls.map((call) => call.model);
const dropZone = (page: Page) => page.getByRole("button", { name: "Rechnungen hier ablegen" });

async function unlock(page: Page, password: string) {
  // Repeated because input before React has hydrated the page is lost.
  await expect(async () => {
    await page.getByPlaceholder("Passwort eingeben").fill(password);
    await page.getByRole("button", { name: "Entsperren" }).click();
    await expect(dropZone(page)).toBeVisible({ timeout: 1000 });
  }).toPass();
}

async function upload(page: Page, kind: "png" | "pdf" = "png") {
  await page.locator('input[type="file"]').setInputFiles(
    kind === "png"
      ? { name: "beleg.png", mimeType: "image/png", buffer: png }
      : { name: "beleg.pdf", mimeType: "application/pdf", buffer: pdf }
  );
}

/** Checks the file row, the summary and the CSV against one model's answer. */
async function expectResult(
  page: Page,
  shown: { counterparty: string; rowAmount: string; money: string; date: string; csvRow: string; csvTotal: string },
  timeout = 10_000
) {
  const row = page.getByRole("listitem").filter({ hasText: "beleg." });
  await expect(row).toContainText("Erledigt", { timeout });
  await expect(row).toContainText(`${shown.counterparty} · −${shown.rowAmount} CHF`);

  const entry = page.getByRole("listitem").filter({ hasText: shown.date });
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText(shown.counterparty);
  await expect(entry).toContainText(shown.money);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const lines = (await readFile(await (await download).path(), "utf8")).split("\n");
  expect(lines[0]).toBe('﻿"Typ","Datum","Gegenpartei","Beschreibung","Betrag","Währung"');
  expect(lines[1]).toBe(shown.csvRow);
  expect(lines[2]).toBe("");
  expect(lines[4]).toBe(shown.csvTotal);
}

const PRIMARY_SHOWN = {
  counterparty: "Antwort Hauptmodell", rowAmount: "47.85", money: "47.85 CHF", date: "2026-11-05",
  csvRow: '"Ausgabe","2026-11-05","Antwort Hauptmodell","Schrauben","47.85","CHF"',
  csvTotal: '"Total Ausgaben",,,,"47.85","CHF"',
};
const FALLBACK_SHOWN = {
  counterparty: "Antwort Ersatzmodell", rowAmount: "1351.25", money: "1’351.25 CHF", date: "2026-02-07",
  csvRow: '"Ausgabe","2026-02-07","Antwort Ersatzmodell","Flyer","1351.25","CHF"',
  csvTotal: '"Total Ausgaben",,,,"1351.25","CHF"',
};

test("primary model answers: its amount and date are shown and exported", async ({ page }) => {
  geminiReplies({ answer: PRIMARY_ANSWER }, { answer: FALLBACK_ANSWER });
  await page.goto("/drop");
  await unlock(page, PASSWORD);
  const response = page.waitForResponse("**/api/extract-demo");
  await upload(page);
  await expectResult(page, PRIMARY_SHOWN);

  // VAT and due date are not shown on /drop, but the mobile app uses the same mapping.
  expect((await (await response).json()).extraction).toMatchObject({
    vat_amount: 3.59, vat_rate: 8.1, due_date: "2026-12-06",
  });
  expect(calledModels()).toEqual([PRIMARY_MODEL]);
  expect(gemini.calls[0]).toMatchObject({ apiKey: API_KEY, mimeType: "image/png" });
  expect(gemini.calls[0].file.equals(png)).toBe(true);
});

test("primary model overloaded: the fallback's amount and date are shown and exported", async ({ page }) => {
  geminiReplies({ status: 503 }, { answer: FALLBACK_ANSWER });
  await page.goto("/drop");
  await unlock(page, PASSWORD);
  await upload(page, "pdf");
  await expectResult(page, FALLBACK_SHOWN);

  expect(calledModels()).toEqual([PRIMARY_MODEL, PRIMARY_MODEL, FALLBACK_MODEL]);
  expect(gemini.calls[2]).toMatchObject({ apiKey: API_KEY, mimeType: "application/pdf" });
  expect(gemini.calls[2].file.equals(pdf)).toBe(true);
});

test("primary model hangs: the fallback answers before the browser gives up", async ({ page }) => {
  test.setTimeout(75_000); // real 25 s time limit of the primary model
  geminiReplies("hang", { answer: FALLBACK_ANSWER });
  await page.goto("/drop");
  await unlock(page, PASSWORD);
  await upload(page);
  await expectResult(page, FALLBACK_SHOWN, 45_000);
  expect(calledModels()).toEqual([PRIMARY_MODEL, FALLBACK_MODEL]);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 360, height: 740 } });

  test("all models overloaded: the German busy message is fully readable", async ({ page }) => {
    geminiReplies({ status: 503 }, { status: 503 });
    await page.goto("/drop");
    await unlock(page, PASSWORD);
    await upload(page);

    const message = page.getByText(BUSY);
    await expect(message).toBeVisible();
    await expect(page.getByText("beleg.png")).toBeInViewport({ ratio: 1 });
    await expect(message).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "beleg.png erneut versuchen" })).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await expect(page.getByText("Deine Abrechnung")).toBeHidden();
    expect(calledModels()).toEqual([PRIMARY_MODEL, PRIMARY_MODEL, FALLBACK_MODEL]);
  });
});

test("wrong password: rejected without calling the model", async ({ page }) => {
  geminiReplies({ answer: PRIMARY_ANSWER }, { answer: FALLBACK_ANSWER });
  await page.goto("/drop");
  await unlock(page, "falsch");
  await upload(page);
  await expect(page.getByText("Falsches Passwort.")).toBeVisible();
  await expect(dropZone(page)).toBeHidden();
  expect(calledModels()).toEqual([]);
});
