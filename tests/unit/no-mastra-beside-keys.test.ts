/**
 * The API and the workers hold signing keys, so no program among them may load an agent framework. This follows their
 * real imports (`import`, `export from`, `import()`, and files named through `new URL`) through every package of ours.
 * It sees what our source names, not what a third-party package loads on its own. LOCAL_UNIT.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FORBIDDEN = /^(@mastra\/|mastra(\/|$)|@ai-sdk\/)/;
/** The one worker that may run an agent framework: a program of its own with no keys. */
const AGENT_WORKERS = ["research"];
const AGENT_FILE = join(ROOT, "workers/research/src/agent.ts");
/** Only files bundled into the cage may touch `workers/research/src/agent.ts` or its framework packages. */
const CAGED_ENTRIES = new Set([
  "workers/research/src/agent.ts",
  "workers/research/src/worker.ts",
  "workers/research/test/replies-entry.ts",
]);

type Manifest = { name: string; exports?: Record<string, string> };
const workspace = new Map<string, { dir: string; exports: Record<string, string> }>();
for (const group of ["apps", "packages", "plugins", "workers"]) {
  for (const name of readdirSync(join(ROOT, group))) {
    const manifest = join(ROOT, group, name, "package.json");
    if (!existsSync(manifest)) continue;
    const json = JSON.parse(readFileSync(manifest, "utf8")) as Manifest;
    workspace.set(json.name, { dir: join(ROOT, group, name), exports: json.exports ?? {} });
  }
}

/** Module names a file loads when it runs, and whether any of them is computed and so cannot be followed. */
function imports(path: string, text: string): { specs: string[]; computed: boolean } {
  const specs: string[] = [];
  let computed = false;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) specs.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly) specs.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const [first] = node.arguments;
      if (first && ts.isStringLiteralLike(first)) specs.push(first.text);
      else computed = true;
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL"
      && node.arguments?.[1]?.getText() === "import.meta.url") {
      // Temporal is handed its workflow file this way.
      const [first] = node.arguments;
      if (first && ts.isStringLiteralLike(first) && /\.tsx?$/.test(first.text)) specs.push(first.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  return { specs, computed };
}

/** The file a specifier of ours names. Null for a package from outside; throws rather than silently skip our own. */
function resolved(from: string, spec: string): string | null {
  if (spec.startsWith(".")) {
    const path = resolve(dirname(from), spec);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`${relative(ROOT, from)}: cannot follow ${spec}`);
    return path;
  }
  if (!spec.startsWith("@sync-stellar/")) return null;
  const [scope, name, ...rest] = spec.split("/");
  const found = workspace.get(`${scope}/${name}`);
  const target = found?.exports[rest.length === 0 ? "." : `./${rest.join("/")}`];
  if (!found || !target) throw new Error(`${relative(ROOT, from)}: cannot follow ${spec}`);
  return join(found.dir, target);
}

function walk(entries: readonly string[], read = (path: string): string => readFileSync(path, "utf8")) {
  const files = new Set<string>();
  const external = new Set<string>();
  const forbidden: string[] = [];
  const computed: string[] = [];
  const queue = entries.map((e) => resolve(ROOT, e));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    if (!/\.(tsx?|m?js)$/.test(file)) continue;
    const found = imports(file, read(file));
    if (found.computed) computed.push(relative(ROOT, file));
    for (const spec of found.specs) {
      if (FORBIDDEN.test(spec)) forbidden.push(`${relative(ROOT, file)} -> ${spec}`);
      const next = resolved(file, spec);
      if (next === AGENT_FILE) forbidden.push(`${relative(ROOT, file)} -> workers/research/src/agent.ts`);
      if (next) queue.push(next);
      else external.add(spec);
    }
  }
  return { files: new Set([...files].map((f) => relative(ROOT, f))), external, forbidden, computed };
}

const API = "apps/api/src/main.ts";
/** Every source file of every worker is a start: some are programs of their own, some are loaded by path. */
const WORKERS = readdirSync(join(ROOT, "workers"))
  .filter((name) => !AGENT_WORKERS.includes(name))
  .flatMap((name) => readdirSync(join(ROOT, "workers", name, "src"), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file)).map((file) => `workers/${name}/src/${file}`));

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(tsx?|[cm]?js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function unsealedViolations(read = (path: string): string => readFileSync(path, "utf8")): string[] {
  const found: string[] = [];
  for (const group of ["apps", "packages", "plugins", "scripts", "tests", "tools", "workers"]) {
    for (const file of sourceFiles(join(ROOT, group))) {
      const rel = relative(ROOT, file);
      if (CAGED_ENTRIES.has(rel)) continue;
      for (const spec of imports(file, read(file)).specs) {
        if (FORBIDDEN.test(spec)) found.push(`${rel} -> ${spec}`);
        if (spec.startsWith(".")) {
          const target = resolve(dirname(file), spec);
          if (target === AGENT_FILE) found.push(`${rel} -> workers/research/src/agent.ts`);
        }
      }
    }
  }
  return found;
}

describe("no program that holds keys loads an agent framework", () => {
  it.each([["the API", [API]], ["the workers", WORKERS]])("%s", (_name, entries) => {
    const { forbidden, computed } = walk(entries);
    expect(forbidden).toEqual([]);
    expect(computed).toEqual([]);
  });

  it("no test, script, or app file imports agent.ts, @mastra/* or @ai-sdk/* unsealed", () => {
    expect(unsealedViolations()).toEqual([]);
  });

  it.each([
    ["@mastra/core", 'import { Agent } from "@mastra/core/agent";'],
    ["@ai-sdk/anthropic", 'import { createAnthropic } from "@ai-sdk/anthropic";'],
    ["workers/research/src/agent.ts", 'import { runAgent } from "../src/agent.ts";'],
  ])("catches an unsealed import of %s in a test file", (_what, line) => {
    const target = join(ROOT, "workers/research/test/replies.test.ts");
    const found = unsealedViolations((path) => readFileSync(path, "utf8") + (path === target ? `\n${line}\n` : ""));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("workers/research/test/replies.test.ts");
  });

  it("the walk goes all the way through our packages", () => {
    const api = walk([API]);
    for (const file of ["packages/supervisor/src/runner.ts", "packages/agent-runtime/src/index.ts", "packages/supervisor/src/postgres/index.ts"]) {
      expect(api.files).toContain(file);
    }
    expect(api.external).toContain("fastify");
    expect(WORKERS).toContain("workers/workflow/src/workflows.ts");
    expect(walk(WORKERS).external).toContain("@temporalio/worker");
  });

  it.each([
    ["import", 'import { createStep } from "@mastra/core/workflows";'],
    ["a bare import", 'import "@mastra/core";'],
    ["export from", 'export * from "@mastra/core/workflows";'],
    ["import()", 'export const load = () => import("@mastra/core/workflows");'],
  ])("finds one put deep inside a package by %s", (_name, line) => {
    const deep = join(ROOT, "packages/supervisor/src/runner.ts");
    const { forbidden } = walk([API], (path) => readFileSync(path, "utf8") + (path === deep ? `\n${line}\n` : ""));
    expect(forbidden).toEqual([expect.stringContaining("packages/supervisor/src/runner.ts -> @mastra/core")]);
  });
});
