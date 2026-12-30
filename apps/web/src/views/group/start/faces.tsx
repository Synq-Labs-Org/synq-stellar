/** People as faces: who starts the group, who is invited, who has signed. What a ring shows is also written under it. */
import { Fragment, type ReactNode } from "react";
import { RingFace } from "../parts.tsx";

/** Names side by side, each kept to its own direction of writing. `last` stands before the last one. */
export const isolated = (names: readonly string[], last = " and "): ReactNode => names.map((name, i) => (
  <Fragment key={i}>{i > 0 && (i === names.length - 1 ? last : ", ")}<bdi>{name}</bdi></Fragment>
));

export interface Face { userId: string; name: string; note?: string; amber?: boolean; signed?: boolean | undefined; dim?: boolean }

export function Faces({ label, people, size = 56 }: { label: string; people: readonly Face[]; size?: number }) {
  return (
    <ul className="start-faces" aria-label={label}>
      {people.map((p) => (
        <li key={p.userId}>
          <RingFace person={{ userId: p.userId, displayName: p.name }} size={size} signed={p.signed} dim={!!p.dim} />
          <span className="start-face-name"><bdi>{p.name}</bdi></span>
          {p.note && <small className={p.amber ? "amber" : p.signed ? "green" : undefined}>{p.note}</small>}
        </li>
      ))}
    </ul>
  );
}
