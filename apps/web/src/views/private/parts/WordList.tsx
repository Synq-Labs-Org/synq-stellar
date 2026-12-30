/**
 * The 12 words, written straight into the page from a ref. They are never React state, an attribute or a prop's value,
 * and translation is off so that no service is handed them.
 */
import { useLayoutEffect, useRef, type RefObject } from "react";

export function WordList({ words }: { words: RefObject<readonly string[] | null> }) {
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const spans = list.current?.querySelectorAll<HTMLSpanElement>("li > span");
    spans?.forEach((span, i) => { span.textContent = words.current?.[i] ?? ""; });
    return () => spans?.forEach((span) => { span.textContent = ""; });
  });
  return (
    <ol ref={list} className="pv-words" translate="no" aria-label="Your 12 words">
      {Array.from({ length: 12 }, (_, i) => <li key={i}><small aria-hidden="true">{i + 1}</small><span /></li>)}
    </ol>
  );
}
