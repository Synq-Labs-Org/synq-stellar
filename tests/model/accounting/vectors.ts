// Writes the replay vectors: `tsx tests/model/accounting/vectors.ts [out.json [scale]]`. They are replayed on the
// released vault WASM by contracts/tests/tests/accounting_replay.rs, which compares every step.
//
// Where the model (which follows the written spec) and the vault are known to differ, the step is written as a
// refusal named `disagrees:<what>` and not applied, so the replay asserts the difference and counts it.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BPS, MIN_SHARES, apply, ceilDiv, claim, earmarked, locked, nav, newState, type Config, type Op, type State } from "./model.ts";
import { runSequence } from "./generate.ts";

export const PATH = fileURLToPath(new URL("./vectors.json", import.meta.url));

function disagreement(before: State, op: Op, after: State, amount: bigint): string | undefined {
  if (op.op === "execute_redeem" && amount === 0n) return "zero-payout"; // the vault refuses to burn for nothing
  if ((op.op === "exit" || op.op === "unwind_for_exit") && amount === 0n) return "zero-proceeds-sale";
  if (op.op === "deposit_from" && before.intents[op.intent]!.expiresAt === before.now) return "intent-expiry-second";
  if (op.op === "enter") { // the vault reserves floor(total locked shares), the model the sum of per-request floors
    const all = after.shares.reduce((a, _, m) => a + locked(after, m), 0n);
    const assets = nav(after) > 0n ? nav(after) : 0n;
    const reserved = after.totalShares > 0n ? (all * assets) / after.totalShares : 0n;
    if (after.idle < ceilDiv(assets * after.cfg.minLiquidBps, BPS) + reserved) return "reserve-rounding";
  }
  return undefined;
}

const text = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x))) as unknown;
const LIMIT = 10n ** 30n; // beyond this the vectors would test i128 overflow, not accounting

interface Step { op: string; ok: boolean }
interface Vector { seed: number; config: Config; steps: Step[] }

function vector(seed: number, override: Partial<Config>, length = 60): Vector | undefined {
  const { cfg, ops } = runSequence(seed, length, [], override);
  return record(seed, cfg, ops);
}

function record(seed: number, cfg: Config, ops: Op[]): Vector | undefined {
  let s = newState(cfg);
  const steps: unknown[] = [];
  let tooLarge = false;
  const step = (op: Op) => {
    const { state, result } = apply(s, op);
    // The fixture venue does not enforce `max_exit` on an agent exit, as a real venue would.
    if (!result.ok && op.op === "exit" && result.error === "Illiquid") return;
    // Interest and market operations are not vault calls; a refused one has nothing to replay.
    if (!result.ok && (op.op === "interest" || op.op === "donate")) return;
    const known = result.ok ? disagreement(s, op, state, result.value) : undefined;
    if (!result.ok || known !== undefined) {
      steps.push({ ...op, ok: false, error: known === undefined ? (result as { error: string }).error : `disagrees:${known}` });
      return;
    }
    s = state;
    if (s.positions.some((p) => p.num > LIMIT || p.receipts > LIMIT) || nav(s) > LIMIT) tooLarge = true;
    steps.push({ ...op, ok: true, value: result.value, after: {
      now: s.now, idle: s.idle, nav: nav(s), totalShares: s.totalShares, earmarked: earmarked(s), shares: s.shares,
      wallets: s.wallets, receipts: s.positions.map((p) => p.receipts), prices: s.positions.map((p) => p.num),
      claims: s.shares.map((n) => claim(s, n)),
    } });
  };
  for (const op of ops) step(op);

  // Everyone leaves: stale requests are cancelled by someone else, then each member redeems everything.
  if (s.paused) step({ op: "pause", paused: false });
  for (let pos = 0; pos < cfg.positions; pos++) step({ op: "venue", pos, slipBps: 0n, liquidBps: BPS });
  step({ op: "advance", seconds: 31n * 86_400n });
  for (const [id, r] of [...s.requests]) step({ op: "cancel_redeem", caller: (r.member + 1) % cfg.members, id });
  for (let member = 0; member < cfg.members; member++) {
    if (s.shares[member] === 0n) continue;
    const id = s.nextRequest;
    step({ op: "request_redeem", member, shares: s.shares[member]!, minOut: 0n, ttl: 100n });
    for (let pos = 0; pos < cfg.positions; pos++) step({ op: "unwind_for_exit", member, id, pos });
    step({ op: "execute_redeem", id });
  }
  return tooLarge ? undefined : text({ seed, config: cfg, steps }) as Vector;
}

