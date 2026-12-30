/** What stands on a tab while the group is not open: the three-step mark, a figure, a title, one line and one thing to do. */
import type { ReactNode } from "react";
import type { Coin } from "../../../lib/asset-groups.ts";
import type { Phase } from "../../../lib/group-stage.ts";
import { grouped } from "../../../lib/amount.ts";
import { CoinMark } from "../../../ui/Coin.tsx";
import { RingFace } from "../parts.tsx";
import { useGroupPage } from "../context.ts";
import { OrbSlot } from "../orb.tsx";
import { sectionOf } from "../section.ts";
import { Faces, type Face } from "./faces.tsx";
import { Mark } from "./flow.tsx";

/** `atoms`: null where it cannot be read, undefined while it is being read. */
export type Figure = readonly [Coin, string | null | undefined];

const WORDS: Partial<Record<Phase, Partial<Record<"money" | "decisions" | "strategies", [string, string]>>>> = {
  gathering: { money: ["Not set up yet", "Money can come in once everyone signs."], decisions: ["No rules yet", "What the group agrees on will be here."], strategies: ["Resting", "Money rests here until the group lets the agent lend."] },
  "setting-up": { money: ["Setting up", "Money can come in once everyone signs."], decisions: ["Setting up", "What the group agrees on will be here."], strategies: ["Resting", "Money rests here until the group lets the agent lend."] },
  "no-rules": { money: ["Set up, no rules yet", "Money can come in once everyone signs."], decisions: ["No rules yet", "What the group agrees on will be here."], strategies: ["Resting", "Money rests here until the group lets the agent lend."] },
  signing: { money: ["Waiting to open", "Money can come in once everyone signs."], decisions: ["First rules proposed", "Each founder signs them."], strategies: ["Waiting to open", "Money rests here until the group lets the agent lend."] },
  signed: { money: ["Everyone signed", "One last step opens the group."], decisions: ["Everyone signed", "One last step opens the group."], strategies: ["Everyone signed", "One last step opens the group."] },
  empty: { money: ["Open, nothing in it", "Add money to start."], decisions: ["Everyone agreed", "The first rules are in force."], strategies: ["Resting", "Add money first."] },
  running: { money: ["The group is open", "Money is in it."], decisions: ["Everyone agreed", "The first rules are in force."], strategies: ["The group is open", "Money is in it."] },
};

export function TabStart({ strip, mark, phase, coins, figures, faces, count, words, children }: {
  /** In place of what the phase would say. */
  words?: readonly [string, string];
  strip: boolean; mark: 0 | 1 | 2; phase: Phase; coins: readonly Coin[] | null; figures?: readonly Figure[]; faces?: readonly Face[]; count?: string; children?: ReactNode;
}) {
  const { tab, members } = useGroupPage();
  if (strip) return <div className="start-strip"><Mark at={mark} />{children}</div>;
  const section = sectionOf(tab) === "decisions" ? "decisions" : sectionOf(tab) === "strategies" ? "strategies" : "money";
  const [title, line] = words ?? WORDS[phase]?.[section] ?? ["Getting started", ""];
  // With no vault yet there is nothing in it: the figures are 0.
  const shown = figures ?? coins?.map((c) => [c, "0"] as const) ?? [];
  // Around the rules to be: the members, ringed once they have signed.
  const around: readonly Face[] = faces ?? members.map((m) => ({ userId: m.userId, name: m.displayName }));
  return (
    <div className="start-tab">
      <Mark at={mark} />
      {section === "money" && (
        <OrbSlot size="large">
          {shown.map(([coin, atoms], i) => (
            <p key={coin} className={i === 0 ? "start-figure" : "start-figure small"} data-long={atoms && grouped(atoms).length > 9 ? (grouped(atoms).length > 16 ? "very" : "") : undefined}>
              <span>{atoms === undefined ? "…" : atoms === null ? "Not known" : grouped(atoms)}</span><CoinMark coin={coin} size={i === 0 ? 24 : 16} /><span className="sr-only">{coin}</span>
            </p>
          ))}
        </OrbSlot>
      )}
      {section === "decisions" && (
        <div className="start-round" aria-hidden="true">
          <div className="start-rule-figure"><span /><span /><span /></div>
          {around.map((f, i) => (
            <div key={f.userId} className="start-round-face" style={{ transform: `rotate(${(360 / around.length) * i}deg) translateY(-106px) rotate(${(-360 / around.length) * i}deg)` }}>
              <RingFace person={{ userId: f.userId, displayName: f.name }} size={36} signed={f.signed} />
            </div>
          ))}
        </div>
      )}
      {section === "strategies" && coins && (
        <div className="start-coin-figure" aria-hidden="true">{coins.map((c) => <CoinMark key={c} coin={c} size={56} />)}</div>
      )}
      <h2>{title}</h2>
      {line && <p className="start-line">{line}</p>}
      {faces && <div className="start-signed compact"><Faces label="Who has signed" people={faces} size={28} />{count && <span>{count}</span>}</div>}
      {children}
    </div>
  );
}
