/** The words again, only when asked for, and gone as soon as the page is looked away from. */
import { useEffect, useRef, useState } from "react";
import type { Private } from "../../../lib/private/hooks.ts";
import { Move } from "../parts/Move.tsx";
import { Note, Press } from "../parts/Bits.tsx";
import { WordList } from "../parts/WordList.tsx";
import { go, PRIVATE } from "../route.ts";

export function Words({ wallet }: { wallet: Private }) {
  const code = useRef<readonly string[] | null>(null);
  const [shown, setShown] = useState(false);
  const [refused, setRefused] = useState(false);
  const hide = () => { code.current = null; setShown(false); };
  useEffect(() => {
    const away = () => { if (document.visibilityState === "hidden") hide(); };
    document.addEventListener("visibilitychange", away);
    return () => { document.removeEventListener("visibilitychange", away); code.current = null; };
  }, []);
  async function show() {
    code.current = await wallet.client?.revealCode().catch(() => null) ?? null;
    setShown(!!code.current);
    setRefused(!code.current);
  }
  return (
    <Move title="Your 12 words" line="Anyone who has them can take your private money."
      actions={<>
        {shown ? <Press onClick={hide}>Hide</Press> : <Press onClick={() => void show()}>Show the words</Press>}
        <Press kind="plain" onClick={() => go(PRIVATE)}>Back</Press>
      </>}>
      {shown ? <WordList words={code} /> : <Note>Check that nobody can see your screen.</Note>}
      {refused && <Note warn>This browser couldn't read them.</Note>}
    </Move>
  );
}