/** Three hand-written sequences (negative seeds) that reach the differences random sequences rarely or never do. */
function boundaries(): Vector[] {
  const cfg: Config = { members: 3, founders: 3, positions: 2, devBps: 100n, minFirstDeposit: MIN_SHARES, minLiquidBps: 0n,
    maxExposureBps: BPS, maxDebt: 0n, repayMarginBps: 10n };
  const dep = (member: number, amount: bigint): Op => ({ op: "deposit", member, amount, minShares: 1n });
  const req = (member: number, shares: bigint): Op => ({ op: "request_redeem", member, shares, minOut: 0n, ttl: 1000n });

  const expiry: Op[] = [dep(0, 100_000n),
    { op: "register_intent", member: 1, maxAmount: 100_000n, minShares: MIN_SHARES, ttl: 100n },
    { op: "advance", seconds: 100n }, { op: "deposit_from", intent: 0, amount: 20_000n }];

  // Two requests whose claims each round down: their floors add to one atom less than the floor of the total.
  const reserve: Op[] = [dep(0, 30_000n), { op: "enter", pos: 0, amount: 30_000n }, { op: "price", pos: 0, bps: 11_000n },
    dep(1, 60_000n)];
  let s = newState(cfg);
  for (const op of reserve) s = apply(s, op).state;
  let shares = MIN_SHARES;
  while (claim(s, 2n * shares) === 2n * claim(s, shares)) shares += 1n;
  reserve.push(req(0, shares), req(0, shares), { op: "enter", pos: 1, amount: s.idle - 2n * claim(s, shares) });

  // A venue that can pay two receipt atoms, worth less than one base atom.
  const nothing: Op[] = [dep(0, 20_000n), { op: "enter", pos: 0, amount: 20_000n }, { op: "price", pos: 0, bps: 3_333n },
    req(0, 20_000n), { op: "venue", pos: 0, slipBps: 0n, liquidBps: 1n }, { op: "unwind_for_exit", member: 0, id: 1, pos: 0 }];

  return [expiry, reserve, nothing].map((ops, i) => record(-1 - i, cfg, ops)!);
}

const hasUnwind = (v: Vector) => v.steps.some((x) => x.op === "unwind_for_exit" && x.ok);

/** `scale` multiplies the number of sequences; the committed file uses 1. */
export function vectors(scale = 1) {
  const out: Vector[] = [];
  const used = new Set<number>();
  const take = (count: number, founders: number, unwinds = false) => {
    for (let seed = 1, found = 0; found < count; seed++) {
      if (seed > 1_000_000) throw new Error("too few replayable sequences");
      if (unwinds && used.has(seed)) continue;
      // No debt: replaying borrowing needs a pool with debt, which this replay does not have.
      const v = vector(seed, { founders, members: founders, minFirstDeposit: MIN_SHARES, maxDebt: 0n });
      if (v === undefined || (unwinds && !hasUnwind(v))) continue;
      out.push(v);
      found++;
      used.add(seed);
    }
  };
  take(200 * scale, 3);
  take(40 * scale, 1);
  take(60 * scale, 3, true);
  return [...out, ...boundaries()];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const all = vectors(Number(process.argv[3] ?? 1));
  writeFileSync(process.argv[2] ?? PATH, `[\n${all.map((v) => JSON.stringify(v)).join(",\n")}\n]\n`);
  console.log(`${all.length} sequences written`);
}
