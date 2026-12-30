/** The hostile pretend Claude's tests again, with the built worker where they use the stand-in. Nothing in them is changed. */
import { statSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type * as StandIn from "../../../tests/integration/ai-turns/worker.ts";

vi.mock("../../../tests/integration/ai-turns/worker.ts", async (original) => (await import("./real-worker.ts")).realForHonest(await original<typeof StandIn>()));
await import("../../../tests/adversarial/ai/claude.integration.test.ts");

it("ran them with the built worker", async () => {
  const { workers } = await import("../../../tests/integration/ai-turns/worker.ts");
  const files = workers();
  expect(statSync(files.path("honest")).size).toBeGreaterThan(1_000_000);
});
