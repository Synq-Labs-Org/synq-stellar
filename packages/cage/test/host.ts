// Stands in for the API in one proof: it starts a stand-in that will not leave, says when it is up, and is then killed.
import { spawn } from "node:child_process";
import { openCage } from "../src/index.ts";

const [mode, bundle] = process.argv.slice(2) as ["caged" | "uncaged", string];
const order = JSON.stringify({ behave: "cling" });
if (mode === "caged") {
  const cage = await openCage();
  await cage.run({ bundle, first: order, onLine: () => { process.stdout.write("up\n"); return undefined; } });
} else {
  const child = spawn(process.execPath, [bundle], { stdio: ["pipe", "pipe", "ignore"] });
  child.stdout.once("data", () => process.stdout.write("up\n"));
  child.stdin.write(`${order}\n`);
}
