/** Lending private XLM in the Blend test pool from the wallet's lending address, and bringing all of it back. */
import { useState } from "react";
import { grouped } from "../../../lib/amount.ts";
import { useLending, type Private } from "../../../lib/private/hooks.ts";
import { isOver, type ActionView } from "../../../lib/private/types.ts";
import { Orb } from "../../../ui/Orb.tsx";
import { Amount, atomsOf } from "../parts/Amount.tsx";
import { Note, Press, Rows, Steps, Tick } from "../parts/Bits.tsx";
import { Figure } from "../parts/Figure.tsx";
import { Move, Sees, type End } from "../parts/Move.tsx";
import type { Place } from "../parts/Orbit.tsx";
import { useOnce } from "../parts/use-once.ts";
import { amountWords } from "../format.ts";
import { go, PRIVATE, to } from "../route.ts";
import { failure } from "../words.ts";
import { Failed } from "./Failed.tsx";

const endOf = (dir: End["dir"], seen: End["seen"] = "hidden"): End => ({
  art: <Orb look="sea" size={90} />, name: "Blend test pool", sub: "Lending", dir, seen,
  ...(seen === "hidden" ? { label: "Outsiders don't see it's you" } : {}),
});
const RISK = "Test money. It can lose value.";

export function Lend({ wallet, back }: { wallet: Private; back: boolean }) {
  const lending = useLending(wallet);
  const { value, dismiss } = lending;
  const [text, setText] = useState("");
  const [busy, run] = useOnce();
  const going = [lending.out, lending.in].find((a) => a && !isOver(a.step)) ?? null;
  const ended = going ? null : lending.out ?? lending.in;

  if (going) return <Going action={going} />;
  if (ended?.step === "FAILED") {
    const which = ended.kind === "lendOut" ? "lendOut" : "lendIn";
    const close = () => void dismiss(which);
    return <Failed error={ended.error} end={endOf(which === "lendOut" ? "in" : "out", "none")} onFix={close} onClose={close} />;
  }
  if (ended) {
    const out = ended.kind === "lendOut";
    return (
      <Move end={endOf(out ? "in" : "out")} title={out ? "Back in private" : "Lent"} step="done"
        line={out ? `${amountWords(ended.amount, 1)} returned.` : `${amountWords(ended.amount, 1)} is in the Blend test pool.`}
        actions={<Press onClick={() => { void dismiss(out ? "lendOut" : "lendIn"); go(out ? PRIVATE : to("lend")); }}>Done</Press>}><Tick /></Move>
    );
  }

  const worth = value?.worth ?? null;
  const idle = value?.idle ?? null;
  if (!value || (worth === null && idle === null)) {
    const read = value !== null;
    return (
      <Move end={endOf("out", "none")} title="Lending" step="reading" warn={read}
        line={read ? "The network isn't answering, so what is lent can't be read." : "Reading what is lent…"}
        actions={<>
          {read && <Press onClick={() => void lending.refresh()}>Try again</Press>}
          <Press kind="plain" onClick={() => go(PRIVATE)}>Close</Press>
        </>}>
        <div className="pv-big"><Figure atoms={null} asset={1} coin={30} /></div>
      </Move>
    );
  }
  const lent = (worth ?? 0n) > 0n;
  const waits = !lent && (idle ?? 0n) > 0n;

  if (back && (lent || waits)) {
    return (
      <Move end={endOf("in")} title="Bring back" line="Into your private money." step="back"
        actions={<>
          <Press disabled={busy} onClick={() => run(lending.bringBack)}>Bring back all</Press>
          <Press kind="plain" onClick={() => go(to("lend"))}>Back</Press>
        </>}
        foot={<Sees>Anyone sees that address pay the pool.</Sees>}>
        <div className="pv-big"><Figure atoms={lent ? worth : idle} asset={1} coin={30} /><small>All of it</small></div>
      </Move>
    );
  }
  if (lent || waits) {
    return (
      <Move end={endOf("out")} title="Lending" line={RISK} step="lent"
        actions={<>
          <Press onClick={() => go(to("lend", "back"))}>Bring back</Press>
          <Press kind="plain" onClick={() => go(PRIVATE)}>Done</Press>
        </>}>
        <div className="pv-big">
          <Figure atoms={lent ? worth : idle} asset={1} coin={30} />
          <small>{lent ? "What it is worth now" : "Waiting at the lending address, not lent"}</small>
        </div>
        {lent && (idle ?? 0n) > 0n && <Note>{amountWords(idle!, 1)} more waits at the address. Bringing back takes it too.</Note>}
      </Move>
    );
  }

  const config = wallet.snapshot.config;
  if (config && !config.oneTimeAddressesOn) {
    return <Move end={endOf("out", "none")} title="Lending is off" line="Nothing was moved." warn actions={<Press onClick={() => go(PRIVATE)}>Done</Press>} />;
  }
  const held = wallet.snapshot.balances.find((b) => b.asset === 1);
  const available = held?.available ?? null;
  const amount = atomsOf(text);
  const short = amount !== null && available !== null && amount > available;
  const waiting = short && amount <= available + (held?.pending ?? 0n);
  const note = available === null ? "… private" : waiting ? "Some of it is still on its way." : short ? `Not enough. ${grouped(available)} XLM private.` : `${grouped(available)} XLM private`;
  return (
    <Move end={endOf("out")} title="Lend" line={`In a Blend test pool. ${RISK}`} step="amount"
      actions={<>
        <Press disabled={busy || amount === null || short || available === null} onClick={() => run(() => lending.lend(amount!))}>
          {amount === null ? "Lend" : `Lend ${amountWords(amount, 1)}`}
        </Press>
        {short && !waiting && <Press kind="ghost" onClick={() => go(to("put-in", String(amount - available!)))}>Put {grouped(amount - available!)} XLM in</Press>}
      </>}
      foot={short ? undefined : <Sees>{amount === null ? "Anyone sees what your lending address lends." : `Anyone sees your lending address lend ${amountWords(amount, 1)}.`} Sync knows it's you.</Sees>}>
      <Amount value={text} onChange={setText} asset={1} note={note} bad={short} />
      <Rows items={[["Bring back", "All at once, when the pool has cash"]]} />
      <Note>Your lending address stays the same, so what you lend there can be linked together.</Note>
    </Move>
  );
}

function Going({ action }: { action: ActionView }) {
  const out = action.kind === "lendOut";
  const trouble = action.error ? failure(action.error) : null;
  const at = out ? (action.step === "RETURNING" || action.step === "MERGING" || action.step === "PROVING" ? 1 : 0) : action.step === "LENDING" ? 1 : 0;
  return (
    <Move end={endOf(out ? "in" : "out")} title={out ? "Bringing it back" : "Lending it"} step={out ? "out" : "in"} busy warn={!!trouble}
      line={trouble ? `${trouble.title}. Still checking.` : "You can close this. It carries on."}
      actions={<Press onClick={() => go(PRIVATE)}>Done</Press>}>
      <Steps names={out ? ["Out of the pool", "Back in private"] : ["To your lending address", "Into the pool"]} at={at} />
    </Move>
  );
}

/** The place on the orbit, only once something is lent, waits there or is on its way. */
export function useLendPlace(wallet: Private): { place: Place | null; under: { href: string; text: string } | null } {
  const lending = useLending(wallet);
  const going = [lending.out, lending.in].find((a) => a && !isOver(a.step)) ?? null;
  const worth = lending.value?.worth ?? null;
  const idle = lending.value?.idle ?? null;
  const amount = (worth ?? 0n) > 0n ? worth : idle;
  if (!going && !((amount ?? 0n) > 0n)) return { place: null, under: null };
  const text = going ? (going.kind === "lendOut" ? "Coming back" : "On the way") : amountWords(amount!, 1);
  return {
    place: { slot: 4, href: to("lend"), name: "Lending", sub: text, art: <Orb look="sea" size={80} /> },
    under: going ? { href: to("lend"), text: going.kind === "lendOut" ? "Bringing back what you lent" : `Lending ${amountWords(going.amount, 1)}` } : null,
  };
}
