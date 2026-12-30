/** Serves a fetch handler on a loopback port. */
import { createServer, type Server } from "node:http";

export async function listen(handler: (request: Request) => Promise<Response>, port = 0): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => { if ((size += c.length) > 16_384) req.destroy(); else chunks.push(c); });
    req.on("end", () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const body = req.method === "POST" ? Buffer.concat(chunks) : null;
      handler(new Request(`http://${req.headers.host}${req.url}`, { method: req.method ?? "GET", headers, body }))
        .then(async (response) => {
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(Buffer.from(await response.arrayBuffer()));
        })
        .catch(() => { res.writeHead(500); res.end(); });
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
