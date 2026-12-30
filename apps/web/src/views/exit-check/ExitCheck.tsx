/**
 * The exit check inside the orbit: a pill on the map, and, opened, the people around the group's orb with a line each.
 * A whole line could leave, a line cut short could not, a dashed one was not checked, no line has nothing in; each is
 * also said in words. It reports a rehearsal. Nothing here signs or sends anything.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { ExitReason } from "@sync-stellar/schemas";
import { Icon } from "../../ui/icons.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { crowd, seats, type ExitLayout, type Seat } from "./layout.ts";
import { fix, type Action, type ExitView, type Kind, type Person } from "./model.ts";
import {
  ACT, andMore, ENDS_SOON, LINE, message, moreLabel, NO_PASSKEY_FIX, NOT_TRIED, notInQueue, NOTHING_OF_YOURS, onlySees, PEOPLE_LABEL, personTitle,
  PILL, REASON, SOMEONE_LEFT, takeOutNow, TRYING_YOURS, TRUTH_RUNNING, WAYS, WAYS_TITLE, WHY, WORD,
} from "./words.ts";
import "./exit-check.css";

/** The one way in from the map. */
export function ExitPill({ view, onOpen }: { view: ExitView; onOpen: () => void }) {
  return (
    <button type="button" className="exit-pill" data-tone={view.tone} data-state={view.state} onClick={onOpen}>
      <i aria-hidden="true" />
      <b className="sr-only">{PILL}</b>{" "}
      <span>{view.title}</span>{" "}
      {view.when && <small>{view.when}</small>}
      <Icon name="right" size={14} />
    </button>
  );
}

type Open = { type: "person"; key: string; listed: boolean } | { type: "list" } | { type: "ways"; reason: ExitReason } | null;

export interface ExitOrbitProps {
  view: ExitView;
  layout: ExitLayout;
  asking: boolean;
  askFailed: "refused" | "lost" | null;
  onAsk: () => void;
  onBack: () => void;
}

function ActionButton({ action, asking, onAsk, onWays, quiet = false }: {
  action: Action; asking: boolean; onAsk: () => void; onWays: (reason: ExitReason) => void; quiet?: boolean;
}) {
  const kind = quiet ? "exit-quiet" : action.type === "ask" ? "pill pill-sur" : "pill pill-pri";
  if (action.type === "link") return <a className={kind} href={action.href}>{action.label}</a>;
  if (action.type === "ways") return <button type="button" className={kind} onClick={() => onWays(action.reason)}>{action.label}</button>;
  return <button type="button" className={kind} disabled={action.disabled || asking} aria-busy={asking} onClick={onAsk}>{action.label}</button>;
}

const initial = (name: string): string => (/[\p{L}\p{N}]/u.exec(name)?.[0] ?? "?").toUpperCase();


const Face = ({ name, kind }: { name: string; kind: Kind }) => (
  <span className="exit-face" data-kind={kind} aria-hidden="true">
    <span data-initial={initial(name)} />
    <svg viewBox="0 0 40 40" focusable="false"><circle cx="20" cy="20" r="19" /></svg>
  </span>
);

/** The line from the orb toward a person, ending short of their face. */
function Line({ seat, kind, layout, at }: { seat: Seat; kind: Kind; layout: ExitLayout; at: number }) {
  const dx = seat.x - layout.center.x;
  const dy = seat.y - layout.center.y;
  const length = Math.hypot(dx, dy);
  const from = layout.main / 2 + 6;
  const to = length - layout.r - 8;
  if (kind === "empty" || to <= from) return null;
  const point = (d: number) => ({ x: layout.center.x + (dx / length) * d, y: layout.center.y + (dy / length) * d });
  const start = point(from);
  const end = point(kind === "cant" ? from + (to - from) * 0.55 : to);
  const across = { x: (-dy / length) * 6, y: (dx / length) * 6 };
  return (
    <g data-kind={kind}>
      <line x1={start.x} y1={start.y} x2={end.x} y2={end.y} />
      {kind === "cant" && <line className="exit-cap" x1={end.x - across.x} y1={end.y - across.y} x2={end.x + across.x} y2={end.y + across.y} />}
      {kind === "checking" && (
        <circle className="exit-run" cx={start.x} cy={start.y} r="3" style={{ "--dx": `${end.x - start.x}px`, "--dy": `${end.y - start.y}px`, "--at": `${at * -0.3}s` } as CSSProperties} />
      )}
    </g>
  );
}

