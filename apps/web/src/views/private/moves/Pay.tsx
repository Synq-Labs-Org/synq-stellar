/** Paying a contact from private money: who, how much, one look at it, then the proof. */
import { useEffect, useState } from "react";
import { grouped } from "../../../lib/amount.ts";
import { api, ApiFailure } from "../../../lib/api.ts";
import { useResource } from "../../../lib/hooks.ts";
import { usePay, type Private } from "../../../lib/private/hooks.ts";
import type { AssetId } from "../../../lib/private/pins.ts";
import { isOver } from "../../../lib/private/types.ts";
import type { PeopleLive } from "../../../lib/usePeople.ts";
import { Face } from "../../../ui/Person.tsx";
import { Amount, atomsOf, CoinPick } from "../parts/Amount.tsx";
import { Note, Press, Rows, Who } from "../parts/Bits.tsx";
import { Move, Sees, type End } from "../parts/Move.tsx";
import { contactOf, contactsOf, type Contact } from "../parts/use.ts";
import { useOnce } from "../parts/use-once.ts";
import { amountWords, coinName } from "../format.ts";
import { keepChatWords } from "../chat-words.ts";
import { go, PRIVATE, to } from "../route.ts";
import { Failed } from "./Failed.tsx";
import { Underway } from "./Underway.tsx";

export function Pay({ wallet, people, personId }: { wallet: Private; people: PeopleLive; personId: string | null }) {
  const { action } = usePay(wallet);
  // Something under way is shown whatever the address says: one payment at a time.
  const moving = action && !isOver(action.step) ? action.personId : undefined;
  const person = moving ?? personId;
  // The address names them too, so that the answer is shown where the wait was.
  useEffect(() => { if (moving && moving !== personId) go(to("pay", moving)); }, [moving, personId]);
  if (!person) return <Choose people={people} />;
  return <PayPerson key={person} wallet={wallet} people={people} personId={person} />;
}

function Choose({ people }: { people: PeopleLive }) {
  const contacts = contactsOf(people);
  return (
    <Move title="Pay" line={contacts.length ? "Choose who gets it." : people.data ? "Add a contact first." : "Reading your contacts…"}
      actions={<Press kind="plain" onClick={() => go(PRIVATE)}>Back</Press>}>
      <ul className="pv-people">
        {contacts.map((c) => (
          <li key={c.userId}><a href={to("pay", c.userId)}><Face person={c} size={36} /><bdi>{c.displayName}</bdi></a></li>
        ))}
      </ul>
      {people.data && !contacts.length && <a className="pv-inline" href="#/people">Go to Contacts</a>}
    </Move>
  );
}

const endOf = (contact: Contact | null, personId: string, on: boolean): End => ({
  art: <Face person={contact ?? { userId: personId, displayName: "?", photo: null }} size={80} />,
  name: contact?.displayName ?? "A contact", sub: on ? "Contact" : "Not turned on", dir: "out", seen: on ? "hidden" : "none",
});

