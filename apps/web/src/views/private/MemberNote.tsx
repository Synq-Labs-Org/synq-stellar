/** On a group's own signing screens, for a member who signs with their private address. */
import { Notice, Pill } from "../../ui/components.tsx";
import type { Away } from "./member-signing.ts";

export function MemberNote({ away }: { away: Away | null }) {
  if (!away) return <p className="muted">Signed by this device with your private address. No passkey is asked for.</p>;
  return (
    <>
      <Notice tone="warn">{away.words}</Notice>
      {away.restore && <Pill kind="pri" href="#/wallet/private/restore">Restore from my words</Pill>}
    </>
  );
}
