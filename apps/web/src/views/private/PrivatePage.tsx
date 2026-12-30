/**
 * The Private page. The orb is one element here; the address says which move is open, and each move brings its own line,
 * place and panel to it.
 */
import { useEffect } from "react";
import type { Private } from "../../lib/private/hooks.ts";
import { isOver } from "../../lib/private/types.ts";
import type { PeopleLive } from "../../lib/usePeople.ts";
import { Core } from "./parts/Core.tsx";
import { Glyph } from "./parts/Glyph.tsx";
import { Home } from "./Home.tsx";
import { Lens } from "./Lens.tsx";
import { Off } from "./Off.tsx";
import { Forget } from "./moves/Forget.tsx";
import { Group } from "./moves/Group.tsx";
import { Groups } from "./moves/GroupOrbit.tsx";
import { History, Received } from "./moves/History.tsx";
import { Lend } from "./moves/Lend.tsx";
import { Swap } from "./moves/Swap.tsx";
import { WayOut } from "./moves/WayOut.tsx";
import { Pay } from "./moves/Pay.tsx";
import { PutIn } from "./moves/PutIn.tsx";
import { TakeOut } from "./moves/TakeOut.tsx";
import { Restore } from "./moves/Restore.tsx";
import { TurnOn } from "./moves/TurnOn.tsx";
import { Words } from "./moves/Words.tsx";
import { go, parseMove, PRIVATE, type Move } from "./route.ts";
import { useDoneOnce } from "./parts/use-done-once.ts";
import "./private.css";

/** Where the orb stands. */
type View = "home" | "off" | "move" | "alone";

function viewOf(move: Move, status: string): View {
  if (status === "OFF") return move.move === "turn-on" || move.move === "restore" ? "alone" : "off";
  if (status !== "ON") return "home";
  if (move.move === "home") return "home";
  if (move.move === "group" || move.move === "swap" || move.move === "lend" || move.move === "way-out") return "move";
  return move.move === "put-in" || move.move === "take-out" || move.move === "received" || (move.move === "pay" && move.personId) ? "move" : "alone";
}

export function PrivatePage({ wallet, people, at }: { wallet: Private; people: PeopleLive; at: string | null }) {
  const move = parseMove(at);
  const { status, balances } = wallet.snapshot;
  const view = viewOf(move, status);
  // While something is spending, the notes it spends are held back and their change has not come. They are still the
  // member's own, so the orb keeps counting them rather than dropping to what is left over.
  const spending = Object.values(wallet.snapshot.actions).some((a) => a.kind !== "putIn" && !isOver(a.step));
  const counted = spending ? balances.map((b) => (b.available === null ? b : { ...b, available: b.available + (b.pending ?? 0n) })) : balances;
  useDoneOnce(wallet, move, at);
  // Nothing moves while the page is not looked at.
  useEffect(() => {
    const seen = () => document.documentElement.toggleAttribute("data-away", document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  useEffect(() => {
    if (move.move === "home") return;
    const back = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) go(PRIVATE); };
    addEventListener("keydown", back);
    return () => removeEventListener("keydown", back);
  }, [move.move]);

  return (
    <div className="pv" data-view={view}>
      <header className="pv-top">
        <a className="pv-back" href={view === "home" || view === "off" ? "#/wallet" : PRIVATE} aria-label={view === "home" || view === "off" ? "Back to Wallet" : "Back to Private"}><Glyph name="back" /></a>
        <h1>Private</h1>
        <span className="badge">Test money</span>
        {(view === "home" || view === "off") && <Lens on="private" />}
      </header>
      <Core status={status} balances={counted} />
      {view === "off" ? <Off /> : view === "home" ? <Home wallet={wallet} people={people} />
        : move.move === "turn-on" ? <TurnOn wallet={wallet} />
        : move.move === "restore" ? <Restore wallet={wallet} />
        : move.move === "words" ? <Words wallet={wallet} />
        : move.move === "forget" ? <Forget wallet={wallet} />
        : move.move === "put-in" ? <PutIn key={move.atoms} wallet={wallet} atoms={move.atoms} />
        : move.move === "take-out" ? <TakeOut wallet={wallet} />
        : move.move === "pay" ? <Pay wallet={wallet} people={people} personId={move.personId} />
        : move.move === "group" ? <Group key={move.groupId} wallet={wallet} groupId={move.groupId} part={move.part} />
        : move.move === "groups" ? <Groups wallet={wallet} />
        : move.move === "swap" ? <Swap wallet={wallet} />
        : move.move === "lend" ? <Lend wallet={wallet} back={move.back} />
        : move.move === "way-out" ? <WayOut wallet={wallet} />
        : move.move === "history" ? <History wallet={wallet} people={people} />
        : move.move === "received" ? <Received wallet={wallet} people={people} id={move.entry} />
        : null}
    </div>
  );
}