export function ExitOrbit({ view, layout, asking, askFailed, onAsk, onBack }: ExitOrbitProps) {
  const [open, setOpen] = useState<Open>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  const { shown, rest } = crowd(view.people);
  const places = seats(shown.length + (rest.length ? 1 : 0), layout);
  const person = open?.type === "person" ? view.people.find((p) => p.key === open.key) ?? null : null;
  const show = (key: string, listed = false) => setOpen({ type: "person", key, listed });
  const ways = (reason: ExitReason) => setOpen({ type: "ways", reason });
  const failed = askFailed === "refused" ? LINE.notStarted : askFailed === "lost" ? LINE.noAnswer : null;
  const restWords = (["cant", "unknown", "old", "checking", "could", "empty"] as const)
    .flatMap((kind) => { const n = rest.filter((p) => p.kind === kind).length; return n ? [`${n} ${WORD[kind].toLowerCase()}`] : []; }).join(", ");
  const style = (seat: Seat) => ({ left: seat.x, top: seat.y, "--r": `${layout.r}px`, "--room": `${Math.max(56, seat.room)}px` }) as CSSProperties;

  return (
    <div className="exit-orbit" data-state={view.state} data-narrow={layout.width < 560 ? "" : undefined}>
      <button type="button" className="exit-back" onClick={onBack}><Icon name="left" />{ACT.back}</button>
      <svg className="exit-lines" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} aria-hidden="true" focusable="false">
        <ellipse cx={layout.center.x} cy={layout.center.y} rx={layout.rx} ry={layout.ry} />
        {shown.map((p, i) => <Line key={p.key} seat={places[i]!} kind={p.kind} layout={layout} at={i} />)}
      </svg>
      <ul className="exit-people" aria-label={PEOPLE_LABEL}>
        {shown.map((p, i) => (
          <li key={p.key} style={style(places[i]!)} data-beside={places[i]!.beside ? "" : undefined}>
            <button type="button" aria-haspopup="dialog" onClick={() => show(p.key)}>
              <Face name={p.face} kind={p.kind} />
              <span className="exit-name">
                <bdi title={p.name}>{p.name}</bdi>{" "}
                <small data-kind={p.kind}>{p.word}</small>{" "}
                {p.amounts !== null && <span className="exit-mine">{p.amounts}</span>}
              </span>
            </button>
          </li>
        ))}
        {rest.length > 0 && (
          <li style={style(places.at(-1)!)} data-beside={places.at(-1)!.beside ? "" : undefined}>
            <button type="button" className="exit-more" aria-label={moreLabel(rest.length, restWords)} aria-haspopup="dialog" onClick={() => setOpen({ type: "list" })}>
              <span className="exit-face" aria-hidden="true"><span data-initial={`+${rest.length}`} /></span>
              <span className="exit-name"><bdi>{ACT.everyone}</bdi></span>
            </button>
          </li>
        )}
      </ul>
      <div className="exit-say" style={{ top: layout.say }}>
        <div role="status">
          <h2 ref={title} tabIndex={-1} data-tone={view.tone}>{view.title}</h2>
          {view.line && <p>{view.line}</p>}
          {failed && <p className="exit-failed">{failed}</p>}
        </div>
        {view.main && <ActionButton action={view.main} asking={asking} onAsk={onAsk} onWays={ways} />}
        {view.again && <ActionButton action={view.again} asking={asking} onAsk={onAsk} onWays={ways} quiet />}
        {view.truth && <p className="exit-truth">{view.truth}</p>}
      </div>

      {open?.type === "list" && (
        <Sheet title={ACT.everyone} onClose={() => setOpen(null)}>
          <ul className="exit-rows">
            {view.people.map((p) => (
              <li key={p.key}>
                <button type="button" onClick={() => show(p.key, true)}>
                  <Face name={p.face} kind={p.kind} />
                  <bdi>{p.name}</bdi>{" "}
                  <small data-kind={p.kind}>{p.word}</small>
                </button>
              </li>
            ))}
          </ul>
        </Sheet>
      )}
      {person && open?.type === "person" && (
        // Keyed, so that the keyboard starts again inside it and goes back to where it came from when it shuts.
        <PersonSheet key={person.key} person={person} view={view} asking={asking} onWays={ways}
          onAsk={() => { setOpen(null); onAsk(); }} onClose={() => setOpen(null)} onBack={open.listed ? () => setOpen({ type: "list" }) : undefined} />
      )}
      {open?.type === "ways" && (
        <Sheet title={WAYS_TITLE} onClose={() => setOpen(null)}>
          <p className="exit-lead">{REASON[open.reason]}</p>
          {WAYS[open.reason]?.map((text) => <p key={text} className="exit-text">{text}</p>)}
          {open.reason === "FEE_OVER_CEILING" && <a className="pill pill-pri" href={`#/g/${view.group}/vault?leave`}>{ACT.takeOut}</a>}
        </Sheet>
      )}
    </div>
  );
}

