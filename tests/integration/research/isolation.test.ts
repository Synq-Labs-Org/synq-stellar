/** P12-T06, code half: what the research sources import, followed through the workspace. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCES = ["packages/research-purse/src", "plugins/x402/src", "services/research-demo/src"];
const files = SOURCES.flatMap((d) => readdirSync(join(ROOT, d)).filter((f) => f.endsWith(".ts")).map((f) => join(ROOT, d, f)));

const workspace = new Map<string, { dir: string; exports: Record<string, string> }>();
for (const group of ["packages", "plugins"]) {
  for (const name of readdirSync(join(ROOT, group))) {
    const manifest = join(ROOT, group, name, "package.json");
    if (!existsSync(manifest)) continue;
    const json = JSON.parse(readFileSync(manifest, "utf8")) as { name: string; exports: Record<string, string> };
    workspace.set(json.name, { dir: join(group, name), exports: json.exports });
  }
}

/** Value and type imports alike, static or dynamic. */
const imports = (file: string) =>
  [...readFileSync(file, "utf8").matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]!);

function target(from: string, specifier: string): string | null {
  if (specifier.startsWith(".")) return resolve(dirname(from), specifier);
  const [scope, name, ...rest] = specifier.split("/");
  const found = scope === "@sync-stellar" ? workspace.get(`${scope}/${name}`) : undefined;
  if (!found) return null;
  return join(ROOT, found.dir, found.exports[rest.length ? `./${rest.join("/")}` : "."]!);
}

function reachable(): { files: Set<string>; external: Set<string> } {
  const seen = new Set<string>();
  const external = new Set<string>();
  const queue = [...files];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of imports(file)) {
      const next = target(file, specifier);
      if (next === null) external.add(specifier);
      else queue.push(next);
    }
  }
  return { files: seen, external };
}

describe("P12-T06 the research worker has no code path to vault funds or shares", () => {
  const graph = reachable();

  it("reaches only data, ledger and chain-reading packages", () => {
    const parts = new Set([...graph.files].map((f) => relative(ROOT, f).split("/").slice(0, 2).join("/")));
    expect([...parts].sort()).toEqual([
      "packages/chain-stellar", "packages/domain", "packages/intelligence", "packages/kernel", "packages/ledger",
      "packages/research-purse", "plugins/oracle-reflector", "plugins/x402", "services/research-demo",
    ]);
  });

  it("takes from the ledger package only the database helpers", () => {
    for (const file of files) {
      for (const m of readFileSync(file, "utf8").matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"@sync-stellar\/ledger"/g)) {
        for (const name of m[1]!.split(",").map((n) => n.replace("type ", "").trim()).filter(Boolean)) {
          expect(["withTransaction", "Pool", "Queryable"]).toContain(name);
        }
      }
    }
  });

  it("names no vault entry point, table or other key, and loads one key in one place", () => {
    const forbidden = /request_redeem|execute_redeem|cancel_redeem|unwind_for_exit|deposit_from|register_intent|open_root|SPONSOR|AGENT_SECRET|\.secrets|\b(FROM|INTO|UPDATE)\s+(deposit_intents|executions|groups|memberships|users|plans|mandates)\b/;
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text.match(forbidden)?.[0], file).toBeUndefined();
      if (text.includes("fromSecret")) expect(relative(ROOT, file)).toBe("packages/research-purse/src/key.ts");
      if (text.includes("process.env")) expect(relative(ROOT, file)).toBe("services/research-demo/src/main.ts");
    }
  });
});
