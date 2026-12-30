/**
 * What a priced deposit would have risked and refused over real XLM/USD moves. Public exchange candles, no key.
 * Not part of the tests and not evidence about testnet feeds: the two on-chain sources are emulated from one series.
 *
 *   node packages/capital/scripts/price-study.mjs <candles.json>   # fetches 90 days into the file if it is missing
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const file = process.argv[2];
if (!file) throw new Error("usage: price-study.mjs <candles.json>");
if (!existsSync(file)) {
  const end = Math.floor(Date.now() / 1000 / 300) * 300;
  const page = 300 * 300;
  const all = new Map();
  for (let from = end - 90 * 86_400; from < end; from += page) {
    const iso = (s) => new Date(s * 1000).toISOString();
    const url = `https://api.exchange.coinbase.com/products/XLM-USD/candles?granularity=300&start=${iso(from)}&end=${iso(Math.min(end, from + page - 300))}`;
    const res = await fetch(url, { headers: { "User-Agent": "price-study" } });
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    for (const row of await res.json()) all.set(row[0], row);
    await new Promise((r) => setTimeout(r, 250));
  }
  writeFileSync(file, JSON.stringify([...all.values()].sort((a, b) => a[0] - b[0])));
}
const rows = JSON.parse(readFileSync(file, "utf8"));
const close = new Map(rows.map((c) => [c[0], c[4]]));
const times = rows.map((c) => c[0]).filter((t) => close.has(t - 14_400) && close.has(t - 600));
const DIVERGE = 0.02;

/** Chainlink emulations: the answer (price) it holds at time t. */
const deviation = new Map();
const lagged = new Map();
let held = null;
for (const c of rows) {
  if (!held || Math.abs(c[4] / held.p - 1) >= 0.005 || c[0] - held.at >= 14_400) held = { p: c[4], at: c[0] };
  deviation.set(c[0], held.p);
  lagged.set(c[0] + 600, held.p);
}
let seed = 1;
const random = () => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647);
const scheduled = new Map();
let next = 0, last = null;
for (const c of rows) {
  if (c[0] >= next) { last = c[4]; next = c[0] + 300 * (1 + Math.floor(random() * 48)); }
  scheduled.set(c[0], last);
}

/** Excess of the true price over the band, per unit of value entering: what a member already in can lose. */
function excess(truth, r, c, h) {
  if (Math.abs(r - c) / Math.min(r, c) > DIVERGE) return null;
  const lo = Math.min(r, c) * (1 - h), hi = Math.max(r, c) * (1 + h);
  return Math.max(truth / hi - 1, lo / truth - 1, 0);
}

console.log(`candles ${rows.length}, from ${new Date(rows[0][0] * 1000).toISOString()} to ${new Date(rows.at(-1)[0] * 1000).toISOString()}`);
const pct = (n, d) => `${((100 * n) / d).toFixed(3)}%`;
const bps = (x) => `${(x * 1e4).toFixed(0)} bps`;
for (const [name, chainlink] of [["chainlink by 0.5% deviation, instant", deviation], ["chainlink by 0.5% deviation, 10 min late", lagged], ["chainlink on a blind schedule up to 4 h", scheduled]]) {
  for (const h of [0.02, 0.03, 0.05]) {
    let n = 0, refused = 0, open = 0, sum = 0, worst = 0, at = 0;
    for (const t of times) {
      for (const age of [0, 300, 600]) {
        const r = close.get(t - age), c = chainlink.get(t), truth = close.get(t);
        if (r === undefined || c === undefined) continue;
        n++;
        const e = excess(truth, r, c, h);
        if (e === null) { refused++; continue; }
        if (e > 0) { open++; sum += e; if (e > worst) { worst = e; at = t; } }
      }
    }
    console.log(`${name} | haircut ${h * 100}%: refused ${pct(refused, n)}, exploitable ${pct(open, n - refused)}, mean ${bps(open ? sum / open : 0)}, largest ${bps(worst)} (${new Date(at * 1000).toISOString()})`);
  }
}
// For contrast: one source alone, chosen by the attacker among the last 4 hours, no haircut and 2%.
for (const h of [0, 0.02]) {
  let worst = 0, open = 0;
  for (const t of times) {
    let e = 0;
    for (let age = 0; age <= 14_400; age += 300) {
      const p = close.get(t - age);
      if (p !== undefined) e = Math.max(e, close.get(t) / (p * (1 + h)) - 1, (p * (1 - h)) / close.get(t) - 1);
    }
    if (e > 0) open++;
    worst = Math.max(worst, e);
  }
  console.log(`one 4 h old source alone, haircut ${h * 100}%: exploitable ${pct(open, times.length)}, largest ${bps(worst)}`);
}
// Does waiting before the proportional exit take the gain away? Entry only at exploitable moments (haircut 2%, blind
// schedule, Reflector 600 s old or less); gain per unit entering, valued when leaving.
for (const wait of [0, 3_600, 86_400]) {
  let n = 0, sum = 0, lossCases = 0, worst = 0;
  for (const t of times) {
    const later = close.get(t + wait);
    if (later === undefined) continue;
    for (const age of [0, 300, 600]) {
      const r = close.get(t - age), c = scheduled.get(t);
      if (r === undefined || Math.abs(r - c) / Math.min(r, c) > DIVERGE) continue;
      const lo = Math.min(r, c) * 0.98, hi = Math.max(r, c) * 1.02;
      // USDC in while XLM is under-priced, or XLM in while it is over-priced; each valued in what was brought.
      const gain = close.get(t) > hi ? later / hi - 1 : close.get(t) < lo ? lo / later - 1 : null;
      if (gain === null) continue;
      n++; sum += gain; if (gain < 0) lossCases++; worst = Math.max(worst, gain);
    }
  }
  console.log(`exit after ${wait / 3600} h: ${n} entries, mean gain ${bps(sum / n)}, losing ${pct(lossCases, n)}, largest ${bps(worst)}`);
}
