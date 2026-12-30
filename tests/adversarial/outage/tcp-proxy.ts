/** FAULT INJECTION. A local TCP proxy in front of a shared service, so a test can cut its own connections only. */
import { connect, createServer, type Socket } from "node:net";

export async function tcpProxy(targetPort: number) {
  const open = new Set<Socket>();
  let down = false;
  const server = createServer((near) => {
    if (down) return void near.destroy();
    const far = connect(targetPort, "127.0.0.1");
    for (const [socket, other] of [[near, far], [far, near]] as const) {
      open.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => { open.delete(socket); other.destroy(); });
    }
    near.pipe(far).pipe(near);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const cut = () => { down = true; for (const socket of open) socket.destroy(); };
  return {
    port: (server.address() as { port: number }).port,
    cut,
    restore: () => { down = false; },
    close: () => new Promise<void>((done) => { cut(); server.close(() => done()); }),
  };
}
