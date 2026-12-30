/**
 * The ways to stop: pause the group, stop the agent. It needs only the group's contracts: no reading of rules, balances,
 * prices or the agent has to answer for it to be offered. What is done already is not offered again.
 */
import { Notice } from "../../../ui/components.tsx";
import { Sheet } from "../../../ui/Sheet.tsx";
import { Glyph } from "./Figures.tsx";
import { usePrivateMember } from "../../private/moves/GroupData.tsx";

function Choice({ name, line, glyph, onClick }: { name: string; line: string; glyph: string; onClick: () => void }) {
  return (
    <button type="button" className="stop-choice" onClick={onClick}>
      <span className="decide-glyph" aria-hidden="true"><Glyph d={glyph} size={20} /></span>
      <span><span>{name}</span><small>{line}</small></span>
    </button>
  );
}

export function StopSheet({ paused, stopped, onPause, onStop, onClose, member = "" }: {
  paused: boolean; stopped: boolean; onPause: () => void; onStop: () => void; onClose: () => void;
  /** The address the group knows the reader by, to say how they sign. */
  member?: string;
}) {
  const privately = usePrivateMember(member);
  return (
    <Sheet title="Stop" onClose={onClose}>
      <div className="stop-sheet">
        {paused ? <Notice tone="warn">The group is paused.</Notice>
          : <Choice name="Pause the group" line="Nothing new goes in or out to pools." glyph="M6 4v8M10 4v8" onClick={() => { onClose(); onPause(); }} />}
        {stopped ? <Notice tone="warn">The agent is stopped.</Notice>
          : <Choice name="Stop the agent" line="It moves nothing from now on." glyph="M4.5 4.5h7v7h-7z" onClick={() => { onClose(); onStop(); }} />}
        <p className="stop-leave">Everyone can still leave.<br />Only new signed rules start it again.</p>
        <p className="muted">Either takes one member&apos;s {privately ? "signature, made by this device with your private address" : "passkey"}, no money and no fee.</p>
      </div>
    </Sheet>
  );
}

/** The button that opens it. Gone only when there is nothing left to stop. */
export function StopButton({ paused, stopped, onOpen, label = "Stop" }: { paused: boolean; stopped: boolean; onOpen: () => void; label?: string }) {
  if (paused && stopped) return null;
  return <button type="button" className="decide-link" onClick={onOpen}><Glyph d="M4.5 4.5h7v7h-7z" size={14} />{label}</button>;
}
