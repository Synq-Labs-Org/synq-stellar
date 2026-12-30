/** A section as the app shows it under the header today: its title, the pages beside it, and what cannot be read. */
import type { ReactNode } from "react";
import { Failure, Notice } from "../../ui/components.tsx";
import type { Tab } from "../Group.tsx";
import { useGroupPage } from "./context.ts";
import { SectionTitle } from "./title.tsx";

/** The page title of each section, also shown while a group is being read. */
export const TITLES: Partial<Record<Tab, string>> = {
  moves: "Decisions", mandate: "Decisions", preferences: "Decisions", funding: "Deposit", vault: "Money",
  strategies: "Strategies", activity: "Activity", members: "Members",
};
const DECIDING = "What the agent may do, and what the group still has to agree on.";
/** The line under a page's title, where it has one. */
const LEADS: Partial<Record<Tab, string>> = {
  moves: DECIDING, mandate: DECIDING, preferences: DECIDING,
  strategies: "Where the group’s money works, and what is proposed next.",
};
/** Sections that share one place in the navigation are switched between under the page title. */
const SIBLINGS: readonly (readonly [Tab, string])[][] = [
  [["vault", "Vault"], ["funding", "Funding"]],
  [["mandate", "Mandate"], ["preferences", "Preferences"], ["moves", "Proposed moves"]],
];

export function OldSection({ children }: { children: ReactNode }) {
  const { groupId, tab, name, stream, detail } = useGroupPage();
  const siblings = SIBLINGS.find((list) => list.some(([t]) => t === tab));
  return (
    <>
      <SectionTitle title={TITLES[tab] ?? <bdi>{name}</bdi>} lead={LEADS[tab]} />
      {siblings && (
        <nav className="subnav" aria-label="Within this section">
          {siblings.map(([t, label]) => <a key={t} href={`#/g/${groupId}/${t}`} aria-current={t === tab ? "page" : undefined}>{label}</a>)}
        </nav>
      )}
      {stream === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>}
      <Failure error={detail.error} what="Group" />
      <div className={`content content-${tab}`}>{children}</div>
    </>
  );
}
