/** "Add Sync to your phone" (design safety-01 to 03). */
import { useEffect, useState } from "react";
import { askToInstall, type InstallWay } from "../../lib/install.ts";
import { Pill } from "../../ui/components.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import "./safety.css";

export type InstallState = "offer" | "iphone" | "added";

export function InstallView({ state, onAdd, onClose }: { state: InstallState; onAdd: () => void; onClose: () => void }) {
  // The keyboard starts on the main act, not on the close button.
  useEffect(() => { document.querySelector<HTMLElement>(".money-sheet [data-autofocus]")?.focus(); }, [state]);
  return (
    <Sheet title="Add Sync to your phone" onClose={onClose}>
      {state !== "iphone" && <img className="safety-icon" src="/icons/icon-192.png" alt="" width="72" height="72" />}
      {state === "offer" && (
        <>
          <p className="safety-line muted">Opens like an app. Alerts can reach you.</p>
          <Pill kind="pri" data-autofocus onClick={onAdd}>Add to phone</Pill>
          <button type="button" className="safety-later" onClick={onClose}>Not now</button>
        </>
      )}
      {state === "iphone" && (
        <>
          <h3 className="safety-heading">Two taps in Safari</h3>
          <ol className="safety-steps">
            <li><i aria-hidden="true" /><span>Tap Share<small>The square with an arrow</small></span></li>
            <li><i aria-hidden="true" /><span>Tap Add to Home Screen</span></li>
          </ol>
          <Pill kind="sur" data-autofocus onClick={onClose}>Done</Pill>
        </>
      )}
      {state === "added" && (
        <>
          <p className="safety-heading safety-line">Sync is on your phone</p>
          {/* A link of our own: a Pill that is a link passes on neither the press nor the focus mark. */}
          <a className="pill pill-pri" href="#/alerts" data-autofocus onClick={onClose}>Choose alerts</a>
          <button type="button" className="safety-later" onClick={onClose}>Done</button>
        </>
      )}
    </Sheet>
  );
}

export function InstallSheet({ way, onClose }: { way: InstallWay; onClose: () => void }) {
  const [added, setAdded] = useState(false);
  const state = added || way === "installed" ? "added" : way === "iphone" ? "iphone" : "offer";
  return <InstallView state={state} onClose={onClose} onAdd={() => void askToInstall().then((yes) => (yes ? setAdded(true) : onClose()))} />;
}
