/**
 * The stars themselves: every person, request and constellation is a real button at its resting place. The moving light
 * behind them is loaded after, and the sky stays still and whole where it cannot be drawn. Names come from other
 * people: they are text in <bdi>, and never reach the canvas.
 */
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Ref } from "react";
import type { Contact, Person } from "@sync-stellar/schemas";
import { useStill } from "../../lib/media.ts";
import { callName } from "../../ui/Person.tsx";
import { Orb } from "../../ui/Orb.tsx";
import { fieldOf, hash, placeContacts, recencies, starPoint, type Field } from "./layout.ts";
import { colourOf, rgb } from "./colours.ts";
import type { Sky as Engine, SkyScene } from "./sky.ts";

export interface SkyHandle { pan: (dx: number, dy: number) => void; zoom: (by: number) => void; home: () => void }

export interface SkyContact extends Contact { unread: number; lastAt: string | null }

interface Props {
  me: string;
  contacts: readonly SkyContact[];
  requests: readonly Person[];
  asked: readonly Person[];
  waiting: boolean;
  /** Whether the list of contacts has been read: nothing is remembered before it has. */
  ready: boolean;
  open: string | null;
  adding: null | "typing" | "found";
  found: string | null;
  covered: boolean;
  hits: ReadonlySet<string> | null;
  match: string | null;
  group: string | null;
  handle: Ref<SkyHandle>;
  onOpen: (id: string) => void;
  onRequest: (id: string) => void;
  onAsked: () => void;
  onGroup: (id: string) => void;
  /** A click on the dark between the stars. */
  onBlank: () => void;
}

