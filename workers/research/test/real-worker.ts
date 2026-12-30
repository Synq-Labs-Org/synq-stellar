/** The stand-in worker's module with the built worker in the honest one's place, for tests written against the stand-in. */
import type * as StandIn from "../../../tests/integration/ai-turns/worker.ts";
import { builds } from "./host.ts";

export async function realForHonest(standIn: typeof StandIn): Promise<typeof StandIn> {
  const made = builds();
  const real = await made.build();
  return {
    ...standIn,
    workers: () => {
      const others = standIn.workers();
      return { path: (mode) => (mode === "honest" ? real : others.path(mode)), remove: () => { others.remove(); made.remove(); } };
    },
  };
}
