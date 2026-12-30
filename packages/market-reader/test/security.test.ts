import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const srcDir = join(root, "packages/market-reader/src");

/** Outside packages the collector may load. Anything else has to be argued for here. */
const OUTSIDE = new Set(["@stellar/stellar-sdk", "zod", "pg", "node:crypto", "node:dns/promises", "node:net", "node:fs"]);
/** From the Stellar SDK, only what reading takes: nothing here holds a key or sends anything. */
const FROM_SDK = new Set([
  "Account", "Address", "Contract", "Networks", "TransactionBuilder", "nativeToScVal", "rpc", "scValToNative", "xdr",
]);
const FORBIDDEN = [
  /\bKeypair\b/, /\bfromSecret\b/, /\bsendTransaction\b/, /\bsubmitTransaction\b/, /\bsubmit\w*\s*\(/, /\.sign\w*\s*\(/,
  /\bauthorizeEntry\b/, /\bsignAuthEntry\b/, /\bimport\s*\(/, /\brequire\s*\(/,
];

function workspaceFile(specifier: string): string {
  const [, name, ...rest] = specifier.split("/");
  const base = ["packages", "plugins", "workers"].map((d) => join(root, d, name!)).find((d) => existsSync(d));
  if (!base) throw new Error(`NO_SUCH_PACKAGE ${specifier}`);
  const manifest = JSON.parse(readFileSync(join(base, "package.json"), "utf8")) as { exports: Record<string, string> };
  const target = manifest.exports[rest.length ? `./${rest.join("/")}` : "."];
  if (!target) throw new Error(`NOT_EXPORTED ${specifier}`);
  return join(base, target);
}

/** Every file of this repo that loading `entries` would run, and every outside module they name. */
function walk(entries: readonly string[]) {
  const files = new Set<string>();
  const outside = new Map<string, Set<string>>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    const text = readFileSync(file, "utf8");
    // `import type` and `export type` are erased before the code runs.
    const statements = text.matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)\s*from\s+"([^"]+)";|^import\s+"([^"]+)";/gm);
    for (const [, clause, from, bare] of statements) {
      const specifier = from ?? bare!;
      if (specifier.startsWith(".")) queue.push(resolve(dirname(file), specifier));
      else if (specifier.startsWith("@sync-stellar/")) queue.push(workspaceFile(specifier));
      else {
        const names = outside.get(specifier) ?? new Set<string>();
        const named = /\{([^}]*)\}/.exec(clause ?? "")?.[1];
        if (named === undefined) names.add("*");
        else {
          for (const part of named.split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("type "))) {
            names.add(part.split(/\s+as\s+/)[0]!);
          }
        }
        outside.set(specifier, names);
      }
    }
  }
  return { files: [...files].map((f) => relative(root, f)).sort(), outside };
}

const reader = readdirSync(srcDir).filter((f) => f.endsWith(".ts")).map((f) => join(srcDir, f));
const loaded = walk([...reader, join(root, "workers/watcher/src/main.ts")]);

describe("the collector and its reader cannot sign or send anything", () => {
  it("loads no file of the repo beyond its own and the reviewed coin record", () => {
    expect(loaded.files.filter((f) => !f.startsWith("packages/market-reader/src/") && !f.startsWith("workers/watcher/src/")))
      .toEqual(["packages/registry/src/known-coins.ts"]);
  });

  it("loads only the named outside packages, and only reading parts of the Stellar SDK", () => {
    expect([...loaded.outside.keys()].filter((name) => !OUTSIDE.has(name))).toEqual([]);
    expect([...(loaded.outside.get("@stellar/stellar-sdk") ?? [])].filter((name) => !FROM_SDK.has(name))).toEqual([]);
  });

  it("names no key, signing or sending call, and loads no module by a computed name", () => {
    for (const file of loaded.files) {
      const text = readFileSync(join(root, file), "utf8");
      for (const pattern of FORBIDDEN) expect(text, `${file} matched ${pattern}`).not.toMatch(pattern);
    }
  });

  it("declares no other dependency", () => {
    const manifest = JSON.parse(readFileSync(join(srcDir, "../package.json"), "utf8")) as { dependencies: object };
    expect(Object.keys(manifest.dependencies).sort()).toEqual(["@stellar/stellar-sdk", "zod"]);
  });
});

describe("daily highs and lows", () => {
  it("are neither read from Horizon nor given a column", () => {
    for (const file of [join(srcDir, "horizon.ts"), join(root, "infra/migrations/0041_market_records.sql")]) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\b(high|low)(_r|_18|_price)?\b/i);
    }
  });
});