/** Where each contact was last drawn, kept by the browser as two hashes, so that nobody can be read out of it. */
const storeKey = (me: string): string => `sync.sky.${hash(me).toString(36)}`;
const short = (id: string): string => hash(id).toString(36);
function remembered(me: string, ids: readonly string[]): Record<string, number> {
  try {
    const kept = JSON.parse(localStorage.getItem(storeKey(me)) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(ids.flatMap((id) => { const slot = kept[short(id)]; return typeof slot === "number" ? [[id, slot]] : []; }));
  } catch {
    return {};
  }
}
function remember(me: string, slots: ReadonlyMap<string, number | null>): void {
  try {
    const kept = Object.fromEntries([...slots].flatMap(([id, slot]) => (slot === null ? [] : [[short(id), slot]])));
    localStorage.setItem(storeKey(me), JSON.stringify(kept));
  } catch {
    // A browser that keeps nothing still places the same people the same way.
  }
}

const UNMEASURED = { width: 1140, height: 900 };
const at = (p: { x: number; y: number }): CSSProperties => ({ left: p.x, top: p.y });

function Ground() {
  return (
    <svg className="sky-ground" viewBox="0 0 1440 120" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 84 C 90 70 150 62 250 70 S 420 96 560 92 S 760 66 880 74 S 1060 98 1180 86 S 1360 58 1440 66 V120 H0Z" />
      <path d="M0 104 C 160 92 280 110 460 108 S 760 94 940 104 S 1260 112 1440 96 V120 H0Z" />
    </svg>
  );
}

export function Sky(props: Props) {
  const { me, contacts, requests, asked, waiting, ready, open, adding, found, covered, hits, match, group } = props;
  const host = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(UNMEASURED);
  const [engine, setEngine] = useState<Engine | null>(null);
  const still = useStill();

  useLayoutEffect(() => {
    const element = host.current!;
    const measure = (): void => {
      const width = element.clientWidth, height = element.clientHeight;
      if (width && height) setSize((was) => (was.width === width && was.height === height ? was : { width, height }));
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    let gone = false;
    let made: Engine | null = null;
    // No browser to draw in (a test): the still sky is the whole page.
    if (typeof requestAnimationFrame !== "function" || typeof ResizeObserver !== "function") return;
    void import("./sky.ts").then(({ createSky }) => {
      if (gone || !host.current) return;
      made = createSky(host.current);
      setEngine(made);
    }).catch((error: unknown) => console.warn("sky:", error));
    return () => { gone = true; made?.destroy(); setEngine(null); };
  }, []);

  const field: Field = useMemo(() => fieldOf(size.width, size.height), [size]);
  const ids = contacts.map((c) => c.userId).join();
  const slots = useMemo(() => {
    const list = contacts.map((c) => ({ id: c.userId, since: c.since }));
    return placeContacts(list, remembered(me, list.map((c) => c.id)));
    // Only who is here, and since when, decides where people stand.
  }, [me, ids]);
  useEffect(() => { if (ready) remember(me, slots); }, [me, ready, slots]);

  const { stars, groups, comets, pending } = useMemo(() => {
    const recency = recencies(contacts.map((c) => ({ id: c.userId, lastAt: c.lastAt })));
    const stars = contacts.map((person) => {
      const slot = slots.get(person.userId) ?? null;
      const ago = recency.get(person.userId) ?? 1;
      return { person, slot, recency: ago, ...starPoint(field, person.userId, slot, ago) };
    });
    const shared = new Map<string, { id: string; name: string; members: typeof stars }>();
    for (const star of stars) {
      for (const g of star.person.sharedGroups ?? []) {
        if (!shared.has(g.id)) shared.set(g.id, { ...g, members: [] });
        shared.get(g.id)!.members.push(star);
      }
    }
    const groups = [...shared.values()].sort((a, b) => a.id.localeCompare(b.id)).map((g) => ({
      ...g,
      x: g.members.reduce((n, s) => n + s.x, 0) / g.members.length,
      y: g.members.reduce((n, s) => n + s.y, 0) / g.members.length,
    }));
    const edge = field.phone
      ? [{ x: field.width - 64, y: 40 }, { x: 70, y: 66 }]
      : [{ x: field.width - 96, y: 120 }, { x: 96, y: field.height * 0.34 }];
    const comets = requests.slice(0, 2).map((person, i) => ({ person, ...edge[i]! }));
    const pending = asked.slice(0, 3).map((person, i) => ({
      person,
      x: field.cx + (field.phone ? 110 - i * 92 : 300 - i * 130),
      y: field.height - (field.phone ? 204 : 160),
    }));
    return { stars, groups, comets, pending };
  }, [contacts, requests, asked, slots, field]);

  const scene: SkyScene = useMemo(() => ({
    field,
    stars: stars.map((s) => ({ id: s.person.userId, x: s.x, y: s.y, recency: s.recency, colour: rgb(colourOf(s.person.userId)), unread: s.person.unread > 0, faint: s.slot === null })),
    comets: comets.map((c) => ({ id: c.person.userId, x: c.x, y: c.y, colour: rgb(colourOf(c.person.userId)) })),
    asked: pending.map((c) => ({ id: c.person.userId, x: c.x, y: c.y, colour: rgb(colourOf(c.person.userId)) })),
    groups: groups.map((g) => ({ id: g.id, members: g.members.map((s) => s.person.userId) })),
    waiting,
  }), [field, stars, comets, pending, groups, waiting]);

  useLayoutEffect(() => { engine?.scene(scene); }, [engine, scene]);
  useLayoutEffect(() => {
    engine?.view({ open, adding, covered, hits, match, group, still, found: found ? rgb(colourOf(found)) : null });
  }, [engine, open, adding, covered, hits, match, group, still, found]);

  useImperativeHandle(props.handle, () => ({
    pan: (dx, dy) => engine?.pan(dx, dy),
    zoom: (by) => engine?.zoom(by),
    home: () => engine?.home(),
  }), [engine]);

  // Drag to look around, the wheel to come closer.
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const moved = useRef(false);
  useEffect(() => {
    const element = host.current!;
    const wheel = (e: WheelEvent): void => {
      if (open || adding) return;
      e.preventDefault();
      engine?.zoom(Math.exp(-e.deltaY * 0.0016));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [engine, open, adding]);

  const about = (target: EventTarget | null): void => {
    const el = target instanceof Element ? target.closest<HTMLElement>("[data-star],[data-cons]") : null;
    engine?.hover(el?.dataset["star"] ?? null, el?.dataset["cons"] ?? null);
  };
  const phone = field.phone;

  return (
    <div
      className="sky" ref={host}
      onPointerOver={(e) => about(e.target)}
      onPointerLeave={() => about(null)}
      onFocus={(e) => about(e.target)}
      onBlur={() => about(null)}
      onPointerDown={(e) => { drag.current = { x: e.clientX, y: e.clientY, moved: false }; moved.current = false; }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || !e.buttons || open || adding) return;
        const dx = e.clientX - d.x, dy = e.clientY - d.y;
        if (!d.moved && Math.hypot(dx, dy) < 6) return;
        d.moved = moved.current = true;
        d.x = e.clientX;
        d.y = e.clientY;
        engine?.pan(dx, dy);
      }}
      onPointerUp={() => { drag.current = null; }}
      onClick={(e) => { if (!moved.current && !(e.target as Element).closest("button")) props.onBlank(); }}
    >
      <svg className="sky-lines" aria-hidden="true" />
      <div className="sky-you" data-you style={at({ x: field.cx, y: field.cy })} aria-hidden="true">
        <Orb look="silver" size={phone ? 104 : 150} live />
        <span>You</span>
      </div>
      <div className="sky-people">
        {stars.map(({ person, x, y, slot }) => (
          <button
            key={person.userId} type="button" className={slot === null ? "star faint" : "star"} data-star={person.userId}
            style={{ ...at({ x, y }), "--c": colourOf(person.userId) } as CSSProperties}
            aria-label={[
              // What is written by the star comes first, then what is not.
              person.displayName, person.unread > 0 && (person.unread > 99 ? `99+ unread (${person.unread})` : `${person.unread} unread`),
              person.username && `@${person.username}`,
              person.sharedGroups?.length && `in ${person.sharedGroups.map((g) => g.name).join(" and ")}`,
            ].filter(Boolean).join(", ")}
            onClick={() => props.onOpen(person.userId)}
          >
            <i />
            <span className="lb"><bdi>{person.displayName}</bdi>{" "}{person.unread > 0 && <b>{person.unread > 99 ? "99+" : person.unread}</b>}</span>
          </button>
        ))}
        {comets.map(({ person, x, y }) => (
          <button
            key={person.userId} type="button" className="star comet" data-comet={person.userId}
            style={{ ...at({ x, y }), "--c": colourOf(person.userId) } as CSSProperties}
            aria-label={`${person.displayName} wants in: ${callName(person)} is waiting for your answer`} onClick={() => props.onRequest(person.userId)}
          >
            <i />
            <span className="lb"><bdi>{person.displayName}</bdi>{" "}<small>wants in</small></span>
          </button>
        ))}
        {pending.map(({ person, x, y }) => (
          <button
            key={person.userId} type="button" className="star pending" data-faint={person.userId}
            style={{ ...at({ x, y }), "--c": colourOf(person.userId) } as CSSProperties}
            aria-label={`${person.displayName} asked, not answered: ${callName(person)}`} onClick={props.onAsked}
          >
            <i />
            <span className="lb"><bdi>{person.displayName}</bdi>{" "}<small>asked</small></span>
          </button>
        ))}
        {groups.map((g) => (
          <button
            key={g.id} type="button" className="cons" data-cons={g.id} style={at(g)} aria-pressed={group === g.id}
            aria-label={`${g.name} constellation, ${g.members.length} of your contacts`} onClick={() => props.onGroup(g.id)}
          >
            <span><bdi>{g.name}</bdi></span>
          </button>
        ))}
      </div>
      <Ground />
    </div>
  );
}
