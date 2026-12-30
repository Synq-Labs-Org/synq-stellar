/**
 * Money in goals, for someone who has left or been removed from the group: the way back to it. And, before leaving, a
 * word about what is in this group's goals. Leaving never takes it away and is never held up by it.
 */
import { ApiFailure } from "../../lib/api.ts";
import { goalApi } from "../../lib/goals-api.ts";
import { myAtoms } from "../../lib/goals.ts";
import { useResource } from "../../lib/hooks.ts";
import { Failure, Section } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { amountOf } from "./parts.tsx";

export function HeldGoals() {
  const read = useResource("held-goals", (signal) => goalApi("goalsHeld", { signal }), 30_000);
  if (read.error instanceof ApiFailure && read.error.code === "CAPABILITY_UNAVAILABLE") return null;
  if (read.error) return <Failure error={read.error} what="Money in goals of groups you have left" />;
  if (!read.data?.goals.length) return null;
  return (
    <Section title="You still have money in goals">
      <p className="muted">Goals of groups you have left. What you put in is still yours to take back.</p>
      <div className="tiles">
        {read.data.goals.map((g) => (
          <a key={g.id} className="tile" href={`#/goal/${g.id}`}>
            <strong><bdi>{g.title}</bdi></strong>
            <span className="muted">{g.checked ? amountOf(g.atoms, g.asset) : "The ledger could not be read just now."}</span>
            <span className="tile-open">Open <span className="tile-dot"><Icon name="right" /></span></span>
          </a>
        ))}
      </div>
    </Section>
  );
}

/** Said on the way out of a group: what is in its goals, and that it stays theirs. */
export function GoalsStayYours({ groupId, onOpen }: { groupId: string; onOpen: () => void }) {
  const read = useResource(`goals-leaving:${groupId}`, (signal) => goalApi("goals", { id: groupId, signal }));
  const mine = read.data?.goals.filter((g) => g.state !== "PAID" && myAtoms(g) > 0n) ?? [];
  if (!mine.length) return null;
  return (
    <ul className="q-rows">
      {mine.map((g) => (
        <li key={g.id}>
          <span>{amountOf(myAtoms(g), g.asset)} of yours is in the goal <bdi>{g.title}</bdi>. It stays yours after you leave.</span>
          <a href={`#/goal/${g.id}`} onClick={onOpen}>Take back</a>
        </li>
      ))}
    </ul>
  );
}
