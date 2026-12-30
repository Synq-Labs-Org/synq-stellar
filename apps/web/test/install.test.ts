/** Which way Sync can be put on this device. */
import { describe, expect, it } from "vitest";
import { installWay } from "../src/lib/install.ts";

const on = { standalone: false, agent: "Mozilla/5.0 (Linux; Android 15) Chrome/140", touches: 5, offered: false };

describe("adding to a phone", () => {
  it.each([
    ["prompt", { ...on, offered: true }],
    ["iphone", { ...on, agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)" }],
    ["iphone", { ...on, agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }],
    ["none", { ...on, agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", touches: 0 }],
    ["installed", { ...on, standalone: true, offered: true }],
    ["none", on],
  ] as const)("is %s", (way, given) => {
    expect(installWay(given)).toBe(way);
  });
});
