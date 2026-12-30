/** Restore from the 12 words. The words stay in their boxes: they are read at the press and never kept here. */
import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import type { Private } from "../../../lib/private/hooks.ts";
import type { PrivateError } from "../../../lib/private/errors.ts";
import { Move } from "../parts/Move.tsx";
import { Press } from "../parts/Bits.tsx";
import { Figure } from "../parts/Figure.tsx";
import { go, PRIVATE } from "../route.ts";
import { failure } from "../words.ts";

export function Restore({ wallet }: { wallet: Private }) {
  const { client, snapshot } = wallet;
  const form = useRef<HTMLFormElement>(null);
  const [error, setError] = useState<PrivateError | null>(null);
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState(false);
  const running = useRef(false);
  const boxes = () => [...(form.current?.querySelectorAll("input") ?? [])];
  // After the panel has taken the keyboard for its new heading, the wrong box takes it from there.
  useEffect(() => { if (error?.place) boxes()[error.place - 1]?.focus(); }, [error]);

  /** Several words pasted into one box fill it and the ones after. */
  const paste = (at: number) => (event: ClipboardEvent<HTMLInputElement>) => {
    const words = event.clipboardData.getData("text").trim().split(/\s+/);
    if (words.length < 2) return;
    event.preventDefault();
    const all = boxes();
    const from = words.length === 12 ? 0 : at;
    words.forEach((word, i) => { const box = all[from + i]; if (box) box.value = word; });
    all[Math.min(from + words.length, 11)]?.focus();
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (running.current || !client) return;
    const words = boxes().map((box) => box.value.trim().toLowerCase());
    if (words.some((word) => !word)) {
      boxes()[words.findIndex((word) => !word)]?.focus();
      return setError({ code: "RECOVERY_WORD_COUNT" });
    }
    running.current = true;
    setBusy(true);
    const refused = await client.restore(words.join(" ")) ?? null;
    running.current = false;
    setBusy(false);
    setError(refused);
    // Turned on although the network did not answer: the money is shown when it can be read.
    if (!refused || client.snapshot().status === "ON" && !refused.code.startsWith("RECOVERY")) {
      form.current?.reset();
      setFound(true);
    }
  }

  if (found) {
    const unread = snapshot.balances.every((b) => b.available === null);
    const publish = snapshot.receivingKey === "NOT_PUBLISHED" || snapshot.receivingKey === "DIFFERENT";
    // Other words than one's own can be perfectly good words: they open an empty wallet, which is not money found.
    const empty = !unread && snapshot.balances.every((b) => (b.available ?? 0n) + (b.pending ?? 0n) === 0n);
    return (
      <Move title={unread ? "Words accepted" : empty ? "No private money here" : "Found your money"} warn={empty}
        line={unread ? "The network isn't answering, so nothing is read yet." : empty ? "If you expected some, check the words. Money lent or in a group isn't counted here." : "Read from the network with your words."}
        actions={<>
          <Press onClick={() => go(PRIVATE)}>Done</Press>
          {publish && <Press kind="plain" onClick={() => void client?.publishKey()}>Let contacts pay these words</Press>}
        </>}>
        <div className="pv-big">{snapshot.balances.map((b) => <Figure key={b.asset} atoms={b.available} asset={b.asset} coin={30} />)}</div>
      </Move>
    );
  }
  const said = error && failure(error);
  return (
    <Move title={said ? said.title : "Enter your 12 words"} warn={!!said} step={said ? `bad-${error.code}-${error.place}` : "restore"}
      line={said ? said.line : "Type or paste them."}
      actions={<>
        <Press type="submit" form="pv-restore" disabled={busy}>{busy ? "Reading…" : "Restore"}</Press>
        {error?.place !== undefined && <Press kind="plain" onClick={() => { const box = boxes()[error.place! - 1]; box?.focus(); box?.select(); }}>Edit word {error.place}</Press>}
      </>}>
      <form id="pv-restore" ref={form} className="pv-words typed" translate="no" autoComplete="off" onSubmit={(e) => void submit(e)}>
        {Array.from({ length: 12 }, (_, i) => (
          <label key={i} className={error?.place === i + 1 ? "bad" : undefined}>
            <small aria-hidden="true">{i + 1}</small>
            <input type="text" aria-label={`Word ${i + 1}`} aria-invalid={error?.place === i + 1 || undefined} autoComplete="off" autoCorrect="off" autoCapitalize="none"
              spellCheck={false} data-1p-ignore data-lpignore="true" maxLength={40} onPaste={paste(i)} />
          </label>
        ))}
      </form>
    </Move>
  );
}
