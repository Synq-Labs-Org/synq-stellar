/**
 * The worker the API starts in the cage, one process for one question. The order here matters: the guard stands
 * before any other code is loaded, and everything else is loaded after it.
 */
import { fail } from "./guard.ts";

try {
  const { start } = await import("./worker.ts");
  await start();
} catch {
  fail("CRASH");
}
