/**
 * FAULT INJECTION. A local HTTP server that stands in for an outside service and misbehaves on request.
 * It is not a network, a provider or evidence of one.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type Fault =
  /** Never answers, and never handles the request: a timeout before acceptance. */
  | "hang"
  /** Handles the request, then never answers: a timeout after acceptance. */
  | "hang-after"
  /** Handles the request, then drops the connection. */
  | "reset-after"
  | "429" | "500" | "garbage" | "huge" | "empty";

export const HUGE = "x".repeat(8 * 1024 * 1024);

export interface Answer { status: number; body: string }

export async function faultServer(handle: (req: IncomingMessage, body: string) => Promise<Answer>, pick: (req: IncomingMessage, body: string) => Fault | undefined) {
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const fault = pick(req, body);
    const send = (status: number, text: string) => { res.writeHead(status, { "content-type": "application/json" }); res.end(text); };
    if (fault === "hang") return;
    if (fault === "429") return send(429, '{"error":"FAULT INJECTION rate limit"}');
    if (fault === "500") return send(500, '{"error":"FAULT INJECTION server error"}');
    if (fault === "garbage") return send(200, "<html>FAULT INJECTION not json");
    if (fault === "huge") return send(200, `{"junk":"${HUGE}`);
    const answer = await handle(req, body);
    if (fault === "hang-after") return;
    if (fault === "reset-after") return void req.socket.destroy();
    send(answer.status, answer.body);
  };
  const server = createServer((req, res) => void serve(req, res).catch(() => req.socket.destroy()));
  await new Promise<void>((done) => server.listen(0, "localhost", done));
  const { port } = server.address() as { port: number };
  return {
    url: `http://localhost:${port}`,
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}
