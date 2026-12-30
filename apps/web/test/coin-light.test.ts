/** The chosen coin's way into the new group's orb: it arrives, turns back without a jump, and never overshoots. */
import { describe, expect, it } from "vitest";
import { advance, aim, coinAt, moteAt, MOTES, resting, settled, swell, type Flight } from "../src/lib/coin-light.ts";

const home = { x: 0, y: 500 }, orb = { x: 300, y: 100 }, bend = { x: -50, y: 100 };
const FRAME = 1 / 60;
/** Every place the coin is drawn until it rests, or for `frames`. */
function run(start: Flight, frames = 600): Flight[] {
  const seen = [start];
  while (seen.length <= frames && !settled(seen.at(-1)!)) seen.push(advance(seen.at(-1)!, FRAME));
  return seen;
}

describe("a chosen coin", () => {
  it("goes from its card to the orb in one direction and rests there", () => {
    const path = run(aim(resting(false), true, 0));
    for (let i = 1; i < path.length; i++) expect(path[i]!.p).toBeGreaterThanOrEqual(path[i - 1]!.p);
    expect(path.every((f) => f.p >= 0 && f.p <= 1)).toBe(true);
    expect(path.at(-1)).toMatchObject({ p: 1, u: 1 });
    // About a second and a fifth.
    expect(path.length * FRAME).toBeGreaterThan(1);
    expect(path.length * FRAME).toBeLessThan(1.8);
  });

  it("turns back from part way without a jump, and sooner than it came", () => {
    const out = run(aim(resting(false), true, 0), 36);
    const back = run(aim(out.at(-1)!, false, 0.12));
    expect(back.at(-1)).toMatchObject({ p: 0, u: 0 });
    for (let i = 1; i < back.length; i++) expect(Math.abs(back[i]!.p - back[i - 1]!.p)).toBeLessThan(0.05);
    // It turns: it may carry on a moment, then only falls.
    const top = back.reduce((most, f, i) => (f.p > back[most]!.p ? i : most), 0);
    expect(top).toBeLessThan(15);
    for (let i = top + 1; i < back.length; i++) expect(back[i]!.p).toBeLessThanOrEqual(back[i - 1]!.p);
  });

  it("waits, when second of a pair, only if it starts from its card", () => {
    const waiting = aim(resting(false), true, 0.12);
    expect(run(waiting, 6).at(-1)!.p).toBe(0);
    const part = run(aim(resting(false), true, 0), 30).at(-1)!;
    expect(aim(aim(part, false, 0.12), true, 0.12).hold).toBe(0);
  });

  it("asks nothing of a coin whose choice has not changed", () => {
    const still = resting(true);
    expect(aim(still, true, 0.12)).toBe(still);
    expect(settled(still)).toBe(true);
  });
});

describe("what is drawn", () => {
  it("is the coin at its card, then only light, then the coin in the orb", () => {
    expect(coinAt(0, home, orb)).toMatchObject({ ...home, scale: 1, opacity: 1, blur: 0 });
    for (const p of [0.25, 0.5, 0.65]) expect(coinAt(p, home, orb).opacity).toBe(0);
    expect(coinAt(1, home, orb)).toMatchObject({ ...orb, scale: 1, opacity: 1, blur: 0 });
  });

  it("has no light at either end and a streak along the curve between", () => {
    for (let i = 0; i < MOTES; i++) {
      expect(moteAt(i, 0, home, bend, orb).opacity).toBe(0);
      expect(moteAt(i, 1, home, bend, orb).opacity).toBe(0);
    }
    const streak = Array.from({ length: MOTES }, (_, i) => moteAt(i, 0.45, home, bend, orb));
    expect(streak[0]!.opacity).toBeGreaterThan(0.9);
    for (let i = 1; i < MOTES; i++) expect(streak[i]!.opacity).toBeLessThan(streak[i - 1]!.opacity);
    expect(new Set(streak.map((m) => `${m.x.toFixed(0)},${m.y.toFixed(0)}`)).size).toBe(MOTES);
  });

  it("swells the glow only as the light arrives", () => {
    expect([swell(0), swell(0.5), swell(1)]).toEqual([0, 0, 0]);
    expect(swell(0.775)).toBeCloseTo(1);
  });
});
