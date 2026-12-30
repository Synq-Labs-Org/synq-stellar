/**
 * The money map as the orbit around a group's orb: each place money is held as a smaller orb, what is proposed as a
 * dashed circle, and what waits for this member. The places are the list.
 */
import { useState, type CSSProperties, type ReactNode } from "react";
import type { ChatEvent } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import type { MoneyMap } from "../lib/map.ts";
import { layoutOrbit, pageGeometry, placeLooks, sizes, type OrbitItem, type OrbitLayout, type PageGeometry } from "../lib/orbit.ts";
import { useGroupLook } from "../lib/group-look.ts";
import { Orb } from "../ui/Orb.tsx";
import { DeveloperLiquidity } from "../ui/strategies/parts.tsx";
import { fromMap, type Money, type Node } from "./group/money.tsx";

export function orbitItems(money: Pick<Money, "places" | "moves">): OrbitItem[] {
  const atoms = money.places.map((p) => p.weight ?? null);
  const part = money.places.some((p) => p.weight !== undefined) ? atoms : sizes(money.places.map((p) => p.atoms));
  return [
    ...money.places.map((p, i): OrbitItem => ({ key: p.key, kind: "place", size: part[i]!, name: p.name, figure: p.figure, sub: p.sub, developer: p.developer })),
    ...money.moves.map((m): OrbitItem => ({ key: m.key, kind: "proposal", size: 0, name: m.title, figure: m.text, sub: null, developer: m.developer })),
  ];
}

const words = (text: string): string => ` ${text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ")} `;
/** A place's spoken words, with the figure written on its orb added where they do not already hold it as written. */
const placeName = (node: Node, shown: boolean): string => {
  const figure = shown && !words(node.spoken).includes(words(node.figure)) ? ` Shown as ${node.figure}.` : "";
  return `${node.spoken}.${figure} ${node.opens ? "" : "Show details"}`.trim();
};

const px = (value: number): string => `${Math.round(value * 10) / 10}px`;

