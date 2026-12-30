/**
 * A group's page: the chat with its orb at the side, and the same page with the orb come out into its orbit. It stays
 * mounted between the two, so going from one address to the other is the animation. Everything is placed once from the
 * page's measured size; during the motion only transforms, opacity and filters change and nothing is rendered per frame.
 * The one thing read per frame is where the orb has got to, so that its glass can lag behind as it is carried.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { ChatEvent } from "@sync-stellar/schemas";
import { coinsOf } from "../../lib/asset-groups.ts";
import { useNarrow } from "../../lib/media.ts";
import { follow } from "../../lib/orb-follow.ts";
import { messageText } from "../../lib/events.ts";
import { isNotice } from "../../lib/leaving.ts";
import { layoutOrbit, ORB, pageGeometry, type PageGeometry } from "../../lib/orbit.ts";
import type { StreamState } from "../../lib/stream.ts";
import type { Names } from "../../types.ts";
import { CoinMark } from "../../ui/Coin.tsx";
import { Avatar, Icon } from "../../ui/icons.tsx";
import { useGroupLook } from "../../lib/group-look.ts";
import { Orb, type Carry } from "../../ui/Orb.tsx";
import { useMoneyLinks } from "../../ui/Shell.tsx";
import { Chat } from "../Chat.tsx";
import { ExitOrbit, ExitPill } from "../exit-check/ExitCheck.tsx";
import { exitLayout } from "../exit-check/layout.ts";
import { useExitPanel } from "../exit-check/useExitPanel.ts";
import { orbitItems, OrbitPlaces, PlaceNotes, useWaiting, Waiting } from "../Map.tsx";
import type { Money, Node } from "./money.tsx";
import "../../styles/orbit.css";

const UP = 1000;
const DOWN = 900;
const EASE = "cubic-bezier(.66, 0, .16, 1)";

const reduced = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The scale an element is at now, part way through a motion or not. */
function scaleNow(element: HTMLElement, fallback: number): number {
  const value = getComputedStyle(element).transform;
  const matrix = /^matrix\(([^,]+),/.exec(value);
  const own = /scale\(([^)]+)\)/.exec(value);
  return Number(matrix?.[1] ?? own?.[1]) || fallback;
}

/** The size of the page, the height of its header and, on a phone, of the orb's row, read when they change. */
function useSize(room: React.RefObject<HTMLDivElement | null>, head: React.RefObject<HTMLDivElement | null>, row: React.RefObject<HTMLDivElement | null>) {
  const [size, setSize] = useState({ width: 1140, height: 900, header: 70, row: 76, measured: false });
  useLayoutEffect(() => {
    const read = (): void => {
      const box = room.current?.getBoundingClientRect();
      if (!box?.width) return;
      const header = Math.round(head.current?.offsetHeight ?? 70);
      const rowHeight = Math.round(row.current?.offsetHeight ?? 76);
      setSize((was) => (was.width === Math.round(box.width) && was.height === Math.round(box.height) && was.header === header && was.row === rowHeight && was.measured
        ? was : { width: Math.round(box.width), height: Math.round(box.height), header, row: rowHeight, measured: true }));
    };
    read();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(read);
    for (const element of [room.current, head.current, row.current]) if (element) observer.observe(element);
    return () => observer.disconnect();
  }, [room, head, row]);
  return size;
}

export interface RoomProps {
  groupId: string;
  /** The group's header, which stands over the page and belongs to the whole group. */
  head: React.RefObject<HTMLDivElement | null>;
  open: boolean;
  me: string;
  money: Money;
  events: readonly ChatEvent[];
  names: Names;
  colours: ReadonlyMap<string, number>;
  onPosted: (event: ChatEvent) => void;
  stream: StreamState;
  /** Whether this group's money is in USDC, XLM or both: nothing waits and no shares of others are listed. */
  coins: boolean;
  /** Said over the page, such as interrupted live updates or a failed read. */
  alerts: ReactNode;
  unread?: ReactNode;
}

