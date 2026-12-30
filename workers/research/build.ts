/**
 * Bundles the whole worker into the one file the cage may read. What the worker has no use for is not left in as a
 * thing that could work: every Node module outside a short list, and every package that reaches out, is replaced by
 * one that throws. The build fails when something banned is left in the file all the same.
 */
import { readFileSync, rmSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Metafile, type Plugin } from "esbuild";

const ROOT = fileURLToPath(new URL(".", import.meta.url));

/** The Node modules the worker may really load. None of them reaches a file, the network or another program. */
export const BUILTINS: readonly string[] = ["async_hooks", "buffer", "crypto", "diagnostics_channel", "events", "path", "process", "querystring", "stream", "stream/web", "url", "util", "zlib"];
/** Stubbed whole: telemetry, sockets, and parts of packages that were not installed. */
const STUBBED_PACKAGES: Readonly<Record<string, readonly string[]>> = {
  "posthog-node": ["PostHog"], ws: ["WebSocket", "WebSocketServer"], bufferutil: [], "utf-8-validate": [],
  "@json-render/chat": [], "@react-email/render": ["render"],
};
/** Mastra's own files that are swapped, with every name they give out. A new version with other names fails here. */
const SWAPPED: readonly { file: RegExp; exports: string; code: string }[] = [
  {
    // Sends usage counts to PostHog and runs `git`. Called in ordinary work, so it does nothing instead of throwing.
    file: /@mastra\/core\/dist\/feature-telemetry-[0-9a-f]+\.js$/,
    exports: "captureTelemetryEvent as a, getServerTelemetryContext as i, syncFeatureUsageTelemetry as n, captureTelemetryEventImmediate as o, trackFeatureUsage as r, isTelemetryEnabled as s, FEATURE_USAGE_EVENT as t",
    code: `const nothing = () => {};
export { nothing as a, nothing as n, nothing as r };
export const i = () => ({}), o = async () => {}, s = () => false, t = "";`,
  },
  {
    // Turns JSON Schema into code with `new Function`. The worker's tools bring their own check.
    file: /@mastra\/schema-compat\/dist\/standard-schema\/adapters\/validation-runtime\.js$/,
    exports: "assertSupported, compile",
    code: `import { refuse } from "sync:refuse";
export const assertSupported = refuse("validation-runtime"), compile = refuse("validation-runtime");`,
  },
];
/** One line put into a file of Mastra's. A new version without the place for it fails here. */
const PATCHED = {
  // Looks on disk for a table of what each model can do. There is no disk, and the API chooses the model.
  file: /@mastra\/core\/dist\/provider-registry-[0-9a-f]+\.js$/,
  after: "function findCapabilitiesDirs(useDynamicLoading) {",
  line: "return [];",
};
/** Nothing from these may be in the file. */
const BANNED = /node_modules\/(posthog[^/]*|@posthog\/[^/]+|ws|execa|hono|@hono\/[^/]+|pg|pino|ioredis|@libsql\/[^/]+|@modelcontextprotocol\/[^/]+|@mastra\/(server|memory|pg|libsql|mcp|deployer|observability|loggers))\//;

/** Every use of a stub is written down, so that a test can see that none happened, and then throws. */
const REFUSE = `export const refuse = (name) => function () {
  (globalThis[Symbol.for("sync.refused")] ??= []).push(name);
  throw new Error("not in the cage");
};`;

const identifier = /^[A-Za-z_$][\w$]*$/;

/** A module that has the real one's names and does none of its work. */
async function stubOfBuiltin(name: string): Promise<string> {
  const real = await import(/* @vite-ignore */ `node:${name}`) as Record<string, unknown>;
  const lines = [`import { refuse } from "sync:refuse";`];
  const names: string[] = [];
  for (const [key, value] of Object.entries(real)) {
    if (key === "default" || !identifier.test(key)) continue;
    names.push(key);
    const label = JSON.stringify(`${name}.${key}`);
    if (typeof value === "function") lines.push(`export const ${key} = refuse(${label});`);
    else if (typeof value === "object" && value !== null) {
      const inner = Object.entries(value).filter(([k, v]) => typeof v === "function" && identifier.test(k)).map(([k]) => `${k}: refuse(${JSON.stringify(`${name}.${key}.${k}`)})`);
      lines.push(`export const ${key} = { ${inner.join(", ")} };`);
    } else lines.push(`export const ${key} = ${JSON.stringify(value) ?? "undefined"};`);
  }
  // Making a `require` is harmless at load; using one is not.
  if (name === "module") return lines.join("\n").replace(`export const createRequire = refuse("module.createRequire");`, `export const createRequire = () => refuse("require");`) + `\nexport default { ${names.join(", ")} };`;
  lines.push(`export default { ${names.join(", ")} };`);
  return lines.join("\n");
}

