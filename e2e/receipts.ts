import { chromium } from "@playwright/test";

/**
 * Synthetic Swiss receipts (invented shops), rendered at run time so that their dates
 * never get too old for the prompt. Every day is <= 12: a day/month swap gives a valid
 * but wrong date instead of an obvious error.
 */
export interface Receipt {
  fileName: string;
  mimeType: "image/png" | "application/pdf";
  html: string;
  expected: { amount: number; document_date: string; currency: string; vat_amount: number; vat_rate: number };
}

/** The most recent past occurrence of this day and month, printed the Swiss way and as ISO. */
function pastDate(day: number, month: number, today = new Date()) {
  const thisYear = today.getFullYear();
  const isPast = new Date(thisYear, month - 1, day + 1) <= today;
  const year = isPast ? thisYear : thisYear - 1;
  const dd = String(day).padStart(2, "0");
  const mm = String(month).padStart(2, "0");
  return { long: `${dd}.${mm}.${year}`, short: `${dd}.${mm}.${year % 100}`, iso: `${year}-${mm}-${dd}` };
}

const page = (css: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><style>
    body { margin: 0; padding: 24px; background: #fff; color: #111; font: 18px/1.5 monospace; }
    h1 { font-size: 22px; text-align: center; margin: 0; } p { margin: 12px 0; text-align: center; }
    table { width: 100%; border-collapse: collapse; } td:last-child { text-align: right; }
    .total td { font-size: 24px; font-weight: bold; border-top: 2px solid; } ${css}
  </style>${body}`;

const rows = (items: [string, string][], total: [string, string]) =>
  `<table>${items.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join("")}
   <tr class="total"><td>${total[0]}</td><td>${total[1]}</td></tr></table>`;

export function makeReceipts(): Receipt[] {
  const bakery = pastDate(3, 4);
  const hardware = pastDate(5, 11);
  const invoice = pastDate(7, 2);
  const faded = pastDate(9, 8);
  return [
    {
      fileName: "baeckerei.png",
      mimeType: "image/png",
      html: page("", `<h1>Bäckerei Musterkorn</h1><p>Beispielgasse 1, 9999 Testikon<br>${bakery.long} 08:12</p>
        ${rows([["2 Zopf", "13.00"], ["3 Nussgipfel", "10.45"]], ["TOTAL CHF", "23.45"])}
        <p>MwSt 2.6% inkl. auf 23.45: 0.59<br>Bezahlt: TWINT</p>`),
      expected: { amount: 23.45, document_date: bakery.iso, currency: "CHF", vat_amount: 0.59, vat_rate: 2.6 },
    },
    {
      fileName: "rundung-5-rappen.png",
      mimeType: "image/png",
      html: page("", `<h1>Eisenwaren Beispiel AG</h1><p>Datum: ${hardware.long}</p>
        ${rows([["Schrauben", "12.97"], ["Bohrer-Set", "34.90"], ["Zwischentotal", "47.87"], ["Rundung", "-0.02"]], ["Total CHF", "47.85"])}
        ${rows([["Bar CHF", "50.00"]], ["Rückgeld", "2.15"])}
        <p>inkl. 8.1% MwSt CHF 3.59</p>`),
      expected: { amount: 47.85, document_date: hardware.iso, currency: "CHF", vat_amount: 3.59, vat_rate: 8.1 },
    },
    {
      fileName: "rechnung.pdf",
      mimeType: "application/pdf",
      html: page("h1 { text-align: left }", `<h1>Musterdesign GmbH</h1><p>Rechnung RE-1007 an Testkunde AG<br>
        Rechnungsdatum: ${invoice.long}<br>Zahlbar innert 30 Tagen</p>
        ${rows([["Gestaltung Flyer", "CHF 1'250.00"], ["MwSt 8.1%", "CHF 101.25"]], ["Rechnungsbetrag", "CHF 1'351.25"])}`),
      expected: { amount: 1351.25, document_date: invoice.iso, currency: "CHF", vat_amount: 101.25, vat_rate: 8.1 },
    },
    {
      fileName: "verblasst.png",
      mimeType: "image/png",
      html: page(
        "body { background: #e9e4d8; } main { color: #8d877c; transform: rotate(-4deg); filter: blur(0.9px); padding: 24px 0; }",
        `<main><h1>Papeterie Exempel</h1><p>${faded.short} 17:46 Kasse 2</p>
        ${rows([["Druckerpapier", "41.20"], ["Ordner 5x", "44.95"]], ["TOTAL CHF", "86.15"])}
        <p>MwSt 8.1% 6.46<br>Karte</p></main>`
      ),
      expected: { amount: 86.15, document_date: faded.iso, currency: "CHF", vat_amount: 6.46, vat_rate: 8.1 },
    },
  ];
}

export async function renderReceipts(receipts: Receipt[]): Promise<Buffer[]> {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage({ viewport: { width: 480, height: 400 }, deviceScaleFactor: 2 });
    const files: Buffer[] = [];
    for (const receipt of receipts) {
      await tab.setContent(receipt.html);
      files.push(
        receipt.mimeType === "application/pdf"
          ? await tab.pdf({ format: "A5" })
          : await tab.screenshot({ fullPage: true })
      );
    }
    return files;
  } finally {
    await browser.close();
  }
}
