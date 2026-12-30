/** A member's own invite link, for friends who are not on Sync yet. */
import { useState } from "react";
import { INVITE_LINK_DAYS, INVITE_LINK_PEOPLE } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { Failure, Pill, Section } from "../ui/components.tsx";
import { Confirm } from "../ui/Confirm.tsx";

export const inviteUrl = (token: string): string => `${location.origin}/#/invite/${token}`;

export function InviteLink() {
  const read = useResource("invite-link", (signal) => api("inviteLink", { signal }));
  const create = useAction();
  const revoke = useAction();
  // The token is given once and kept only here.
  const [made, setMade] = useState<string | null>(null);
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const [said, setSaid] = useState("");
  const link = read.data?.link ?? null;

  const make = async (): Promise<void> => {
    // Each press asks for a new link.
    const next = await create.run(crypto.randomUUID(), (key) => api("createInviteLink", { body: {}, key }));
    if (!next) return;
    const { token, ...rest } = next;
    setMade(token);
    setCopied(null);
    setSaid("The link is ready.");
    read.set({ link: rest });
  };
  const copy = (): void => {
    const done = navigator.clipboard?.writeText(inviteUrl(made!));
    if (!done) { setCopied("no"); return; }
    void done.then(() => setCopied("yes"), () => setCopied("no"));
  };

  return (
    <Section title="Invite a friend" card>
      <p>For someone who is not on Sync yet. When they sign up with your link, you get a contact request from them.</p>
      <Failure error={read.error} what="Your invite link" />
      {!!read.error && <button type="button" onClick={read.reload}>Try again</button>}
      {read.loading && !read.data && <p className="muted" role="status">Reading your invite link…</p>}
      {link && (
        <>
          <p><strong>Your link works until {dateTime(link.expiresAt)}.</strong> Used by {link.used} of {link.maxUses} people.</p>
          {made ? (
            <div className="field">
              <label htmlFor="invite-url">Your invite link</label>
              <input id="invite-url" readOnly value={inviteUrl(made)} onFocus={(e) => e.target.select()} />
              {copied === "no" && <span role="status">It could not be copied. Select the link and copy it.</span>}
            </div>
          ) : <p className="muted">A link is shown only when it is made. To get one to send, make a new one; the old one then stops working.</p>}
          <div className="person-actions">
            {made && <Pill icon={copied === "yes" ? "check" : "copy"} onClick={copy}>{copied === "yes" ? "Copied" : "Copy"}</Pill>}
            <button type="button" disabled={create.busy} onClick={() => void make()}>Make a new link</button>
            <Confirm label="Revoke" name="Revoke the invite link" question="Revoke it? Nobody can use it after this." yes="Revoke the link" disabled={revoke.busy}
              onYes={() => void revoke.run("revoke", async (key) => {
                await api("revokeInviteLink", { body: {}, key });
                setMade(null);
                setSaid("The link is revoked.");
                read.set({ link: null });
              })} />
          </div>
        </>
      )}
      {read.data && !link && (
        <>
          <p className="muted">A link works for {INVITE_LINK_DAYS} days, for at most {INVITE_LINK_PEOPLE} people. You can revoke it at any time.</p>
          <Pill kind="pri" icon="plus" disabled={create.busy} onClick={() => void make()}>Create invite link</Pill>
        </>
      )}
      <p className="sr-only" role="status">{said}</p>
      <Failure error={create.error} what="Creating the link" />
      <Failure error={revoke.error} what="Revoking the link" />
    </Section>
  );
}
