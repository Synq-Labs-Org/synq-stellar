/**
 * P13-T01 "no import path": walks the source import graph from the research and risk children, following workspace
 * packages into their sources. This is a build-time guarantee about these modules, not an in-process sandbox. LOCAL_UNIT.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CHILDREN = fileURLToPath(new URL("../src/children/", import.meta.url));
const ALLOWED_PACKAGES = ["@sync-stellar/domain", "@sync-stellar/kernel", "zod", "node:crypto"];

function imports(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword : node.isTypeOnly;
      if (!typeOnly) found.push((node.moduleSpecifier as ts.StringLiteral).text);
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")) {
      found.push("DYNAMIC_IMPORT");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function walk(entry: string): { files: Set<string>; external: Set<string> } {
  const files = new Set<string>();
  const external = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of imports(file)) {
      if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec));
      else {
        external.add(spec);
        if (spec.startsWith("@sync-stellar/")) {
          const path = join(ROOT, "packages", spec.slice("@sync-stellar/".length), "src/index.ts");
          if (existsSync(path)) queue.push(path);
        }
      }
    }
  }
  return { files, external };
}

describe("research and risk children have no path to signing, execution or secrets", () => {
  const entries = readdirSync(CHILDREN).map((f) => join(CHILDREN, f));

  it.each(entries)("%s", (entry) => {
    const { files, external } = walk(entry);
    expect([...external].filter((s) => !ALLOWED_PACKAGES.includes(s))).toEqual([]);
    const forbidden = /chain-stellar|sponsor|identity|funding|ledger|workers\/|signer|research-purse|plugins\/|runner\.ts|postgres/;
    expect([...files].filter((f) => forbidden.test(f))).toEqual([]);
    for (const file of files) {
      expect(readFileSync(file, "utf8")).not.toMatch(/\bprocess\s*[.[]|\bglobalThis\b|\beval\s*\(|\bFunction\s*\(|\bfetch\s*\(/);
    }
  });

  it("the walk does see forbidden imports when they exist", () => {
    const { external } = walk(join(ROOT, "workers/execution/src/processor.ts"));
    expect(external.has("@sync-stellar/chain-stellar")).toBe(true);
  });
});
