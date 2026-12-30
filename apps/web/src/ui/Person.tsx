/** A person, shown. Every name here is text from a stranger: isolated, never markup, cut without hiding the username. */
import { until } from "../lib/invitations.ts";
import { useState, type ReactNode } from "react";
import type { Profile } from "@sync-stellar/schemas";
import { Avatar } from "./icons.tsx";
import "../styles/people.css";

export const photoUrl = (userId: string, version: number): string => `/v1/users/${encodeURIComponent(userId)}/photo?v=${version}`;

/** The photo, or the coloured initial when there is none or it cannot be read. The name is always written beside it. */
export function Face({ person, size = 48 }: { person: Pick<Profile, "userId" | "displayName" | "photo">; size?: number }) {
  const [broken, setBroken] = useState<number | null>(null);
  if (person.photo !== null && broken !== person.photo) {
    return <img className="face" src={photoUrl(person.userId, person.photo)} alt="" width={size} height={size} onError={() => setBroken(person.photo)} />;
  }
  return <Avatar name={person.displayName} seed={person.userId} size={size} />;
}

export function Names({ person }: { person: Pick<Profile, "username" | "displayName"> }) {
  return (
    <span className="names">
      <bdi className="who">{person.displayName}</bdi>
      {person.username ? <bdi className="handle">@{person.username}</bdi> : <span className="handle">No username yet</span>}
    </span>
  );
}

export function PersonRow({ person, children, note }: { person: Profile; children?: ReactNode; note?: ReactNode }) {
  return (
    <div className="person">
      <Face person={person} />
      <div className="person-text"><Names person={person} />{note}</div>
      {children && <div className="person-actions">{children}</div>}
    </div>
  );
}

/** What to call someone in a button's name. */
export const callName = (person: Pick<Profile, "username" | "displayName">): string => (person.username ? `@${person.username}` : person.displayName);

/** How long an invitation stays open. */
export function Until({ at }: { at: string | undefined }) {
  const shown = until(at);
  return shown && <span title={shown.exact}>{shown.text}</span>;
}
