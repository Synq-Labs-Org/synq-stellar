/** Money leaving the pool, from the proof to the network's answer: the step list, not confirmed yet, and done. */
import type { ActionView } from "../../../lib/private/types.ts";
import type { Private } from "../../../lib/private/hooks.ts";
import { Move, type End } from "../parts/Move.tsx";
import { Press, Rows, Steps, Tick } from "../parts/Bits.tsx";
import { go, PRIVATE } from "../route.ts";
import { amountWords } from "../format.ts";
import { failure } from "../words.ts";
import { useOnce } from "../parts/use-once.ts";

const STEPS = ["Making the proof", "Sending", "Sent"] as const;

/** Sent, or maybe sent, with no answer yet. */
export const unsure = (action: ActionView): boolean =>
  action.step === "UNANSWERED" || (action.error !== null && (action.step === "SENDING" || action.step === "CONFIRMING"));

export function Underway({ wallet, action, end, who, done, onClose }: {
  wallet: Private; action: ActionView; end: End;
  /** Who or where it goes, as the lines name it. */
  who: string;
  done: { title: string; line: string; tick?: boolean };
  onClose: () => void;
}) {
  const [busy, run] = useOnce();
  const sum = amountWords(action.amount, action.asset);
  const leave = () => { onClose(); go(PRIVATE); };

  if (action.step === "DONE") {
    return (
      <Move end={end} title={done.title} line={done.line} step="done" actions={<Press onClick={leave}>Done</Press>}>
        {done.tick ? <Tick /> : <Steps names={STEPS} at={3} />}
      </Move>
    );
  }
  if (unsure(action)) {
    return (
      <Move end={end} title="Sent, not confirmed yet" line="Don't pay again. We'll keep checking." warn step="unsure"
        actions={<>
          <Press disabled={busy} onClick={() => run(async () => { await wallet.client?.tick(); })}>Check again</Press>
          <Press kind="plain" onClick={() => go(PRIVATE)}>Close</Press>
        </>}>
        <Rows items={[["To", <bdi key="who">{who}</bdi>], ["Amount", sum], ["State", action.error ? failure(action.error).title : "Waiting for the network"]]} />
      </Move>
    );
  }
  const sending = action.step === "SENDING" || action.step === "CONFIRMING";
  const fetching = wallet.snapshot.keyProgress;
  return (
    <Move end={end} busy step={sending ? "sending" : "proof"}
      title={sending ? "Sending" : "Keep this open"}
      line={sending ? `${sum} to ${who}.` : action.step === "MERGING" ? "First joining smaller amounts into one." : "Your device is doing the maths."}>
      <Steps names={STEPS} at={sending ? 1 : 0} small={!sending && fetching !== null && fetching < 1 ? `Fetching, ${Math.round(fetching * 100)}%` : undefined} />
    </Move>
  );
}