function PersonSheet({ person, view, asking, onAsk, onWays, onClose, onBack }: {
  person: Person; view: ExitView; asking: boolean; onAsk: () => void; onWays: (reason: ExitReason) => void; onClose: () => void; onBack: (() => void) | undefined;
}) {
  const { kind, me, name } = person;
  const first = person.reasons[0];
  const own = first ? fix(first, view.group) : null;
  const action: Action | null = !me ? (person.chat ? { type: "link", label: message(name), href: person.chat } : null)
    : kind === "cant" ? own
      : kind === "could" ? { type: "link", label: ACT.takeOut, href: `#/g/${view.group}/vault?leave` }
        : kind === "empty" ? { type: "link", label: ACT.addMoney, href: `#/g/${view.group}/funding` } : null;
  return (
    <Sheet title={name} onClose={onClose} onBack={onBack}>
      <h3 className="exit-head" data-kind={kind}>{personTitle(name, me, kind)}</h3>
      {person.amounts !== null && <p className="exit-amounts">{takeOutNow(person.amounts)}</p>}
      {first && <p className="exit-text">{REASON[first]}{person.reasons.length > 1 && <span className="exit-muted"> {andMore(person.reasons.length - 1)}</span>}</p>}
      {first === "NO_PASSKEY_RULE" && <p className="exit-text exit-muted">{NO_PASSKEY_FIX}</p>}
      {person.unqueued !== null && <p className="exit-text exit-muted">{notInQueue(person.unqueued)}</p>}
      {me && kind === "unknown" && person.why && <p className="exit-text">{WHY[person.why]}</p>}
      {me && kind === "empty" && <p className="exit-text">{NOTHING_OF_YOURS}</p>}
      {me && kind === "checking" && <p className="exit-text">{TRYING_YOURS}</p>}
      {!me && (kind === "could" || kind === "cant") && name !== SOMEONE_LEFT && <p className="exit-text exit-muted">{onlySees(name, kind === "cant" ? "why" : "amounts")}</p>}
      {person.endsSoon && <p className="exit-text exit-muted">{ENDS_SOON}</p>}
      {me && kind === "could" && view.notTried && <p className="exit-text exit-muted">{NOT_TRIED}</p>}
      <div className="exit-foot">
        {action && <ActionButton action={action} asking={asking} onAsk={onAsk} onWays={onWays} />}
        {view.recheck && <ActionButton action={view.recheck} asking={asking} onAsk={onAsk} onWays={onWays} quiet />}
        {(view.truth ?? (kind === "checking" ? TRUTH_RUNNING : null)) && <p className="exit-truth">{view.truth ?? TRUTH_RUNNING}</p>}
      </div>
    </Sheet>
  );
}