export function Room(props: RoomProps) {
  const { groupId, head, open, money, events, me, names, coins, stream } = props;
  const narrow = useNarrow();
  const room = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const lift = useRef<HTMLDivElement>(null);
  const orb = useRef<HTMLButtonElement>(null);
  const orbit = useRef<HTMLElement>(null);
  const size = useSize(room, head, row);
  const [picked, setPicked] = useState<string | null>(null);
  const [everOpen, setEverOpen] = useState(open);
  if (open && !everOpen) setEverOpen(true);

  const geometry: PageGeometry = useMemo(() => pageGeometry(size.width, size.height, size.header, narrow), [size.width, size.height, size.header, narrow]);
  const items = orbitItems(money);
  const layout = layoutOrbit(items, geometry);
  const node = money.places.find((p) => p.key === picked) ?? null;
  // The exit check, when opened, takes the orbit: the orb moves to stand among the people.
  const exit = useExitPanel(open, money.places.some((p) => (p.atoms ?? 0n) > 0n));
  const spot = exit.on ? exitLayout(geometry) : null;
  const center = spot?.center ?? layout.center;
  const [exitUsed, setExitUsed] = useState(false);
  if (exit.on && !exitUsed) setExitUsed(true);
  if (!open && exitUsed) setExitUsed(false);
  const openScale = (spot?.main ?? layout.main) / ORB;
  // The orb is drawn sharp enough for the larger of its two sizes from the moment it sets off until it has come back.
  const [arrived, setArrived] = useState(open);
  useEffect(() => {
    if (arrived === open) return;
    const timer = setTimeout(() => setArrived(open), open ? UP : DOWN);
    return () => clearTimeout(timer);
  }, [open, arrived]);
  const zoom = open || arrived ? Math.max(openScale, geometry.rest.scale) : geometry.rest.scale;
  const carry = useRef<Carry | null>(null);

  // Nothing moves on arrival or while the page is resized: motion is only for going from one address to the other.
  const [still, setStill] = useState(true);
  const shape = `${size.width}x${size.height}x${size.header}:${narrow}:${size.measured}`;
  useLayoutEffect(() => {
    setStill(true);
    if (typeof requestAnimationFrame !== "function") return;
    let second = 0;
    const first = requestAnimationFrame(() => { second = requestAnimationFrame(() => setStill(false)); });
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, [shape]);

  // The big orb's lift: a path through a larger size, begun from wherever it is now.
  const was = useRef(open);
  const scale = open ? openScale : geometry.rest.scale;
  useLayoutEffect(() => {
    const element = lift.current;
    if (!element) return;
    const changed = was.current !== open;
    was.current = open;
    const animate = changed && !still && typeof element.animate === "function" && !reduced();
    const now = animate ? scaleNow(element, scale) : scale;
    element.getAnimations?.().forEach((a) => a.cancel());
    element.style.transform = `scale(${scale})`;
    if (!animate) return;
    const rest = geometry.rest.scale;
    const top = narrow ? Math.max(openScale * 1.12, rest) : open ? rest * 1.3 : rest * 1.12;
    const fresh = Math.abs(now - (open ? rest : openScale)) < 0.01;
    const middle = fresh ? top : (now + top) / 2;
    const stop = follow(orb.current, carry, open ? UP : DOWN);
    element.animate([
      { transform: `scale(${now})`, easing: EASE },
      { transform: `scale(${middle})`, offset: open ? 0.48 : 0.45, easing: EASE },
      { transform: `scale(${scale})` },
    ], { duration: open ? UP : DOWN });
    return stop;
  }, [open, scale]);

  // Layers are kept only while something moves.
  const settled = useRef(open);
  useEffect(() => {
    const element = room.current;
    if (!element || settled.current === open) return;
    settled.current = open;
    element.dataset.moving = "";
    const timer = setTimeout(() => { delete element.dataset.moving; }, 2600);
    return () => clearTimeout(timer);
  }, [open]);

  // Where focus goes when the orbit opens and when it closes.
  const fromChat = useRef(false);
  const before = useRef(open);
  useEffect(() => {
    if (before.current === open) return;
    before.current = open;
    const active = document.activeElement;
    if (open) {
      fromChat.current = true;
      orbit.current?.focus({ preventScroll: true });
    } else {
      setPicked(null);
      if (!active || active === document.body || orbit.current?.contains(active) || orb.current === active) orb.current?.focus({ preventScroll: true });
    }
  }, [open]);

  const close = useCallback(() => {
    if (fromChat.current && history.length > 1) history.back();
    else location.hash = `#/g/${groupId}/chat`;
  }, [groupId]);
  const toggle = (): void => { if (open) close(); else location.hash = `#/g/${groupId}/map`; };

  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // A sheet of the exit check shuts itself; then the people go, and only then the orbit.
      if (exit.on) {
        if (!document.querySelector(".money-sheet")) exit.leave();
      } else if (picked) {
        setPicked(null);
        orbit.current?.querySelector<HTMLElement>(`[data-place="${CSS.escape(picked)}"]`)?.focus({ preventScroll: true });
      } else close();
    };
    addEventListener("keydown", escape);
    return () => removeEventListener("keydown", escape);
  }, [open, picked, close, exit.on, exit.leave]);

  // The keyboard goes back to the way in when the people are put away.
  const wasOut = useRef(exit.on);
  useEffect(() => {
    if (wasOut.current && !exit.on && open) orbit.current?.querySelector<HTMLElement>(".exit-pill")?.focus({ preventScroll: true });
    wasOut.current = exit.on;
  }, [exit.on, open]);

  const links = useMoneyLinks(groupId);
  const waits = useWaiting(groupId, me, events, !coins);
  const look = useGroupLook(groupId);
  const status = money.status === "loading" ? "Reading where the money is…" : null;

  const buttons = money.status === "none" ? (
    money.setUp && <a className="pill pill-pri" href={money.setUp}>Set up the group</a>
  ) : (
    <>
      <a className="pill pill-pri" href={links.add.href}>{links.add.label}</a>
      <a className="pill pill-sur" href={links.leave.href}>{links.leave.label}</a>
    </>
  );
  const holders = money.holders.length > 0 && (
    <ul className="holders" aria-label="Who the money belongs to">
      {money.holders.map((h) => (
        <li key={h.key}>
          <a href={h.href} aria-label={h.spoken}>
            <bdi className="holder-name">{h.name}</bdi>
            <span className="holder-part">{h.part ?? ""}</span>
            <span className="holder-amount" title={h.amount ?? undefined}>{h.amount === null ? "Not known" : twoPlaces(h.amount)}</span>
          </a>
        </li>
      ))}
    </ul>
  );
  const facts = money.facts && (
    <dl className="holders facts-short">
      {money.facts.map(([name, value], i) => <div key={i}><dt>{name}</dt><dd>{value}</dd></div>)}
    </dl>
  );
  const serious = money.serious.map((l) => <div key={l.key} className="serious">{l.content}</div>);
  const pending = money.pending.map((l) => <div key={l.key} className="quiet">{l.content}</div>);
  const last = events.filter((e) => messageText(e) !== null && !isNotice(e)).slice(-2);
  const peek = everOpen && !node && geometry.height >= 760 && last.length > 0 && (
    <ol className="peek" aria-label="Newest messages">
      {last.map((e) => (
        <li key={e.seq} className={e.actor === me ? "message mine" : "message"}>
          <Avatar name={names(e.actor)} seed={e.actor} hue={props.colours.get(e.actor)} />
          {e.actor !== me && <bdi className="meta author">{names(e.actor)}</bdi>}
          <div className="text" dir="auto"><span>{messageText(e)}</span></div>
        </li>
      ))}
    </ol>
  );

  const { rest } = geometry;
  const figureSize = (text: string, many: boolean): number => Math.min(many ? 30 : 40, Math.floor(220 / Math.max(1, text.length * 0.54)));
  const vars = {
    "--cx": `${center.x}px`, "--cy": `${center.y}px`, "--rx": `${rest.x}px`, "--ry": `${rest.y}px`,
    "--column": `${geometry.column}px`, "--panel": `${geometry.panel}px`, "--composer": `${geometry.composer.width}px`, "--cdx": `${geometry.composer.dx}px`,
    "--orb-scale": openScale,
    "--header": `${size.header}px`, "--row": `${narrow ? size.row : 0}px`,
  } as CSSProperties;

  return (
    <div className="room" ref={room} style={vars} data-state={open ? "open" : "rest"} data-still={still ? "" : undefined} data-picked={node ? node.key : undefined}
      data-exit={open && exitUsed ? (exit.on ? "on" : "off") : undefined} data-exit-small={spot && spot.main < 120 ? "" : undefined}>
      {narrow && (
        <div className="room-row" ref={row} inert={open}>
          <p className="row-figure" aria-hidden="true">
            {money.figures.map((f) => <span key={f.unit}><strong>{f.figure}</strong> <small>{f.unit}</small></span>)}
            {money.status === "none" && <strong>{money.holds ? "Not set up yet" : "No pool yet"}</strong>}
          </p>
          {props.alerts}
          {serious}
          <Waiting groupId={groupId} items={waits} />
        </div>
      )}

      <div className="room-chat">
        <Chat groupId={groupId} events={events} names={names} me={me} colours={props.colours} onPosted={props.onPosted} panel stream={stream} quiet={open}
          lead={<Orb look={look} size={38} className="composer-orb" />} />
      </div>

      {!narrow && (
        <>
          <div className="room-hair" aria-hidden="true" />
          <aside className="room-side" aria-label="This group’s money" inert={open} style={{ top: geometry.panelTop }}>
            {status && <p className="quiet" role="status">{status}</p>}
            {props.alerts}
            {props.unread}
            {serious}
            {pending}
            {holders}
            {facts}
            <div className="money-buttons">{buttons}</div>
            <div className="room-waits"><Waiting groupId={groupId} items={waits} /></div>
          </aside>
        </>
      )}

      <section ref={orbit} className="orbit" aria-label="Where the money is" tabIndex={-1} inert={!open}>
        <svg className="rings" width={geometry.width} height={geometry.height} viewBox={`0 0 ${geometry.width} ${geometry.height}`} aria-hidden="true"
          style={{ transformOrigin: `${layout.center.x}px ${layout.center.y}px` }}>
          <defs>
            <linearGradient id={`ring-${groupId}`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" className="ring-a" /><stop offset=".45" className="ring-b" /><stop offset="1" className="ring-c" />
            </linearGradient>
          </defs>
          {money.places.length > 0 && layout.rings.map((r, i) => (
            <ellipse key={i} cx={layout.center.x} cy={layout.center.y} rx={r.rx} ry={r.ry} fill="none" stroke={`url(#ring-${groupId})`} strokeWidth="1.1" />
          ))}
        </svg>
        <OrbitPlaces groupId={groupId} money={money} layout={layout} picked={node?.key ?? null}
          onPick={(p: Node) => { if (p.opens) location.hash = p.href; else setPicked((now) => (now === p.key ? null : p.key)); }} />
        <div className="bar fadein" style={{ top: geometry.bar.top }}>
          <div className="money-buttons">{buttons}</div>
          <button type="button" className="pill pill-sur back" onClick={close}><Icon name="left" />Back to chat</button>
        </div>
        <div className="tray fadein" style={{ top: geometry.tray.top, height: geometry.tray.height, width: geometry.tray.width }}>
          {open && status && <p className="quiet" role="status">{status}</p>}
          {open && props.alerts}
          {open && props.unread}
          {serious}
          {exit.view && !node && <ExitPill view={exit.view} onOpen={() => { setPicked(null); exit.enter(); }} />}
          {node && <Card node={node} />}
          <div className="quiet-row">{money.quiet.map((l) => <div key={l.key} className="quiet">{l.content}</div>)}</div>
          {pending}
          <PlaceNotes money={money} layout={layout} />
          {narrow && holders}
          {narrow && facts}
          {peek}
        </div>
        {spot && exit.view && <ExitOrbit view={exit.view} layout={spot} asking={exit.asking} askFailed={exit.askFailed} onAsk={exit.ask} onBack={exit.leave} />}
      </section>

      <div className="pot">
        <div className="lift" ref={lift}>
          <button type="button" ref={orb} className="orb-button" aria-expanded={open} onClick={exit.on ? exit.leave : toggle} data-none={money.status === "none" && !money.holds ? "" : undefined}
            aria-label={`${money.spoken}. ${exit.on ? "Back to where the money is" : open ? "Back to chat" : "Show where the money is"}`}>
            <span className="glow" aria-hidden="true" />
            <Orb look={look} size={340} spin live zoom={zoom} carry={carry} />
            <span className="orb-figure">
              {money.figures.map((f) => (
                <span key={f.unit}>
                  <span className="orb-number" style={{ fontSize: figureSize(f.figure, money.figures.length > 1) }}>{f.figure}</span>
                  <span className="orb-unit">{f.unit}</span>
                </span>
              ))}
              {money.holds && <span className="orb-coins">{coinsOf(money.holds).map((coin) => <CoinMark key={coin} coin={coin} size={64} />)}</span>}
              {money.status === "none" && <span className="orb-unit">{money.holds ? "Not set up yet" : "No pool yet"}</span>}
            </span>
          </button>
        </div>
      </div>
      {!narrow && <p className="hint" aria-hidden="true" style={{ left: rest.x - 100, top: rest.y + (ORB / 2) * rest.scale + 8 }}>Tap to see where it is</p>}
    </div>
  );
}

