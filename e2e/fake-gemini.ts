import http from "node:http";
import type { AddressInfo } from "node:net";

export type Reply = { status: number } | { answer: Record<string, unknown> } | "hang";

export interface GeminiCall {
  model: string;
  apiKey: string | undefined;
  mimeType: string;
  file: Buffer;
}

/** Local stand-in for generateContent. `reply` decides per model; `calls` records what arrived. */
export class FakeGemini {
  calls: GeminiCall[] = [];
  reply: (model: string) => Reply = () => ({ status: 500 });
  private server = http.createServer((req, res) => void this.handle(req, res));

  async start(port: number) {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject).listen(port, "127.0.0.1", resolve);
    });
    return (this.server.address() as AddressInfo).port;
  }

  async stop() {
    this.server.closeAllConnections(); // hanging calls
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const model = /^\/v1beta\/models\/([^/:]+):generateContent$/.exec(req.url ?? "")?.[1];
    if (req.method !== "POST" || !model) return void res.writeHead(404).end();

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const inline = body.contents[0].parts[1].inline_data;
    this.calls.push({
      model,
      apiKey: req.headers["x-goog-api-key"] as string | undefined,
      mimeType: inline.mime_type,
      file: Buffer.from(inline.data, "base64"),
    });

    const reply = this.reply(model);
    if (reply === "hang") return;
    res.setHeader("Content-Type", "application/json");
    if ("status" in reply) {
      res.writeHead(reply.status).end(JSON.stringify({ error: { code: reply.status, message: "overloaded" } }));
      return;
    }
    const text = JSON.stringify(reply.answer);
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }], modelVersion: model }));
  }
}
