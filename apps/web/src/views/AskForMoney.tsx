/**
 * Asking a contact for money, on a page of its own, so that a card can open it filled. The form is the one the direct
 * chat has; who to ask is chosen here. Nothing is asked until the person presses the button.
 */
import { useState } from "react";
import { formatAtoms } from "../lib/amount.ts";
import { useDraftRead, useDraftRef, useFilling, type Applied, type OpenDraft } from "../lib/draft.ts";
import { shortTime } from "../lib/network.ts";
import type { AssetCode } from "../lib/payments.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import { Failure, Notice } from "../ui/components.tsx";
import { FillNote, Missing, NamedPerson, Wrote } from "../ui/Filled.tsx";
import { Icon } from "../ui/icons.tsx";
import { ExampleNotice } from "../ui/PayParts.tsx";
import { Face, Names } from "../ui/Person.tsx";
import { RequestForm, type RequestFill } from "../ui/RequestCards.tsx";
import "../styles/wallet.css";

const NOT_A_CONTACT = "You can ask a contact for money. Add this person under People first.";

export function AskForMoney({ people }: { people: PeopleLive }) {
  const draftRef = useDraftRef();
  // A new card starts a new form: nothing typed or filled for one is carried to another.
  return <Ask key={draftRef ?? "by hand"} draftRef={draftRef} people={people} />;
}

interface Filled {
  draft: OpenDraft<"REQUEST">;
  form: { asset: AssetCode | null; amount: string | null };
  person: { userId: string; username: string } | null;
}

function Ask({ draftRef, people }: { draftRef: string | null; people: PeopleLive }) {
  const contacts = people.data?.contacts ?? [];
  const [chosen, setChosen] = useState<string | null>(null);
  const [filled, setFilled] = useState<Filled | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  function fill(draft: OpenDraft<"REQUEST">): Applied {
    const asset = draft.coin.filled ? draft.coin.asset : null;
    // An amount is never filled without its coin.
    const amount = asset && draft.amount.filled && BigInt(draft.amount.atoms) > 0n ? formatAtoms(BigInt(draft.amount.atoms), 7) : null;
    const named = draft.person;
    const person = named.filled && contacts.some((c) => c.userId === named.userId && c.username === named.username) ? { userId: named.userId, username: named.username } : null;
    if (person) setChosen(person.userId);
    setFilled({ draft, form: { asset, amount }, person });
    const count = [asset, amount, person].filter((v) => v !== null).length;
    return count === 3 ? "filled" : count === 0 ? "nothing" : "partly";
  }
  const read = useDraftRead(draftRef);
  const { note, touched } = useFilling({ read, kind: "REQUEST", ready: !!people.data || !!people.error, apply: fill });

  /** The words stand only for the person they named, under the username they named. */
  const named = !!filled?.person && chosen === filled.person.userId;
  const person = contacts.find((c) => c.userId === chosen && (!named || c.username === filled!.person!.username));
  const noPerson = !filled || person ? null
    : !filled.draft.person.filled ? filled.draft.person.sentence
      : !filled.person ? (people.error ? "Your contacts could not be read, so nobody is filled in." : NOT_A_CONTACT) : null;
  const choose = (userId: string | null) => { touched(); setChosen(userId); };

  const [fillForm, setFillForm] = useState<{ for: Filled; value: RequestFill } | null>(null);
  // Made once for each draft, so that the form takes it in once.
  if (filled && fillForm?.for !== filled) {
    const { coin, amount } = filled.draft;
    setFillForm({
      for: filled,
      value: {
        ...filled.form,
        assetNote: coin.filled ? <Wrote words={coin.words} /> : <Missing sentence={coin.sentence} />,
        amountNote: !amount.filled ? <Missing sentence={amount.sentence} />
          : <Wrote words={amount.words} {...(amount.readAt ? { more: `All of your ${filled.form.asset} when this was read, ${shortTime(amount.readAt)}` } : {})} />,
      },
    });
  }

  return (
    <div className="wallet-page narrow">
      <h1>Ask for money</h1>
      <a className="link" href="#/wallet">Back to Wallet</a>
      <ExampleNotice />
      {sent ? (
        <Notice>
          <p role="status">Request sent. Asking moves no money.</p>
          <a className="link" href={`#/wallet/requests/${sent}`}>See the request</a>
        </Notice>
      ) : (
        <>
          <FillNote note={note} />
          <Failure error={people.error} what="Your contacts" />
          <h2 className="sub">Who from?</h2>
          {noPerson && <Missing sentence={noPerson} />}
          {person && named && filled?.draft.person.filled ? (
            <NamedPerson person={person} words={filled.draft.person.words} lastPaidAt={filled.draft.person.lastPaidAt} onOther={() => choose(null)} />
          ) : person ? (
            <div className="filled-person">
              <Face person={person} size={44} />
              <Names person={person} />
              <button type="button" className="link" onClick={() => choose(null)}>Choose someone else</button>
            </div>
          ) : contacts.length > 0 ? (
            <ul className="send-people" aria-label="Contacts">
              {contacts.map((c) => (
                <li key={c.userId}>
                  <button type="button" onClick={() => choose(c.userId)}><Names person={c} /><Icon name="right" size={14} /></button>
                </li>
              ))}
            </ul>
          ) : people.data ? <p className="muted">You have no contacts yet. <a className="link" href="#/people">Add somebody</a></p>
            : <p className="muted" role="status">Reading your contacts…</p>}
          <RequestForm personId={person?.userId ?? null} filled={fillForm?.value ?? null} onTouch={touched} onSent={setSent} />
        </>
      )}
    </div>
  );
}
