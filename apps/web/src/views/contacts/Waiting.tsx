/** What waits for the member, one at a time: a request to be a contact, or an invitation to a group. */
import type { People } from "@sync-stellar/schemas";
import { issuerPowers } from "../../lib/coins.ts";
import { expired } from "../../lib/invitations.ts";
import { dateTime, shortTime } from "../../lib/network.ts";
import { Confirm } from "../../ui/Confirm.tsx";
import { Icon } from "../../ui/icons.tsx";
import { callName, Names, Until } from "../../ui/Person.tsx";
import type { Actions } from "./actions.ts";
import { Disc } from "./Disc.tsx";
import { WhoSees } from "../who-sees/WhoSees.tsx";

export type Waits =
  | { kind: "request"; key: string; item: People["incoming"][number] }
  | { kind: "invitation"; key: string; item: People["invitations"][number] };

export const waitsOf = (data: People | null): Waits[] => [
  ...(data?.incoming.map((item): Waits => ({ kind: "request", key: item.requestId, item })) ?? []),
  ...(data?.invitations.map((item): Waits => ({ kind: "invitation", key: item.invitationId, item })) ?? []),
];

/** The words and buttons of one, the same on the card over the sky and in the list. */
export function WaitRow({ wait, busy, actions }: { wait: Waits; busy: boolean; actions: Actions }) {
  if (wait.kind === "request") {
    const { person, requestId, createdAt } = wait.item;
    const name = callName(person);
    return (
      <>
        <Disc person={person} size={44} />
        <div className="wait-words">
          <Names person={person} />
          <span className="muted">Wants to be a contact · <time dateTime={createdAt} title={dateTime(createdAt)}>{shortTime(createdAt)}</time></span>
        </div>
        <div className="wait-buttons">
          <button type="button" className="primary" disabled={busy} aria-label={`Accept ${name}`} onClick={() => void actions.accept(person, requestId)}>Accept</button>
          <button type="button" disabled={busy} aria-label={`Decline ${name}`} onClick={() => void actions.decline(person, requestId)}>Decline</button>
          <Confirm label="Block" name={`Block ${name}`} yes="Block" disabled={busy}
            question={`Block ${name}? They are not told, and their requests no longer reach you.`}
            onYes={() => void actions.blockRequest(person, requestId)} />
        </div>
      </>
    );
  }
  const i = wait.item;
  const over = busy || expired(i.expiresAt);
  return (
    <>
      <span className="group-mark" aria-hidden="true" />
      <div className="wait-words">
        <strong><bdi>{i.groupName}</bdi></strong>
        <span className="muted"><bdi>{i.person.displayName}</bdi> invited you. <Until at={i.expiresAt} /></span>
        <span className="muted">Joining opens the chat. It moves no money.</span>
        {i.holds === "EURC_ONLY" && <span className="muted">This group holds EURC. {issuerPowers("EURC")}</span>}
        <WhoSees about={{ kind: "join", name: i.groupName }} />
      </div>
      <div className="wait-buttons">
        <button type="button" className="primary" disabled={over} aria-label={`Join ${i.groupName}`} onClick={() => void actions.join(i)}>Join</button>
        <button type="button" disabled={over} aria-label={`Decline ${i.groupName}`} onClick={() => void actions.declineGroup(i)}>Decline</button>
      </div>
    </>
  );
}

export function Waiting({ waits, at, onNext, busy, actions }: { waits: readonly Waits[]; at: number; onNext: () => void; busy: boolean; actions: Actions }) {
  const wait = waits[at]!;
  return (
    <section className="waiting" aria-label="Waiting for you">
      <div className="waiting-one" key={wait.key}><WaitRow wait={wait} busy={busy} actions={actions} /></div>
      {waits.length > 1 && (
        <button type="button" className="waiting-next" aria-label={`Next waiting, ${at + 1}/${waits.length}`} onClick={onNext}>
          {at + 1}/{waits.length}<Icon name="right" size={12} />
        </button>
      )}
    </section>
  );
}
