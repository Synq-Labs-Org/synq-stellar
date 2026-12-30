import { execFile } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

/** What Node itself needs in order to start: its own program and libraries, and the links that lead to them. */
export type RuntimeFiles = { node: string; files: string[]; links: [link: string, target: string][] };

const run = promisify(execFile);

/** Every text ending in ".dylib" inside a program file. */
function libraryNames(bytes: Buffer): string[] {
  const names: string[] = [];
  for (let at = bytes.indexOf(".dylib\0"); at >= 0; at = bytes.indexOf(".dylib\0", at + 1)) {
    let from = at;
    while (from > 0 && bytes[from - 1]! >= 0x20 && bytes[from - 1]! <= 0x7e) from -= 1;
    names.push(bytes.toString("latin1", from, at + ".dylib".length));
  }
  return names;
}

export async function runtimeFiles(): Promise<RuntimeFiles> {
  // Ask a fresh, bare Node what it has loaded: this process may hold native add-ons the child must not get.
  const { stdout } = await run(process.execPath, ["-p", "JSON.stringify(process.report.getReport().sharedObjects)"], {
    env: { OPENSSL_CONF: "/dev/null" }, timeout: 20_000,
  });
  const loaded = (JSON.parse(stdout) as string[]).filter(
    (file) => path.isAbsolute(file) && !file.startsWith("/usr/lib/system/") && !file.startsWith("/System/"),
  );
  const files = new Set<string>();
  const links = new Map<string, string>();

  /** Follows a path one part at a time, keeping every link met on the way. A path that does not exist adds nothing. */
  const walk = (target: string, depth = 0): void => {
    const parts = target.split("/").filter(Boolean);
    let current = "/";
    for (let i = 0; i < parts.length; i += 1) {
      const next = path.join(current, parts[i]!);
      let link: boolean;
      try {
        link = lstatSync(next).isSymbolicLink();
      } catch {
        return;
      }
      if (link && depth < 40) {
        const to = readlinkSync(next);
        links.set(next, to);
        return walk(path.join(path.resolve(current, to), ...parts.slice(i + 1)), depth + 1);
      }
      current = next;
    }
    if (lstatSync(current).isFile()) files.add(current);
  };

  for (const file of [process.execPath, ...loaded]) walk(file);

  if (process.platform === "darwin") {
    // The Mac's loader opens libraries by the names written inside the programs, which are often links.
    const folders = [...new Set([...files].map((file) => path.dirname(file)))];
    for (const file of [...files]) {
      for (const name of libraryNames(readFileSync(file))) {
        if (name.startsWith("@")) for (const folder of folders) walk(path.join(folder, name.slice(name.indexOf("/") + 1)));
        else if (name.startsWith("/") && !name.startsWith("/usr/lib/") && !name.startsWith("/System/")) walk(name);
      }
    }
  }
  return { node: [...files][0]!, files: [...files], links: [...links] };
}
