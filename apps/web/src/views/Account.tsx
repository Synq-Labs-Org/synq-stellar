import { useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { Failure, Notice, TransactionLine } from "../ui/components.tsx";
import { rememberWhere } from "./SetUpPayments.tsx";

/**
 * A member's own account on chain: nothing that signs works without one. Shown only while it is missing, with the way
 * to make it, which comes back here.
 */
export function Account() {
  const [waiting, setWaiting] = useState(false);
  // A first payment creates the account too, so a missing one is asked about again while the notice is up.
  const [missing, setMissing] = useState(false);
  const account = useResource("account", (signal) => api("account", { signal }), waiting ? 4000 : missing ? 10000 : undefined);
  const deployment = account.data?.deployment;
  // Sent and not yet read back: asking again now could create a second one.
  const pending = !!deployment && !account.data?.smartAccount && deployment.transaction.finality !== "FAILED";
  useEffect(() => setWaiting(pending), [pending]);
  const gone = !!account.data && !account.data.smartAccount;
  useEffect(() => setMissing(gone), [gone]);

  if (account.data?.smartAccount) return null;
  return (
    <>
      <Failure error={account.error} what="Your account" />
      {account.data && (
        <Notice tone="warn">
          <p><strong>No wallet yet.</strong> Your deposits, approvals and withdrawals need one.</p>
          {pending
            ? <><p>Creating your account. This can take a minute.</p><TransactionLine transaction={deployment.transaction} title="Account creation" /></>
            : <div className="actions">
              <a className="button primary" href="#/setup" onClick={() => rememberWhere(location.hash)}>Create wallet</a>
            </div>}
        </Notice>
      )}
    </>
  );
}
