import { describe, expect, it } from "vitest";
import { createSteady, STEADY } from "../../src/level/index.ts";

const at = () => {
  let now = 1_000_000;
  const model = createSteady(() => now);
  return { model, pass: (ms: number) => { now += ms; }, fall: () => { for (let i = 0; i < STEADY.failures; i++) model.failed(); } };
};

describe("the wait before the model is asked again", () => {
  it("goes down only at the third failure within two minutes", () => {
    const { model, pass } = at();
    model.failed();
    model.failed();
    pass(STEADY.withinMs);
    model.failed();
    expect(model.mayAsk()).toBe(true);
    model.failed();
    model.failed();
    expect(model.mayAsk()).toBe(false);
  });

  it("lets one question try after a minute, and comes up only when it works", () => {
    const { model, pass, fall } = at();
    fall();
    pass(STEADY.waitMs - 1);
    expect(model.mayAsk()).toBe(false);
    // A late answer to an older question says nothing about now.
    model.worked();
    expect(model.mayAsk()).toBe(false);
    pass(1);
    expect(model.mayAsk()).toBe(true);
    expect(model.mayAsk()).toBe(false);
    model.failed();
    expect(model.mayAsk()).toBe(false);
    pass(STEADY.waitMs);
    expect(model.mayAsk()).toBe(true);
    model.worked();
    expect([model.mayAsk(), model.mayAsk()]).toEqual([true, true]);
  });

  it("gives up a try that never reports", () => {
    const { model, pass, fall } = at();
    fall();
    pass(STEADY.waitMs);
    expect(model.mayAsk()).toBe(true);
    pass(STEADY.waitMs);
    expect(model.mayAsk()).toBe(true);
  });

  it("doubles the wait for a second fall within ten minutes, up to ten minutes, and starts over later", () => {
    const { model, pass, fall } = at();
    const upAfter = (ms: number) => {
      fall();
      pass(ms - 1);
      expect(model.mayAsk()).toBe(false);
      pass(1);
      expect(model.mayAsk()).toBe(true);
      model.worked();
    };
    for (const wait of [60_000, 120_000, 240_000, 480_000, 600_000]) upAfter(wait);
    pass(STEADY.againMs);
    upAfter(60_000);
  });
});
