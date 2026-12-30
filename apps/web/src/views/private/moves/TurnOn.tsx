/** Off, the 12 words, three of them checked, then the receiving key published with the passkey. */
import { useEffect, useRef, useState } from "react";
import type { Private } from "../../../lib/private/hooks.ts";
import { Move } from "../parts/Move.tsx";
import { Note, Press, Tick } from "../parts/Bits.tsx";
import { Check, questions, type Question } from "../parts/Check.tsx";
import { WordList } from "../parts/WordList.tsx";
import { go, PRIVATE, to } from "../route.ts";
import { failure } from "../words.ts";

const RISK = "Test network. Not audited. If the maths is broken, money in the pool can be lost.";

/** That words were shown in this tab and never used. No word, and nothing made from one, is kept. */
const SHOWN = "sync-private-words-shown";
const shownBefore = (): boolean => { try { return sessionStorage.getItem(SHOWN) !== null; } catch { return false; } };
const noteShown = (on: boolean): void => { try { if (on) sessionStorage.setItem(SHOWN, "1"); else sessionStorage.removeItem(SHOWN); } catch { /* nothing is said then */ } };

export function TurnOn({ wallet }: { wallet: Private }) {
  const { client, snapshot } = wallet;
  const code = useRef<readonly string[] | null>(null);
  const ask = useRef<readonly Question[]>([]);
  const [step, setStep] = useState<"words" | "check">("words");
  const [chosen, setChosen] = useState<(number | undefined)[]>([]);
  const [made, setMade] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  // Read before these words are made: a reload, or coming back here, makes others.
  const [again] = useState(shownBefore);
  const off = snapshot.status === "OFF";

  useEffect(() => {
    if (!off || code.current || !client) return;
    code.current = client.newCode();
    ask.current = questions();
    noteShown(true);
    setMade(true);
  }, [client, off]);
  useEffect(() => () => { code.current = null; }, []);

  const right = ask.current.length === 3 && ask.current.every((q, i) => chosen[i] !== undefined && code.current?.[chosen[i]!] === code.current?.[q.place]);
  const wrong = chosen.filter((c) => c !== undefined).length === 3 && !right;

  async function publish() {
    if (running.current || !client) return;
    running.current = true;
    setBusy(true);
    const refused = client.snapshot().status === "ON" ? null : await client.keepCode();
    if (!refused) {
      noteShown(false);
      await client.publishKey();
      code.current = null;
    }
    running.current = false;
    setBusy(false);
  }

  // While the one press is still being worked on the three words stay, so that nothing asks to be pressed again.
  if (snapshot.status === "ON" && !(busy && step === "check")) {
    if (snapshot.receivingKey === "PUBLISHED") {
      return (
        <Move title="Private money is on" line="Your contacts can now pay you privately."
          actions={<><Press onClick={() => go(to("put-in"))}>Put money in</Press><Press kind="plain" onClick={() => go(PRIVATE)}>Later</Press></>}>
          <Tick />
          <Note>{RISK}</Note>
        </Move>
      );
    }
    const said = snapshot.error && failure(snapshot.error);
    return (
      <Move title={said ? said.title : "One more press"} warn={!!said} step="publish" line={said ? said.line : "Your passkey lets contacts pay you privately."}
        actions={<><Press disabled={busy} onClick={() => void publish()}>Turn on with passkey</Press><Press kind="plain" onClick={() => go(PRIVATE)}>Later</Press></>} />
    );
  }

  if (step === "words") {
    return (
      <Move title="Write these down" line="Lose them and your private money is gone. No reset."
        actions={<Press disabled={!made} onClick={() => setStep("check")}>I've written them</Press>}>
        {again && <Note warn>These are new words. The earlier ones don't count.</Note>}
        <WordList words={code} />
      </Move>
    );
  }
  const said = snapshot.error && failure(snapshot.error);
  return (
    <Move title="Check three words" warn={!!said} {...(said ? { line: `${said.title}. ${said.line}` } : {})} step="check"
      actions={<><Press disabled={!right || busy} onClick={() => void publish()}>{busy ? "Turning on…" : "Turn on with passkey"}</Press><Press kind="plain" disabled={busy} onClick={() => setStep("words")}>Show the words</Press></>}>
      <Check words={code} ask={ask.current} chosen={chosen} onChoose={(n, place) => setChosen((before) => Object.assign([...before], { [n]: place }))} />
      <div role="status">{wrong && <Note warn>Not those. Look at what you wrote.</Note>}</div>
    </Move>
  );
}
