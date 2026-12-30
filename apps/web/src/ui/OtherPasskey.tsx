/** "Use another passkey": offered beside an approval only when the member has another one that can sign it. */
import { api } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";

export function OtherPasskey({ used, disabled, onPick }: { used: string; disabled: boolean; onPick: (credentialId: string) => void }) {
  // When the list cannot be read, nothing is offered and the approval stands as prepared.
  const list = useResource("signing-passkeys", (signal) => api("passkeys", { signal }));
  const other = list.data?.passkeys.find((p) => p.credentialId !== used && p.active && p.ruleId !== null && !p.removed);
  if (!other) return null;
  return <button type="button" className="link" disabled={disabled} onClick={() => onPick(other.credentialId)}>Use another passkey</button>;
}
