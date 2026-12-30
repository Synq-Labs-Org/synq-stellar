/**
 * The packages that hold a model must not be able to reach code that signs, pays or sends to the chain, however many
 * imports lie between. The lint rule in eslint.config.js sees only direct imports; this follows them all.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const FORBIDDEN = [
  "@stellar/", "@sync-stellar/chain-stellar", "@sync-stellar/signer", "@sync-stellar/sponsor", "@sync-stellar/payments",
  "@sync-stellar/identity", "@sync-stellar/funding", "@sync-stellar/swaps", "@sync-stellar/execution-worker", "viem",
];
const forbidden = (name: string): boolean => FORBIDDEN.some((f) => (f.endsWith("/") ? name.startsWith(f) : name === f || name.startsWith(`${f}/`)));

const WORKSPACE = new Map(["packages", "plugins", "workers", "services"].filter((d) => existsSync(join(ROOT, d)))
  .flatMap((d) => readdirSync(join(ROOT, d)).map((n) => join(ROOT, d, n))).filter((dir) => existsSync(join(dir, "package.json")))
  .map((dir) => {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; exports?: Record<string, string> };
    return [manifest.name, { dir, exports: manifest.exports ?? {} }] as const;
  }));

/** What a file imports and keeps once types are erased. */
function imports(file: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) found.push((node.moduleSpecifier as ts.StringLiteral).text);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) found.push((node.moduleSpecifier as ts.StringLiteral).text);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")) {
      const [name] = node.arguments;
      // A name made up at run time cannot be followed, so it counts as reaching anything.
      found.push(name && ts.isStringLiteralLike(name) ? name.text : "@stellar/unknown-at-build-time");
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
  return found;
}

const file = (path: string): string => [path, `${path}.ts`, `${path}.tsx`, join(path, "index.ts")].find((p) => existsSync(p) && statSync(p).isFile())
  ?? (() => { throw new Error(`cannot follow ${relative(ROOT, path)}`); })();

/** One way, from an entry file, to each forbidden module that can be reached. */
function reachable(entries: readonly string[]): string[] {
  const from = new Map<string, string | null>(entries.map((e) => [e, null]));
  const found = new Map<string, string>();
  const way = (at: string): string[] => (from.get(at) ? [...way(from.get(at)!), relative(ROOT, at)] : [relative(ROOT, at)]);
  for (const at of from.keys()) {
    for (const name of imports(at)) {
      if (forbidden(name)) {
        if (!found.has(name)) found.set(name, [...way(at), name].join(" > "));
        continue;
      }
      let next: string;
      if (name.startsWith(".")) next = file(resolve(dirname(at), name));
      else {
        const [, scope, sub] = /^(@[^/]+\/[^/]+)(?:\/(.+))?$/.exec(name) ?? [];
        const own = scope ? WORKSPACE.get(scope) : undefined;
        // An outside library (zod, pg, Mastra) is not followed: it holds none of this app's keys or sends.
        if (!own) continue;
        next = file(resolve(own.dir, own.exports[sub ? `./${sub}` : "."]!));
      }
      if (!from.has(next)) from.set(next, at);
    }
  }
  return [...found.values()].sort();
}

const entries = (name: string, subpath = "."): string[] => {
  const own = WORKSPACE.get(name)!;
  return [file(resolve(own.dir, own.exports[subpath]!))];
};

describe("the walk itself", () => {
  it("does find sending code where there is some", () => {
    expect(reachable(entries("@sync-stellar/ledger")).join("\n")).toContain("@stellar/stellar-sdk");
  });
});

describe("what a model's packages can reach", () => {
  for (const name of ["@sync-stellar/agent-runtime", "@sync-stellar/supervisor"]) {
    it(`nothing that signs, pays or sends, from ${name}`, () => {
      expect(reachable(entries(name))).toEqual([]);
    });
  }

  it("nothing that signs, pays or sends, from the supervisor's Postgres store", () => {
    expect(reachable(entries("@sync-stellar/supervisor", "./postgres"))).toEqual([]);
  });
});
