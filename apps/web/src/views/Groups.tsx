/** The home page: nothing chosen yet. A place to start a group, and money still held in groups one has left. */
import { useState } from "react";
import { lineProblem } from "../lib/plain.ts";
import { Notice, Pill } from "../ui/components.tsx";
import { Orb } from "../ui/Orb.tsx";
import { HeldGroups } from "./asset-groups/Held.tsx";
import { HeldGoals } from "./goals/HeldGoals.tsx";
import { startNewGroup } from "./new-group/Flow.tsx";

export function Groups() {
  const [name, setName] = useState("");
  const problem = lineProblem(name);
  return (
    <div className="groups-home">
      <header className="home-hero">
        <Orb look="halo" size={300} spin live />
        <h1>Choose a chat, or start a group</h1>
      </header>
      {/* Nothing is made here: the name goes on to the new group's page. */}
      <form className="home-new" aria-label="Start a group" onSubmit={(e) => { e.preventDefault(); if (!problem) startNewGroup(name); }}>
        <input aria-label="Name a new group" placeholder="Name a new group" autoComplete="off" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        <Pill type="submit" kind="pri" disabled={!!problem}>Continue</Pill>
        {problem && <Notice tone="warn">{problem}</Notice>}
      </form>
      <HeldGroups />
      <HeldGoals />
    </div>
  );
}
