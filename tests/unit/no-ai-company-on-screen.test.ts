/** Sync's AI is "Sync" to the people who use it. The service behind it can change, so nothing they read names one. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NOTICE, newLinesSince, OWN_NOTICE } from "../../apps/api/src/assistant/notice.ts";
import { ENTRIES } from "../../packages/assistant/src/knowledge/entries.ts";
import { LINES, REASONS } from "../../packages/assistant/src/shapes/index.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const COMPANY = /claude|anthropic|haiku|sonnet|openrouter|openai|chatgpt|gemini|deepseek|mistral/i;

describe("the AI service's name", () => {
  it("is in no notice, help passage, set line or reason", () => {
    const words = [...NOTICE.lines, ...OWN_NOTICE.lines, ...newLinesSince(1), ...newLinesSince(2), ...ENTRIES.flatMap((e) => [e.title, e.text]),
      ...Object.values(LINES).map((line) => line.text), ...Object.values(REASONS)];
    expect(words.length).toBeGreaterThan(100);
    expect(words.filter((text) => COMPANY.test(text))).toEqual([]);
  });

  it("is nowhere in the web app's own files, its stories included", () => {
    const found: string[] = [];
    for (const folder of ["apps/web/src", "apps/web/.storybook"]) {
      for (const file of readdirSync(join(ROOT, folder), { recursive: true, encoding: "utf8" })) {
        if (/\.(tsx?|css|html|json|webmanifest|svg)$/.test(file) && COMPANY.test(readFileSync(join(ROOT, folder, file), "utf8"))) found.push(`${folder}/${file}`);
      }
    }
    expect(found).toEqual([]);
  });

  it("still says that words leave Sync, and that the service may change", () => {
    for (const notice of [NOTICE, OWN_NOTICE]) expect(notice.lines.join(" ")).toMatch(/sent to an outside AI service, which may be changed for another one\. It may keep .* 30 days/);
  });
});