/** The places and proposals, each placed from the centre of the orbit. They swirl out in order. */
export function OrbitPlaces({ groupId, money, layout, picked, onPick }: {
  groupId: string;
  money: Pick<Money, "places" | "moves" | "allMoves">; layout: OrbitLayout; picked: string | null; onPick: (node: Node) => void;
}) {
  const looks = placeLooks(money.places.map((p) => p.key), (key) => money.places.find((p) => p.key === key)!.idle, useGroupLook(groupId));
  const at = new Map(layout.places.map((p) => [p.key, p]));
  const { x: cx, y: cy } = layout.center;
  const spin = (key: string, index: number, inner: ReactNode) => {
    const p = at.get(key)!;
    const delay = `${(0.55 + 0.11 * index).toFixed(2)}s`;
    const drift = `${-3 * index}s`;
    return (
      <div className="sw" style={{ left: px(cx), top: px(cy), "--d": delay } as CSSProperties}>
        <div className="pl" style={{ "--x": px(p.x - cx), "--y": px(p.y - cy) } as CSSProperties}>
          <div className="un">
            <div className="dr" style={{ "--e": drift } as CSSProperties}>
              <div className={picked && picked !== key ? "dimw dim" : "dimw"}>{inner}</div>
            </div>
          </div>
        </div>
      </div>
    );
  };
  const label = (key: string): CSSProperties => {
    const p = at.get(key)!;
    return { left: px(p.label.x - p.x), top: px(p.label.y - p.y), width: px(p.label.w), maxHeight: px(p.label.h + 2), textAlign: p.label.align };
  };
  const round = (key: string): CSSProperties => {
    const p = at.get(key)!;
    return { left: px(-p.d / 2), top: px(-p.d / 2), width: px(p.d), height: px(p.d) };
  };
  return (
    <>
      <ul className="places" aria-label="Where the money is held">
        {money.places.map((node, i) => {
          const p = at.get(node.key);
          if (!p) return null;
          return (
            <li key={node.key}>
              {spin(node.key, i, <>
                <button type="button" className="place" style={round(node.key)} aria-label={placeName(node, p.inside)}
                  aria-expanded={node.opens ? undefined : picked === node.key} data-place={node.key} onClick={() => onPick(node)}>
                  <Orb look={node.look ?? looks.get(node.key)!} size={Math.round(p.d * 1.24)} spin live />
                  {p.inside && <span className="place-figure" style={{ fontSize: p.font }}>{node.figure}</span>}
                </button>
                <div className="lbl" style={label(node.key)}>
                  <span className="lbl-name"><span className="ink">{node.name}</span></span>
                  {!p.inside && <span className="lbl-figure"><span className="ink">{node.figure}</span></span>}
                  {!layout.compact && node.sub && <span className="lbl-sub"><span className="ink">{node.sub}</span></span>}
                  {!layout.compact && node.developer && <DeveloperLiquidity />}
                </div>
              </>)}
            </li>
          );
        })}
      </ul>
      {money.moves.length > 0 && (
        <ul className="places proposals" aria-label="Proposed, not yet done">
          {money.moves.map((move, i) => at.has(move.key) && (
            <li key={move.key}>
              {spin(move.key, money.places.length + i, <>
                <a className="proposal" style={round(move.key)} href={move.href} aria-label={move.spoken} />
                <div className="lbl lbl-proposed" style={label(move.key)} aria-hidden="true">
                  <span className="lbl-name"><span className="ink">{move.title}</span></span>
                  <span className="lbl-figure"><span className="ink">{move.text}</span></span>
                  {!layout.compact && move.developer && <DeveloperLiquidity />}
                </div>
              </>)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** What the labels could not hold, and every proposal, in words. */
export function PlaceNotes({ money, layout }: { money: Pick<Money, "places" | "moves" | "allMoves">; layout: OrbitLayout }) {
  const lines = money.places.flatMap((p) => {
    const note = p.note && (layout.compact || p.note !== p.sub) ? p.note : null;
    const rate = layout.compact && p.rate ? `About ${p.rate}` : null;
    const developer = layout.compact && p.developer;
    return note || rate || developer ? [{ key: p.key, name: p.name, note, rate, developer }] : [];
  });
  const unlisted = layout.compact ? money.allMoves : money.allMoves.length > money.moves.length ? money.allMoves : [];
  return (
    <>
      {lines.map((l) => (
        <p key={l.key} className="note">
          <span className="note-place">{l.name}: </span>
          {l.rate && <span>{l.rate} </span>}
          {l.note && <span>{l.note}</span>}
          {l.developer && <>{" "}<DeveloperLiquidity /></>}
        </p>
      ))}
      {unlisted.map((m) => (
        <p key={m.key} className="note note-proposed">
          <a href={m.href}>{m.title}, {m.text}</a>{m.developer && <>{" "}<DeveloperLiquidity /></>}
        </p>
      ))}
    </>
  );
}

/** The orbit of a model on a page of a usual size, drawn open: the group's page lays it out from its own size. */
export function MapDrawing({ model, groupId, geometry = pageGeometry(1140, 900, 70, false) }: { model: MoneyMap; groupId: string; name?: string; geometry?: PageGeometry }) {
  const money = fromMap(model, groupId);
  const layout = layoutOrbit(orbitItems(money), geometry);
  return (
    <>
      <OrbitPlaces groupId={groupId} money={money} layout={layout} picked={null} onPick={() => {}} />
      <PlaceNotes money={money} layout={layout} />
      {model.notes.map((note) => <p key={note} className="serious">{note}</p>)}
    </>
  );
}

export interface Waits { key: string; title: string; text: ReactNode; section: string; action: string }

/** What waits for this member. Each opens the section where it is read in full and signed; nothing is signed here. */
export function useWaiting(groupId: string, me: string, events: readonly ChatEvent[], enabled = true): Waits[] {
  const params = { id: groupId };
  const off = async () => null;
  const revision = events.filter((e) => e.kind !== "MESSAGE").at(-1)?.seq ?? "0";
  const mandates = useResource(`mandates:${groupId}:${enabled}`, enabled ? (signal) => api("listMandates", { params, signal }) : off, enabled ? 30_000 : undefined, revision);
  const buys = useResource(`recurring:${groupId}:${enabled}`, enabled ? (signal) => api("recurringBuys", { params, signal }) : off, enabled ? 30_000 : undefined, revision);
  const redemptions = useResource(`redemptions:${groupId}:${enabled}`, enabled ? (signal) => api("redemptions", { params, signal }) : off, enabled ? 30_000 : undefined, revision);
  // Fixed while the reads stay the same, so that an approval past its deadline drops at the next read.
  const [started] = useState(() => Date.now());

  const items: Waits[] = [];
  for (const m of mandates.data?.mandates ?? []) {
    if (m.state !== "AWAITING_APPROVAL" || Number(m.params.approvalDeadline) * 1000 <= Math.max(started, Date.now())) continue;
    items.push({ key: m.id, title: `Mandate version ${m.version} is open for approval`, text: "Read every term before you approve.", section: "mandate", action: "Review the mandate" });
  }
  for (const b of buys.data?.buys ?? []) {
    if (b.status !== "PROPOSED" || b.approvedBy.includes(me)) continue;
    items.push({
      key: b.id, title: `A recurring buy of ${b.terms.tokenSymbol} needs your approval`, section: "strategies", action: "Review the terms",
      text: <>{b.approvedBy.length} of {b.terms.members.length} members have approved. {b.terms.liquidity === "developer-controlled" && <DeveloperLiquidity />}</>,
    });
  }
  for (const r of redemptions.data?.redemptions ?? []) {
    if (!r.mine || r.state !== "OPEN" || (r.reason !== "MEMBER_SIGNATURE_NEEDED" && r.reason !== "SALE_SIGNATURE_NEEDED")) continue;
    items.push({ key: `w${r.requestId}`, title: `Withdrawal ${r.requestId} needs your permission`, text: "It is not paid yet.", section: "vault", action: "Review the withdrawal" });
  }
  return items;
}

/** The first thing that waits as a quiet row with its action; the others behind "more". */
export function Waiting({ groupId, items }: { groupId: string; items: readonly Waits[] }) {
  if (items.length === 0) return null;
  const row = (i: Waits) => (
    <li key={i.key} className="waiting-row">
      <div>
        <h2>{i.title}</h2>
        <p>{i.text}</p>
      </div>
      <a className="pill pill-sur" href={`#/g/${groupId}/${i.section}`}>{i.action}</a>
    </li>
  );
  return (
    <div className="waiting">
      <ul aria-label="Waiting for you">{row(items[0]!)}</ul>
      {items.length > 1 && (
        <details>
          <summary>{items.length - 1} more waiting for you</summary>
          <ul aria-label="Also waiting for you">{items.slice(1).map(row)}</ul>
        </details>
      )}
    </div>
  );
}
