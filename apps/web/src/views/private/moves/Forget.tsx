/** Forget private money on this device. The money stays in the pool; only the words bring it back. */
import { useRef, useState } from "react";
import type { Private } from "../../../lib/private/hooks.ts";
import { Move } from "../parts/Move.tsx";
import { Note, Press } from "../parts/Bits.tsx";
import { go, PRIVATE } from "../route.ts";

export function Forget({ wallet }: { wallet: Private }) {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [failed, setFailed] = useState(false);
  async function forget() {
    if (running.current || !wallet.client) return;
    running.current = true;
    setBusy(true);
    try {
      await wallet.client.forget();
      go(PRIVATE);
    } catch {
      setFailed(true);
      running.current = false;
      setBusy(false);
    }
  }
  return (
    <Move title="Forget on this device" line="You'll need your 12 words to come back."
      actions={<><Press disabled={busy} onClick={() => void forget()}>Forget</Press><Press kind="plain" onClick={() => go(PRIVATE)}>Back</Press></>}>
      <Note warn>Without the words the money can't be reached again. No reset.</Note>
      {failed && <Note warn>This browser couldn't forget it. Try again.</Note>}
    </Move>
  );
}
