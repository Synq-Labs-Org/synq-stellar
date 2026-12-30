/** Private money, not turned on. */
import { Press } from "./parts/Bits.tsx";
import { go, to } from "./route.ts";

export function Off() {
  return (
    <div className="pv-off">
      <h2>Private money</h2>
      <p>Pay contacts without the public seeing who or how much.</p>
      <Press onClick={() => go(to("turn-on"))}>Turn on</Press>
      <a href={to("restore")}>I have 12 words</a>
      <p className="pv-note">Test money only. Not audited.</p>
    </div>
  );
}