function PayPerson({ wallet, people, personId }: { wallet: Private; people: PeopleLive; personId: string }) {
  const { action, start, acceptNewKey, dismiss } = usePay(wallet);
  const [asset, setAsset] = useState<AssetId>(1);
  const [text, setText] = useState("");
  const [step, setStep] = useState<"amount" | "confirm" | "who">("amount");
  const [tell, setTell] = useState(true);
  const [busy, run] = useOnce();
  const contact = contactOf(people, personId);
  const name = contact?.displayName ?? "them";
  // Only whether they have a key: the engine checks the key itself before anything moves.
  const key = useResource(`private-key-${personId}`, (signal) => api("contactPrivateReceivingKey", { params: { userId: personId }, signal }), 20000);
  const notOn = key.error instanceof ApiFailure && key.error.code === "RESOURCE_NOT_FOUND";
  const mine = action && action.personId === personId ? action : null;
  const close = () => void dismiss();

  const off = (
    <Move end={endOf(contact, personId, false)} title={`${contact?.displayName ?? "They"} ${contact ? "hasn't" : "haven't"} turned it on`} line="They can't get private money yet."
      actions={<>
        {contact?.chatId && <Press onClick={() => { keepChatWords(contact.chatId!); close(); go(`#/people/chat/${contact.chatId}`); }}>Ask {name} to turn it on</Press>}
        <Press kind="ghost" onClick={() => { close(); go(`#/wallet/send/${personId}`); }}>Pay from account, in public</Press>
      </>} />
  );

  if (mine?.step === "FAILED") {
    if (mine.error?.code === "NO_RECEIVING_KEY") return off;
    const changed = mine.error?.code === "CONTACT_KEY_CHANGED";
    return <Failed error={mine.error} end={{ ...endOf(contact, personId, true), seen: "none" }} onClose={close}
      onFix={() => run(async () => { if (changed) await acceptNewKey(personId); await dismiss(); })} />;
  }
  if (mine) {
    return <Underway wallet={wallet} action={mine} end={endOf(contact, personId, true)} who={contact?.displayName ?? "them"} onClose={close}
      done={{ title: "Sent", line: `${amountWords(mine.amount, mine.asset)} to ${name}, confirmed.` }} />;
  }
  if (notOn) return off;

  const amount = atomsOf(text);
  const held = wallet.snapshot.balances.find((b) => b.asset === asset);
  const available = held?.available ?? null;
  const short = amount !== null && available !== null && amount > available;
  const waiting = short && amount <= available + (held?.pending ?? 0n);
  const end = endOf(contact, personId, true);
  // The choice of coin only where there is something of the second to pay with.
  const dollars = (wallet.snapshot.balances.find((b) => b.asset === 2)?.available ?? 0n) > 0n;
  const sees = <Sees onOpen={() => setStep("who")}>Outsiders don't see who or how much.</Sees>;

  if (step === "who") {
    return (
      <Move end={end} title="Who can see" step="who" actions={<Press kind="ghost" onClick={() => setStep("amount")}>Back</Press>}>
        <Who rows={[
          [contact?.displayName ?? "Them", "The amount. That it's you."],
          ["Anyone", "That the pool was used. Not who or how much."],
          ["Sync", tell ? `That you paid ${name}, when, and your network address. Not the amount.` : "That you sent something, when, and your network address. Not the amount or to whom."],
        ]} />
        <Note>With few people using it, someone may guess.</Note>
      </Move>
    );
  }
  if (step === "confirm" && amount !== null) {
    return (
      <Move end={end} title={`${amountWords(amount, asset)} to ${name}`} line="It can't be undone." step="confirm"
        actions={<>
          <Press disabled={busy || short} onClick={() => run(() => start({ personId, asset, amount, notice: tell }))}>Pay privately</Press>
          <Press kind="plain" disabled={busy} onClick={() => setStep("amount")}>Back</Press>
        </>}>
        <Rows items={[["From", "Private money"], ["Fee", "None"], ["Takes", "Under a minute"]]} />
        <label className="pv-toggle">
          <span>Tell {name} in chat<small>Sync learns you paid them. Not how much.</small></span>
          <input type="checkbox" role="switch" checked={tell} onChange={(e) => setTell(e.target.checked)} />
        </label>
      </Move>
    );
  }
  const note = available === null ? "… private" : waiting ? "Some of it is still on its way." : short ? `Not enough. ${grouped(available)} private.` : `${grouped(available)} private`;
  return (
    <Move end={end} title={`Pay ${name}`} step="amount" line={short ? undefined : "From your private money."}
      actions={<>
        <Press disabled={amount === null || short || available === null} onClick={() => setStep("confirm")}>Next</Press>
        {short && !waiting && <Press kind="ghost" onClick={() => go(to("put-in", String(amount - available)))}>Put {grouped(amount - available)} {coinName(asset)} in</Press>}
      </>}
      foot={short ? undefined : sees}>
      {dollars && <CoinPick value={asset} onChange={setAsset} />}
      <Amount value={text} onChange={setText} asset={asset} note={note} bad={short} />
      {short && !waiting && <Note>Putting in first is public.</Note>}
    </Move>
  );
}
