/**
 * Starting a group, one question to a screen: its name, what it will hold, who to add. Only "Create group" makes
 * anything, and it makes only the group: its contracts wait until everyone is in (asset-groups/SetUp.tsx). Once made,
 * the address carries the group's id, so that reloading or going back cannot make another.
 */
import { useEffect, useRef, useState } from "react";
import { api, ApiFailure } from "../../lib/api.ts";
import type { Mode } from "../../lib/asset-groups.ts";
import { chooseAssetGroup } from "../../lib/asset-groups-setup.ts";
import { issuerPowers } from "../../lib/coins.ts";
import { MODE_LOOK, rememberGroups, useGroupLook, useGroupMode } from "../../lib/group-look.ts";
import { useAction } from "../../lib/hooks.ts";
import { explain } from "../../lib/messages.ts";
import { useNarrow } from "../../lib/media.ts";
import { openWithOrb } from "../../lib/orb-flight.ts";
import { tabKeys } from "../../lib/tab-keys.ts";
import { lineProblem } from "../../lib/plain.ts";
import type { PeopleLive } from "../../lib/usePeople.ts";
import { Failure, Notice, Pill } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { Orb, type OrbLook } from "../../ui/Orb.tsx";
import { CoinCards } from "../asset-groups/parts.tsx";
import { AddStep } from "./AddStep.tsx";
import { Coins, reducedMotion } from "./Coins.tsx";
import "./new-group.css";

type Step = "name" | "hold" | "people";
const STEPS: readonly Step[] = ["name", "hold", "people"];
/** The colour spreads as the light arrives: this long after the coin sets off. */
const ARRIVES_MS = 620;
/** Keys of creations whose answer has not come. Kept past the page and a reload, so that asking again is one group. */
const creations = tabKeys("sync.new-group");

/** A name can go further only as one plain line with something in it. */
const usable = (name: string): boolean => !!name.trim() && !lineProblem(name);

/** From the home page: what was typed there goes with the reader, and nothing is made. */
export function startNewGroup(name: string): void {
  location.hash = "#/new";
  history.replaceState({ newGroup: name }, "");
}
const carried = (): string => {
  const name = (history.state as { newGroup?: unknown } | null)?.newGroup;
  return typeof name === "string" ? name : "";
};

