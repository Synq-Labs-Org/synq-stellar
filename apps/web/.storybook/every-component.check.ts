/**
 * Every exported component in `src` has a story: some `*.stories.tsx` names it as `component` or in `subcomponents`
 * of its meta. Read from the source, so that a component added later is noticed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";
import { EXCEPTIONS } from "./exceptions.ts";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
const parse = (file: string) => ts.createSourceFile(file, readFileSync(join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const exported = (node: ts.Node) => ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
const COMPONENT = /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/;

function components(file: string): string[] {
  const found: string[] = [];
  for (const node of parse(file).statements) {
    if (!exported(node)) continue;
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) found.push(node.name.text);
    if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && ts.isArrowFunction(d.initializer)) found.push(d.name.text);
      }
    }
  }
  return found.filter((name) => COMPONENT.test(name)).map((name) => `${file}#${name}`);
}

/** `file#Name` of everything a story file's meta shows. */
function shown(file: string): string[] {
  const source = parse(file);
  const from = new Map<string, string>();
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.startsWith(".")) continue;
    const target = relative(SRC, resolve(SRC, dirname(file), node.moduleSpecifier.text));
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const b of bindings.elements) from.set(b.name.text, `${target}#${(b.propertyName ?? b.name).text}`);
  }
  const named: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const key = node.name.getText(source);
      // `Loaded<string>` is the component `Loaded`.
      if (key === "component") named.push(ts.isPropertyAssignment(node) ? node.initializer.getText(source).replace(/<.*$/s, "") : key);
      if (key === "subcomponents" && ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.initializer)) {
        for (const p of node.initializer.properties) named.push(ts.isPropertyAssignment(p) ? p.initializer.getText(source) : p.name!.getText(source));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return named.flatMap((name) => from.get(name) ?? []);
}

const stories = files.filter((f) => f.endsWith(".stories.tsx"));
const all = files.filter((f) => !f.endsWith(".stories.tsx")).flatMap(components);
const excused = (id: string) => EXCEPTIONS.some(([where]) => (where.endsWith("/") ? id.startsWith(where) : id.startsWith(`${where}#`)));

test("every exported component has a story or a reason not to", () => {
  const covered = new Set(stories.flatMap(shown));
  console.info(`${all.length} exported components, ${all.filter((c) => covered.has(c)).length} with a story, ${all.filter((c) => !covered.has(c) && excused(c)).length} excused; ${stories.length} story files.`);
  expect(all.filter((c) => !covered.has(c) && !excused(c))).toEqual([]);
});

test("every exception still has something to excuse", () => {
  for (const [where] of EXCEPTIONS) expect(files.some((f) => (where.endsWith("/") ? f.startsWith(where) : f === where)), where).toBe(true);
});
