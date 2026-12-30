/** An action that did not happen: the true line, one useful button or none, and a way out. */
import type { PrivateError } from "../../../lib/private/errors.ts";
import { Move, type End } from "../parts/Move.tsx";
import { Press } from "../parts/Bits.tsx";
import { go, PRIVATE, to } from "../route.ts";
import { failure, type Fix } from "../words.ts";

const LABELS: Record<Exclude<Fix, null>, string> = {
  retry: "Try again", putIn: "Put money in", turnOn: "Turn on", accept: "I checked, use the new key", ask: "Ask them to turn it on",
};

export function Failed({ error, end, onFix, onClose }: { error: PrivateError | null; end?: End | undefined; onFix: () => void; onClose: () => void }) {
  const said = failure(error);
  const fix = said.fix;
  return (
    <Move end={end} title={said.title} line={said.line} warn step={`failed-${error?.code}`}
      actions={<>
        {fix && <Press onClick={() => { if (fix === "putIn") { onClose(); go(to("put-in")); } else if (fix === "turnOn") go(to("turn-on")); else onFix(); }}>{LABELS[fix]}</Press>}
        <Press kind={fix ? "plain" : "pri"} onClick={() => { onClose(); go(PRIVATE); }}>Close</Press>
      </>} />
  );
}