export function NewGroupFlow({ groupId, me, people, onCreated }: {
  groupId: string | null; me: string; people: PeopleLive; onCreated: () => void;
}) {
  const [name, setName] = useState(carried);
  const [step, setStep] = useState<"name" | "hold">(() => (usable(carried()) ? "hold" : "name"));
  const [mode, setMode] = useState<Mode | null>(null);
  /** The name the server last refused as one of Sync's own. */
  const [kept, setKept] = useState<string | null>(null);
  const nameProblem = lineProblem(name) ?? (name.trim() === kept ? explain("GROUP_NAME_RESERVED") : null);
  const create = useAction(creations);
  const narrow = useNarrow();
  const shown: Step = groupId ? "people" : step;
  const madeMode = useGroupMode(groupId ?? "");
  const madeLook = useGroupLook(groupId ?? "");
  const holds = groupId ? madeMode : mode;
  const look: OrbLook = groupId ? (madeMode ? madeLook : "halo") : mode ? MODE_LOOK[mode] : "halo";
  /** The answer was lost: the group may or may not be there, so only the same request may be asked again. */
  const unsure = !groupId && !!create.error && !(create.error instanceof ApiFailure && create.error.refused);
  const locked = create.busy || unsure;
  const [glass, setGlass] = useState<OrbLook>(look);
  useEffect(() => {
    if (shown !== "hold" || reducedMotion()) { setGlass(look); return; }
    const arrives = setTimeout(() => setGlass(look), ARRIVES_MS);
    return () => clearTimeout(arrives);
  }, [look, shown]);

  // The plus, pressed while adding people to the last one, starts afresh.
  const [last, setLast] = useState(groupId);
  if (last !== groupId) {
    setLast(groupId);
    if (!groupId) { setName(""); setStep("name"); setMode(null); create.clear(); }
  }

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const stage = useRef<HTMLDivElement>(null);
  const pot = useRef<HTMLDivElement>(null);
  const glow = useRef<HTMLSpanElement>(null);
  // Each step begins at its question.
  useEffect(() => {
    document.documentElement.scrollTop = 0;
    stage.current?.querySelector<HTMLElement>(`[data-screen="${shown}"] [data-focus]`)?.focus({ preventScroll: true });
  }, [shown]);

  const close = (): void => { location.hash = "#/"; };
  const go = (next: "name" | "hold"): void => {
    create.clear();
    setStep(next);
  };

  const { busy } = create;
  useEffect(() => {
    if (shown === "people" || busy) return;
    const escape = (e: KeyboardEvent): void => {
      // Escape in the list beside the page belongs to the list.
      if (e.key !== "Escape" || e.defaultPrevented || (e.target as Element).closest?.(".sidebar")) return;
      close();
    };
    addEventListener("keydown", escape);
    return () => removeEventListener("keydown", escape);
  }, [shown, busy]);

  const make = (): void => {
    if (!mode || !usable(name)) return;
    const body = { name: name.trim(), holds: mode };
    void create.run(body, async (key) => {
      let group;
      try {
        group = await api("createGroup", { body, key });
      } catch (failure) {
        if (!(failure instanceof ApiFailure && failure.code === "GROUP_NAME_RESERVED")) throw failure;
        // Back to the question it answers, which takes the focus.
        setKept(body.name);
        setStep("name");
        return;
      }
      rememberGroups([{ id: group.id, holds: mode }]);
      chooseAssetGroup(group.id, { mode });
      onCreated();
      // Somebody who has gone elsewhere meanwhile is left there.
      if (!alive.current || location.hash !== "#/new") return;
      history.replaceState(null, "", `#/new/${group.id}`);
      dispatchEvent(new Event("hashchange"));
    });
  };

  const now = STEPS.indexOf(shown);
  /** Where a screen is: here, or waiting to one side. One that is not here takes no keys or clicks. */
  const screen = (name_: Step) => {
    const at = STEPS.indexOf(name_);
    return {
      className: `new-screen new-screen-${name_}`, "data-screen": name_, "data-pos": at === now ? "on" : at < now ? "before" : "after",
      inert: at !== now, "aria-hidden": at !== now || undefined,
    };
  };

  return (
    <div className="new-flow" ref={stage} data-step={shown} data-mode={holds ?? "none"}>
      <header className="new-bar">
        {shown === "hold"
          ? <button type="button" className="new-icon" disabled={locked} onClick={() => go("name")} aria-label="Back"><Icon name="left" size={18} /></button>
          : <span />}
        <span className="new-dots" aria-hidden="true">
          {STEPS.map((s) => <span key={s} data-on={s === shown ? "" : undefined} />)}
        </span>
        {shown !== "people"
          ? <button type="button" className="new-icon" disabled={busy} onClick={close} aria-label="Close"><Icon name="cross" size={16} /></button>
          : <span />}
      </header>
      <p className="sr-only" role="status">Step {now + 1} of 3</p>

      {/* One orb through all three, so that it is the same thing that goes on to the chat. */}
      <div className="new-pot" ref={pot} aria-hidden="true">
        <span className="new-glow" ref={glow} />
        <Orb look={glass} size={340} spin live zoom={narrow ? 0.5 : 0.66} />
      </div>

      <div {...screen("name")}>
        <form onSubmit={(e) => { e.preventDefault(); if (usable(name) && !nameProblem) go("hold"); }}>
          <h1 id="new-name-title">Name your group</h1>
          <input className="new-name" data-focus="" aria-labelledby="new-name-title" autoComplete="off" value={name} maxLength={80} readOnly={locked} aria-invalid={!!nameProblem || undefined} onChange={(e) => setName(e.target.value)} />
          {nameProblem && <Notice tone="warn">{nameProblem}</Notice>}
          <Pill type="submit" kind="pri" className="new-go" disabled={!usable(name) || !!nameProblem}>Continue</Pill>
        </form>
      </div>

      <div {...screen("hold")}>
        <h1 data-focus="" tabIndex={-1}>What will it hold?</h1>
        <p className="new-sub"><bdi>{name.trim()}</bdi></p>
        <CoinCards value={mode} onChange={(next) => { if (!locked) { create.clear(); setMode(next); } }} hideLegend />
        <div className="new-quiet">
          <p>You can’t change this later.</p>
          {mode === "EURC_ONLY" && <p className="euro-powers">{issuerPowers("EURC")}</p>}
        </div>
        <Pill kind="pri" className="new-go" disabled={busy || !mode} onClick={make}>{busy ? "Creating…" : "Create group"}</Pill>
        <div className="new-problem">
          <Failure error={create.error} what="Creating the group" />
          {unsure && <p className="new-quiet">Press Create group to try again. It will not make a second group.</p>}
        </div>
      </div>

      <div {...screen("people")}>
        {groupId && (
          <AddStep key={groupId} groupId={groupId} me={me} people={people}
            onDone={() => openWithOrb(pot.current?.querySelector<HTMLElement>(".orb") ?? null, `#/g/${groupId}/chat`)} />
        )}
      </div>

      <Coins stage={stage} orb={pot} glow={glow} mode={holds} moving={shown === "hold"} narrow={narrow} />
    </div>
  );
}
