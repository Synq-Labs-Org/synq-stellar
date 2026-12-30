/** The two quiet entries on the account page: alerts, and adding Sync to a phone where the browser can. */
import { useState, useSyncExternalStore } from "react";
import { currentInstallWay, watchInstall } from "../../lib/install.ts";
import { InstallSheet } from "./InstallSheet.tsx";

export function SafetyActions() {
  const way = useSyncExternalStore(watchInstall, currentInstallWay);
  const [open, setOpen] = useState(false);
  return (
    <>
      <a className="button" href="#/alerts">Alerts</a>
      {(way === "prompt" || way === "iphone") && <button type="button" onClick={() => setOpen(true)}>Add to your phone</button>}
      {open && <InstallSheet way={way} onClose={() => setOpen(false)} />}
    </>
  );
}
