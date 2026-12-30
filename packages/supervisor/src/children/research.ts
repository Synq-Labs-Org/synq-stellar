/**
 * Reads every source it was granted. Their content stays in the source log as data. It names no pool in a flag, so a
 * failed or rate-limited read here cannot take a venue out of planning.
 */
import type { ChildProgram, Findings } from "./context.ts";

export const research: ChildProgram = async (context) => {
  const flags: Findings["flags"] = [];
  for (const source of context.sources) {
    try {
      await context.read(source.id);
    } catch {
      flags.push({ code: "SOURCE_UNAVAILABLE" });
    }
  }
  return { flags };
};