/** Two decimal places, cut and never rounded up; the full figure stays in the title and the spoken name. */
const twoPlaces = (figure: string): string => figure.replace(/(\.\d\d)\d+$/, "$1");

/** A place in detail. What is not known is left out or said so. */
function Card({ node }: { node: Node }) {
  const facts: [string, ReactNode][] = [];
  facts.push(["Of the vault", node.share ?? "Not known"]);
  if (node.yours !== null) {
    facts.push(["Yours, about", <span key="yours" title={node.yours}><span aria-hidden="true">{twoPlaces(node.yours)}</span><span className="sr-only">{node.yours}</span></span>]);
  }
  if (node.rate !== null) facts.push(["Earns, about", node.rate]);
  return (
    <div className="card-place" role="group" aria-label={`${node.name} in detail`}>
      <div className="card-main">
        <span className="card-name">{node.name}</span>
        <span className="card-figure">{node.figure}</span>
      </div>
      {facts.map(([name, value]) => (
        <div key={name} className="card-fact"><span>{name}</span><span>{value}</span></div>
      ))}
      <div className="card-more">
        {node.note && <p>{node.note}</p>}
        {node.developer && <span className="tag warn">Developer-controlled liquidity</span>}
        <a className="link" href={node.href}>{node.go}</a>
      </div>
    </div>
  );
}
