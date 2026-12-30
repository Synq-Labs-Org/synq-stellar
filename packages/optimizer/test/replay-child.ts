import { readFileSync } from "node:fs";
import { replay } from "../src/index.ts";

process.stdout.write(replay(readFileSync(0, "utf8")).planHash);
