// LOCAL_UNIT: P11-T06.
import { execFileSync } from "node:child_process";
import { contentHash, sha256Hex } from "@sync-stellar/kernel";
import { describe, expect, it } from "vitest";
import { optimise, replay, serializeRequest } from "../src/index.ts";
import { request } from "./fixtures.ts";

describe("P11-T06 replay", () => {
  const r = request();
  const bytes = serializeRequest(r);
  const plan = optimise(r);

  it("reproduces ranked candidates from stored bytes", () => {
    expect(sha256Hex(bytes)).toBe(plan.inputHash);
    expect(replay(bytes)).toEqual({ plan, planHash: contentHash(plan) });
  });

  it("reproduces them in a separate process", () => {
    const out = execFileSync(process.execPath, ["--import", "tsx", new URL("./replay-child.ts", import.meta.url).pathname], {
      input: bytes, encoding: "utf8",
    });
    expect(out).toBe(contentHash(plan));
  });

  it("refuses another solver version or altered bytes", () => {
    expect(() => replay(bytes.replace("optimizer-v2", "optimizer-v1"))).toThrow("SOLVER_VERSION_MISMATCH");
    expect(() => replay(` ${bytes}`)).toThrow("REPLAY_INPUT_MISMATCH");
  });
});
