/**
 * Makes the keys alerts are sent with, on this machine, into .secrets/safety-alerts/push.env (folder 700, file 600).
 * An existing file is left alone: new keys would silently end every device's alerts. Then start the API with it:
 *   set -a; . .secrets/safety-alerts/push.env; set +a
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeKeys } from "../../packages/alerts/src/push.ts";

const folder = resolve(process.argv[2] ?? ".secrets/safety-alerts");
mkdirSync(folder, { recursive: true, mode: 0o700 });
chmodSync(folder, 0o700);
const file = resolve(folder, "push.env");
const { publicKey, privateKey } = makeKeys();
// `wx`: refuses where the file is already there.
writeFileSync(file, `PUSH_PUBLIC_KEY=${publicKey}\nPUSH_PRIVATE_KEY=${privateKey}\nPUSH_SUBJECT=https://synqlabs.world\n`, { mode: 0o600, flag: "wx" });
console.log(`Written: ${file}`);
