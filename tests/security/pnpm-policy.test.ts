/** LOCAL_UNIT. Verifies pnpm supply-chain safety settings in pnpm-workspace.yaml. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const text = readFileSync(`${ROOT}pnpm-workspace.yaml`, "utf8");

function scalar(key: string): string | undefined {
  const match = new RegExp(`^${key}:\\s*(.+?)\\s*(?:#.*)?$`, "m").exec(text);
  return match?.[1]?.replace(/^["']|["']$/g, "");
}

function mapBlock(key: string): Record<string, string> {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `${key}:`);
  if (start === -1) return {};
  const entries: Record<string, string> = {};
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!/^\s+/.test(line)) break;
    const match = /^\s+(?:"([^"]+)"|'([^']+)'|([^:\s]+)):\s*(.+?)\s*(?:#.*)?$/.exec(line);
    if (!match) continue;
    const name = match[1] ?? match[2] ?? match[3]!;
    entries[name] = match[4]!;
  }
  return entries;
}

describe("pnpm supply-chain policy", () => {
  it("blocks exotic sub-dependencies", () => {
    expect(scalar("blockExoticSubdeps")).toBe("true");
  });

  it("fails on unreviewed dependency build scripts", () => {
    expect(scalar("strictDepBuilds")).toBe("true");
  });

  it("keeps allowBuilds restricted to the reviewed list", () => {
    expect(mapBlock("allowBuilds")).toEqual({
      esbuild: "true",
      "@swc/core": "false",
      protobufjs: "false",
    });
  });

  it("documents offline cache blocker instead of enabling metadata-fetching checks blindly", () => {
    // pnpm 12.29.0 fails `pnpm install --offline --frozen-lockfile` when minimumReleaseAge or trustPolicy is set
    // because only 29/646 metadata-full/*.jsonl files exist locally. Enable both once metadata is cached.
    expect(scalar("minimumReleaseAge")).toBeUndefined();
    expect(scalar("trustPolicy")).toBeUndefined();
  });
});
