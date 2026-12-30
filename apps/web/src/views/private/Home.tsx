/** Private money as the orb in your own orbit: the balances, the places it can go, and what is on its way. */
import { useState } from "react";
import { grouped } from "../../lib/amount.ts";
import type { Private } from "../../lib/private/hooks.ts";
import { isOver, type ActionView } from "../../lib/private/types.ts";
import type { PeopleLive } from "../../lib/usePeople.ts";
import { Orb } from "../../ui/Orb.tsx";
import { Face } from "../../ui/Person.tsx";
import { amountWords } from "./format.ts";
import { Orbit, type Act, type Place } from "./parts/Orbit.tsx";
import { Press } from "./parts/Bits.tsx";
import { More } from "./More.tsx";
import { Glyph } from "./parts/Glyph.tsx";
import { useGroupPlace } from "./moves/GroupOrbit.tsx";
import { useLendPlace } from "./moves/Lend.tsx";
import { contactOf, contactsOf, nameOf, useAccount } from "./parts/use.ts";
import { to } from "./route.ts";
import { failure } from "./words.ts";

export function Home({ wallet, people }: { wallet: Private; people: PeopleLive }) {
  const { snapshot, client } = wallet;
  const account = useAccount();
  const contacts = contactsOf(people);
  const on = snapshot.status === "ON";
  const [more, setMore] = useState(false);

  const group = useGroupPlace(wallet);
  const lending = useLendPlace(wallet);

  const places: Place[] = [];
  if (account.address) {
    places.push({
      slot: 1, href: to("put-in"), name: "Your account", art: <Orb look="halo" size={80} />,
      sub: account.xlm === null ? "Public" : `${grouped(account.xlm)} XLM · public`,
    });
  }
  if (contacts.length) {
    const names = contacts.slice(0, 2).map((c) => c.displayName).join(", ");
    places.push({
      slot: 2, href: to("pay"), name: "Pay", art: <span className="pv-pair">{contacts.slice(0, 2).map((c) => <Face key={c.userId} person={c} size={64} />)}</span>,
      sub: contacts.length > 2 ? `${names} +${contacts.length - 2}` : names,
    });
  }
  if (group.place) places.push(group.place);
  if (lending.place) places.push(lending.place);
  const acts: Act[] = snapshot.status === "ERROR" ? [] : [
    { href: to("put-in"), label: "Put in", glyph: "down", first: true },
    { href: to("take-out"), label: "Take out", glyph: "up" },
    { href: to("swap"), label: "Swap", glyph: "swap" },
    { href: to("lend"), label: "Lend", glyph: "lend" },
  ];

  // Until it is known whether private money is on here, nothing is offered: it may be the other page that follows.
  if (snapshot.status === "LOADING") return <div className="pv-under" role="status">Reading the network</div>;

  return (
    <>
      <Banner wallet={wallet} />
      <Orbit places={places} acts={acts} />
      <div className="pv-under" role="status"><Under wallet={wallet} people={people} moves={group.under ?? lending.under} /></div>
      {on && (
        <nav className="pv-links" aria-label="More">
          <a href={to("history")}>History</a>
          <button type="button" aria-haspopup="dialog" onClick={() => setMore(true)}>More</button>
        </nav>
      )}
      {more && <More onClose={() => setMore(false)} extra={<a href={to("way-out")} onClick={() => setMore(false)}>Leave without Sync<Glyph name="right" size={14} /></a>} />}
      {!client && snapshot.status === "ERROR" && <span className="sr-only">Private money could not be opened.</span>}
    </>
  );
}

const underWay = (action: ActionView, people: PeopleLive): { href: string; text: string } => {
  const sum = amountWords(action.amount, action.asset);
  if (action.kind === "pay") return { href: to("pay", action.personId ?? ""), text: `${sum} to ${nameOf(contactOf(people, action.personId))} on the way` };
  if (action.kind === "takeOut") return { href: to("take-out"), text: `Taking out ${sum}` };
  return { href: to("put-in"), text: action.step === "NEEDS_PASSKEY" ? `${sum} waits for your passkey` : `${sum} on the way` };
};

/** The one line under the orb: what is on its way, or where the person is. */
function Under({ wallet, people, moves }: { wallet: Private; people: PeopleLive; moves: { href: string; text: string } | null }) {
  const { snapshot } = wallet;
  if (snapshot.status === "LOADING") return <>Reading the network</>;
  const moving = (["putIn", "pay", "takeOut"] as const).map((slot) => snapshot.actions[slot]).find((a) => a && !isOver(a.step));
  if (moving) { const { href, text } = underWay(moving, people); return <a href={href}>{text}</a>; }
  const swap = snapshot.actions.swap;
  if (swap && !isOver(swap.step)) return <a href={to("swap")}>Swapping {amountWords(swap.amount, swap.asset)}</a>;
  if (moves) return <a href={moves.href}>{moves.text}</a>;
  const waiting = snapshot.balances.filter((b) => (b.pending ?? 0n) > 0n);
  if (waiting.length) return <>{waiting.map((b) => amountWords(b.pending!, b.asset)).join(" and ")} on the way</>;
  if (snapshot.keyProgress !== null && snapshot.keyProgress < 1) return <>Fetching the proof maths, {Math.round(snapshot.keyProgress * 100)}%</>;
  return <>Private</>;
}

/** The network not answering, or contacts not able to pay yet. One line, one button. */
function Banner({ wallet }: { wallet: Private }) {
  const { snapshot, client } = wallet;
  if (snapshot.error && snapshot.error.code !== "SIGN_CANCELLED" && (snapshot.status === "ERROR" || snapshot.status === "ON")) {
    const read = snapshot.syncedAt === null ? "" : ` Read at ${new Date(snapshot.syncedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}.`;
    const said = failure(snapshot.error);
    return (
      <div className="pv-banner" role="alert">
        <Glyph name="warn" />
        <span>{said.title}.{read}</span>
        {said.fix === "retry" && <Press kind="ghost" onClick={() => (snapshot.status === "ON" ? void client?.sync() : wallet.retry())}>Retry</Press>}
      </div>
    );
  }
  if (snapshot.status === "ON" && (snapshot.receivingKey === "NOT_PUBLISHED" || snapshot.receivingKey === "DIFFERENT")) {
    return (
      <div className="pv-banner">
        <Glyph name="warn" />
        <span>{snapshot.receivingKey === "DIFFERENT" ? "Contacts still pay your older words." : "Contacts can't pay you yet."}</span>
        <Press kind="ghost" onClick={() => void client?.publishKey()}>Use passkey</Press>
      </div>
    );
  }
  return null;
}