export const narrow: Plugin = {
  name: "narrow",
  setup(on) {
    on.onResolve({ filter: /^sync:refuse$/ }, () => ({ path: "refuse", namespace: "refuse" }));
    on.onLoad({ filter: /.*/, namespace: "refuse" }, () => ({ contents: REFUSE, loader: "js" }));

    on.onResolve({ filter: /.*/ }, (args) => {
      const name = args.path.replace(/^node:/, "");
      if (!args.path.startsWith("node:") && !builtinModules.includes(name)) return undefined;
      if (args.namespace === "real") return { path: `node:${name}`, external: true };
      if (!BUILTINS.includes(name)) return { path: name, namespace: "stub" };
      // Older packages `require` what they need, which an ES module cannot: they get it through a module that imports it.
      if (args.kind === "require-call") return { path: name, namespace: "required" };
      return { path: `node:${name}`, external: true, sideEffects: false };
    });
    on.onLoad({ filter: /.*/, namespace: "stub" }, async (args) => ({ contents: await stubOfBuiltin(args.path), loader: "js" }));
    on.onLoad({ filter: /.*/, namespace: "required" }, (args) => ({ contents: `module.exports = require("sync:real/${args.path}").default;`, loader: "js" }));
    on.onResolve({ filter: /^sync:real\// }, (args) => ({ path: args.path.slice("sync:real/".length), namespace: "real" }));
    on.onLoad({ filter: /.*/, namespace: "real" }, (args) => ({ contents: `export { default } from "node:${args.path}";`, loader: "js" }));

    const packages = Object.keys(STUBBED_PACKAGES).map((p) => p.replaceAll("/", "\\/")).join("|");
    on.onResolve({ filter: new RegExp(`^(${packages})(\\/|$)`) }, (args) => ({ path: args.path, namespace: "package" }));
    on.onLoad({ filter: /.*/, namespace: "package" }, (args) => {
      const names = STUBBED_PACKAGES[args.path] ?? [];
      return {
        contents: [`import { refuse } from "sync:refuse";`, ...names.map((n) => `export const ${n} = refuse(${JSON.stringify(`${args.path}.${n}`)});`),
          `export default ${names[0] ?? `refuse(${JSON.stringify(args.path)})`};`].join("\n"),
        loader: "js",
      };
    });

    on.onLoad({ filter: PATCHED.file }, (args) => {
      const source = readFileSync(args.path, "utf8");
      if (!source.includes(PATCHED.after)) return { errors: [{ text: `${path.basename(args.path)} has no place for the patch` }] };
      return { contents: source.replace(PATCHED.after, `${PATCHED.after}\n${PATCHED.line}`), loader: "js" };
    });
    for (const swap of SWAPPED) {
      on.onLoad({ filter: swap.file }, (args) => {
        const given = /^export \{ (.*) \};$/m.exec(readFileSync(args.path, "utf8"))?.[1];
        if (given !== swap.exports) return { errors: [{ text: `${path.basename(args.path)} gives out other names than the stub: ${given}` }] };
        return { contents: swap.code, loader: "js", resolveDir: ROOT };
      });
    }
  },
};

/** What is wrong with a bundle, by name. */
function problems(metafile: Metafile, code: string): string[] {
  const output = Object.values(metafile.outputs)[0]!;
  const found: string[] = [];
  for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) if (bytesInOutput > 0 && BANNED.test(file)) found.push(`banned: ${file}`);
  for (const one of output.imports) if (!one.external || !BUILTINS.includes(one.path.replace(/^node:/, ""))) found.push(`import left in: ${one.path}`);
  if (/\bnew Function\s*\(/.test(code)) found.push("new Function");
  // A method that is only named `eval` is followed by its body.
  if (/(?<![\w.$#])eval\s*\((?![^()\n]*\)\s*\{)/.test(code)) found.push("eval");
  if (/\b__require\(\s*["'`]/.test(code)) found.push("a require that is left open");
  if (code.includes(path.resolve(ROOT, "../.."))) found.push("a path of this computer");
  return found;
}

export interface BuildOptions {
  outfile?: string;
  /** For tests only: run before the bundle, and before ours. */
  banner?: string;
  plugins?: Plugin[];
}

export async function buildWorker(options: BuildOptions = {}): Promise<{ outfile: string; bytes: number; metafile: Metafile }> {
  const outfile = options.outfile ?? path.join(ROOT, "dist/worker.mjs");
  const { metafile } = await build({
    absWorkingDir: ROOT, entryPoints: ["src/main.ts"], outfile, bundle: true, platform: "node", target: "node22", format: "esm",
    logLevel: "silent", metafile: true, plugins: [...options.plugins ?? [], narrow],
    ...(options.banner ? { banner: { js: options.banner } } : {}),
  });
  const found = problems(metafile, readFileSync(outfile, "utf8"));
  if (found.length > 0) {
    // A file that must not run must not be left where the API looks for it.
    rmSync(outfile, { force: true });
    throw new Error(`the worker was not built:\n${found.join("\n")}`);
  }
  return { outfile, bytes: statSync(outfile).size, metafile };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { outfile, bytes } = await buildWorker();
  console.log(`${path.relative(process.cwd(), outfile)}: ${(bytes / 1024 / 1024).toFixed(1)} MB`);
}
