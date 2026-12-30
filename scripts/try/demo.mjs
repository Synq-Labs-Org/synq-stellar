/**
 * `pnpm demo`: what has to be true before anything is made or started, in plain JavaScript so that a wrong Node can
 * still say so. The rest is in demo.ts.
 */
import { execFileSync } from "node:child_process";
import { existsSync, statfsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = (command, args) => {
  try {
    return execFileSync(command, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim();
  } catch {
    return null;
  }
};

function problems() {
  const found = [];
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major !== 22 || minor < 18) found.push(`Node 22.18 or later 22 is needed, this is ${process.versions.node}. Fix: nvm install 22 && nvm use 22`);
  const pnpm = output("pnpm", ["--version"]);
  if (!pnpm?.startsWith("12.")) found.push(`pnpm 12 is needed, ${pnpm ? `this is ${pnpm}` : "none was found"}. Fix: corepack enable`);
  if (!existsSync(`${root}node_modules`) || !existsSync(`${root}apps/web/node_modules`)) found.push("Packages are not installed. Fix: pnpm install");
  if (!output("docker", ["--version"])) found.push("Docker was not found. Fix: install Docker Desktop, OrbStack or Docker Engine");
  else if (output("docker", ["info", "--format", "{{.ServerVersion}}"]) === null) found.push("Docker is not running, or this user may not use it. Fix: start Docker (Linux: add yourself to the docker group)");
  else {
    const [a, b] = (output("docker", ["compose", "version", "--short"]) ?? "0.0").replace(/^v/, "").split(".").map(Number);
    if (a < 2 || (a === 2 && b < 24)) found.push("Docker Compose 2.24 or later is needed. Fix: update Docker");
  }
  const disk = statfsSync(root);
  const free = (disk.bavail * disk.bsize) / 1e9;
  if (free < 2) found.push(`Only ${free.toFixed(1)} GB of disk is free; 2 GB is needed. Fix: make room`);
  return found;
}

const command = process.argv[2] ?? "up";
if (!["up", "stop", "reset", "friends"].includes(command)) {
  console.error("usage: pnpm demo | pnpm demo:friends <your username> | pnpm demo:stop | pnpm demo:reset");
  process.exit(2);
}
const found = command === "up" ? problems() : [];
if (found.length) {
  console.error(`The demo cannot start. Nothing was made or started.\n${found.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
try {
  await (await import("./demo.ts")).run(command, process.argv[3]);
} catch (error) {
  console.error(error.code === "ERR_MODULE_NOT_FOUND" ? "Packages are not installed. Fix: pnpm install" : error.message);
  process.exitCode = 1;
}
