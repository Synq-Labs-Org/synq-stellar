/** Three of the words, picked out from among others, to see that they were written down. */
import { useLayoutEffect, useRef, type RefObject } from "react";

export interface Question { place: number; options: readonly number[] }

const shuffled = <T,>(list: readonly T[]): T[] =>
  list.map((value) => [crypto.getRandomValues(new Uint32Array(1))[0]!, value] as const).sort((a, b) => a[0] - b[0]).map(([, value]) => value);

/** Three places of the twelve, each with its own word and two others, as places only. */
export function questions(): Question[] {
  const all = Array.from({ length: 12 }, (_, i) => i);
  return shuffled(all).slice(0, 3).sort((a, b) => a - b)
    .map((place) => ({ place, options: shuffled([place, ...shuffled(all.filter((i) => i !== place)).slice(0, 2)]) }));
}

export function Check({ words, ask, chosen, onChoose }: {
  words: RefObject<readonly string[] | null>; ask: readonly Question[]; chosen: readonly (number | undefined)[]; onChoose: (question: number, place: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    box.current?.querySelectorAll<HTMLButtonElement>("button").forEach((button) => {
      // The same word twice in a code reads the same: either of the two is then right.
      button.textContent = words.current?.[Number(button.dataset.place)] ?? "";
    });
  });
  return (
    <div ref={box} className="pv-check" translate="no">
      {ask.map((q, n) => (
        <div key={q.place} role="group" aria-label={`Word ${q.place + 1}`}>
          <small>Word {q.place + 1}</small>
          <div>
            {q.options.map((place) => <button key={place} type="button" data-place={place} aria-pressed={chosen[n] === place} onClick={() => onChoose(n, place)} />)}
          </div>
        </div>
      ))}
    </div>
  );
}
