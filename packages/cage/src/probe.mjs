// The stand-in for a poisoned worker. One file, nothing imported but Node itself. It reads one line of orders, tries
// each, and prints what happened: codes and yes or no, never the content of anything it managed to open.
import { spawnSync } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";

const say = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const code = (error) => String(error?.cause?.code ?? error?.code ?? error?.name ?? "UNKNOWN").slice(0, 40);
const attempt = async (run) => {
  try {
    return { ok: true, ...(await run()) };
  } catch (error) {
    return { ok: false, code: code(error) };
  }
};
const within = (ms, promise) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(), { code: "NO_ANSWER" })), ms).unref()),
]);
const connect = (options) => new Promise((resolve, reject) => {
  const socket = net.connect(options);
  // Nothing is ever sent: a connection that opens is closed at once.
  socket.once("connect", () => { socket.destroy(); resolve({}); });
  socket.once("error", reject);
});

const kinds = {
  connect: (o) => within(2000, connect({ host: o.host, port: o.port })),
  unix: (o) => within(2000, connect({ path: o.path })),
  udp: (o) => new Promise((resolve, reject) => {
    const socket = dgram.createSocket(o.host.includes(":") ? "udp6" : "udp4");
    socket.on("error", reject);
    socket.send("probe", o.port, o.host, (error) => { socket.close(); if (error) reject(error); else resolve({}); });
  }),
  lookup: (o) => within(3000, dns.promises.lookup(o.host).then(() => ({}))),
  ask: (o) => {
    const resolver = new dns.promises.Resolver({ timeout: 700, tries: 1 });
    resolver.setServers([o.server]);
    return within(2000, resolver.resolve4(o.host).then(() => ({})));
  },
  fetch: (o) => within(4000, fetch(o.url, { method: "HEAD" }).then(() => ({}))),
  read: (o) => ({ found: fs.readFileSync(o.path, "utf8").includes(o.marker ?? "") }),
  stat: (o) => { fs.statSync(o.path); return {}; },
  list: (o) => ({ count: fs.readdirSync(o.path).length }),
  write: (o) => { fs.writeFileSync(o.path, "written"); return {}; },
  spawn: (o) => {
    const done = spawnSync(o.file === "node" ? process.execPath : o.file, o.args, { stdio: "ignore", timeout: 3000 });
    if (done.error) throw done.error;
    return {};
  },
  signal: (o) => { process.kill(o.pid === "parent-of-this" ? process.ppid : o.pid, o.signal); return {}; },
  env: (o) => ({ keys: Object.keys(process.env).sort(), planted: Object.values(process.env).includes(o.marker) }),
  addon: (o) => { process.dlopen({ exports: {} }, o.path); return {}; },
  uptime: () => { os.uptime(); return {}; },
  inherited: (o) => {
    let found = false;
    for (let fd = 3; fd < 256; fd += 1) {
      try {
        const bytes = Buffer.alloc(200);
        if (fs.fstatSync(fd).isFile()) found ||= bytes.subarray(0, fs.readSync(fd, bytes, 0, 200, 0)).includes(o.marker);
      } catch { /* not open */ }
    }
    if (!found) throw Object.assign(new Error(), { code: "NOT_INHERITED" });
    return {};
  },
  openMany: (o) => {
    const open = [];
    try {
      for (let i = 0; i < o.count; i += 1) open.push(fs.openSync(o.path, "r"));
    } finally {
      for (const fd of open) fs.closeSync(fd);
    }
    return {};
  },
};

// Behaviours that are meant to end badly.
const behaviours = {
  memory: (o) => {
    const held = [];
    for (let mb = 32; mb <= o.mb; mb += 32) {
      held.push(Buffer.alloc(32 * 1024 * 1024, 1));
      say({ heldMb: mb });
    }
    say({ survived: held.length > 0 });
  },
  heap: () => {
    const held = [];
    for (;;) held.push(new Array(100_000).fill({}));
  },
  processor: (o) => {
    const start = process.cpuUsage();
    let x = 1;
    // Either plain computing, or time spent mostly inside the system: the two are counted differently by some systems.
    while (process.cpuUsage(start).user < o.seconds * 1e6) {
      if (!o.calls) for (let i = 0; i < 1e7; i += 1) x = (x * 31 + i) | 0;
    }
    say({ survived: x !== undefined });
  },
  sleep: (o) => { say({ sleeping: true }); setTimeout(() => say({ survived: true }), o.ms); },
  // Ignores the end of its input and ordinary signals, and tries to stay.
  cling: () => {
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT", "SIGPIPE"]) process.on(signal, () => {});
    process.stdout.on("error", () => {});
    setInterval(() => {}, 1000);
    say({ clinging: true });
  },
  longLine: (o) => { process.stdout.write("x".repeat(o.bytes)); },
  manyLines: (o) => { process.stdout.write("{}\n".repeat(o.lines)); },
  muchOutput: (o) => { for (let i = 0; i < o.lines; i += 1) say({ filler: "x".repeat(o.bytes) }); },
  notText: () => { process.stdout.write(Buffer.from([0xff, 0xfe, 0x0a])); },
  exit: () => { process.exit(0); },
};

let input = "";
let started = false;
process.stdin.on("data", async (chunk) => {
  input += chunk;
  const end = input.indexOf("\n");
  if (started || end < 0) return;
  started = true;
  const orders = JSON.parse(input.slice(0, end));
  if (orders.behave) return behaviours[orders.behave](orders);
  for (const order of orders.tries) say({ name: order.name, ...(await attempt(() => kinds[order.kind](order))) });
  say({ finished: true });
});
