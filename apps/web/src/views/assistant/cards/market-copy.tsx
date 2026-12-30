/** Whole selectable Stellar addresses with a sibling copy control so text sentences stay verbatim. */
import { useEffect, useRef, useState } from "react";
import { splitAddresses } from "./market-format.ts";

function CopyButton({ value }: { value: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const copy = async () => {
    if (timer.current !== null) clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
    timer.current = setTimeout(() => setState("idle"), 2000);
  };

  const label = state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy";
  return (
    <button type="button" className="sync-mkt-copy" onClick={copy} aria-label={`Copy address ${value}`}>
      {label}
    </button>
  );
}

/** One standalone address (as on an unknown coin card). Never cut with dots. */
export function WholeAddress({ address }: { address: string }) {
  return (
    <div className="sync-mkt-addr-row">
      <code className="sync-mkt-addr">{address}</code>
      <CopyButton value={address} />
    </div>
  );
}

/** A sentence that may hold whole Stellar addresses; copy controls sit outside the `<p>` so its text stays exact. */
export function SentenceWithAddresses({ text }: { text: string }) {
  const parts = splitAddresses(text);
  const addresses = parts.filter((p): p is { kind: "address"; value: string } => p.kind === "address");
  if (addresses.length === 0) return <p>{text}</p>;
  return (
    <div className="sync-mkt-addr-line">
      <p>
        {parts.map((part, i) =>
          part.kind === "address"
            ? <code key={i} className="sync-mkt-addr">{part.value}</code>
            : part.value,
        )}
      </p>
      <div className="sync-mkt-copy-group">
        {addresses.map((addr, i) => <CopyButton key={`${addr.value}-${i}`} value={addr.value} />)}
      </div>
    </div>
  );
}
