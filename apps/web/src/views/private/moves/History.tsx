/** What came and went, in a quiet place. And what one payment received looks like. */
import { shortTime } from "../../../lib/network.ts";
import type { Private } from "../../../lib/private/hooks.ts";
import type { HistoryEntry } from "../../../lib/private/types.ts";
import type { PeopleLive } from "../../../lib/usePeople.ts";
import { Face } from "../../../ui/Person.tsx";
import { Press, Rows, Tick } from "../parts/Bits.tsx";
import { Move } from "../parts/Move.tsx";
import { contactOf } from "../parts/use.ts";
import { amountWords, shortAddress } from "../format.ts";
import { go, PRIVATE, to } from "../route.ts";

const IN = new Set<HistoryEntry["type"]>(["PUT_IN", "RECEIVED", "SWAP_IN", "GROUP_OUT", "LENT_BACK"]);

function label(entry: HistoryEntry, people: PeopleLive): string {
  const who = contactOf(people, entry.personId)?.displayName;
  switch (entry.type) {
    case "PUT_IN": return "Put in";
    // The payer writes their own name into the note: it is said as theirs, never as proven.
    case "RECEIVED": return who ? `Says it's from ${who}` : "Received";
    case "SENT": return who ? `To ${who}` : "Paid a contact";
    case "TOOK_OUT": return entry.to ? `Taken out to ${shortAddress(entry.to)}` : "Taken out";
    case "SWAPPED": return "Swapped";
    case "SWAP_IN": return "From a swap";
    case "GROUP_IN": return "Added to a group";
    case "GROUP_OUT": return "Back from a group";
    case "LENT": return "Lent";
    case "LENT_BACK": return "Back from lending";
  }
}
const when = (entry: HistoryEntry) => (entry.at === null ? null : shortTime(entry.at * 1000));

export function History({ wallet, people }: { wallet: Private; people: PeopleLive }) {
  const { history, syncedAt } = wallet.snapshot;
  return (
    <Move title="History" line={history.length ? "What you sent is kept on this device only. Forgetting it loses that list." : syncedAt === null ? "Not read yet…" : "Nothing yet."}
      actions={<Press kind="ghost" onClick={() => go(PRIVATE)}>Back</Press>}>
      <ul className="pv-history">
        {history.map((entry) => {
          const inside = (
            <>
              <span><bdi>{label(entry, people)}</bdi><small>{[when(entry), entry.memo].filter(Boolean).join(" · ")}</small></span>
              <b>{IN.has(entry.type) ? "+" : "−"}{amountWords(entry.amount, entry.asset)}</b>
            </>
          );
          return <li key={entry.id}>{entry.type === "RECEIVED" ? <a href={to("received", entry.id.replace("note:", ""))}>{inside}</a> : <div>{inside}</div>}</li>;
        })}
      </ul>
    </Move>
  );
}

export function Received({ wallet, people, id }: { wallet: Private; people: PeopleLive; id: string }) {
  const entry = wallet.snapshot.history.find((e) => e.id === id && e.type === "RECEIVED");
  const contact = contactOf(people, entry?.personId);
  if (!entry) return <Move title="Not found here" line="It may not be read yet." actions={<Press onClick={() => go(PRIVATE)}>Done</Press>} />;
  const sum = amountWords(entry.amount, entry.asset);
  return (
    <Move title={`${sum} received`} line={contact ? `It says it's from ${contact.displayName}. It's in your private money.` : "It's in your private money."}
      end={{
        art: <Face person={contact ?? { userId: entry.id, displayName: "?", photo: null }} size={80} />, name: contact?.displayName ?? "Someone",
        sub: contact ? "Says the note" : "Not named", dir: "in", seen: "hidden",
      }}
      actions={<Press onClick={() => go(PRIVATE)}>Done</Press>}>
      <Tick glyph="down" />
      <Rows items={[["The public sees", "Not who, not how much"], ...(entry.at === null ? [] : [["When", when(entry)] as const]), ...(entry.memo ? [["Note", <bdi key="memo">{entry.memo}</bdi>] as const] : [])]} />
    </Move>
  );
}
