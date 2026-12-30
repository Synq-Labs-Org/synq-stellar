/** The switch between the two wallets. There only where private money is. Until that is known its room is kept, so that
 * nothing under it moves when it arrives. */
import { useContext } from "react";
import { PrivateContext, usePresent } from "./context.ts";
import { PRIVATE } from "./route.ts";
import "./private.css";

export function Lens({ on }: { on: "wallet" | "private" }) {
  const found = useContext(PrivateContext);
  const present = usePresent();
  if (!found || found.absent) return null;
  return (
    <nav className="pv-lens" aria-label="Which money" style={present ? undefined : { visibility: "hidden" }}>
      <a href="#/wallet" aria-current={on === "wallet" ? "page" : undefined}>Wallet</a>
      <a href={PRIVATE} aria-current={on === "private" ? "page" : undefined}>Private</a>
    </nav>
  );
}
