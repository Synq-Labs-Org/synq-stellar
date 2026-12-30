/** A person's photo, or their initial on their star's colour. The name is always written beside it. */
import type { CSSProperties } from "react";
import type { Profile } from "@sync-stellar/schemas";
import { Face } from "../../ui/Person.tsx";
import { colourOf } from "./colours.ts";

export function Disc({ person, size = 40 }: { person: Pick<Profile, "userId" | "displayName" | "photo">; size?: number }) {
  if (person.photo !== null) return <Face person={person} size={size} />;
  const initial = (/[\p{L}\p{N}]/u.exec(person.displayName)?.[0] ?? "?").toUpperCase();
  return (
    <span className="disc" aria-hidden="true" data-initial={initial}
      style={{ "--c": colourOf(person.userId), width: size, height: size, fontSize: Math.round(size * 0.4) } as CSSProperties} />
  );
}
