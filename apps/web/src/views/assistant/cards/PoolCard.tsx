/**
 * The pool card, "Aperture": what is free and what is lent as glass bodies, the answer to "can you take it out", and the
 * pool's own figures beside them. Every figure and sentence is the server's (see `PoolCard.read.ts`); the drawing adds
 * none. At most one glass body on the card moves, and only on the newest card.
 */
import type { CSSProperties } from "react";
import type { CardOf } from "../../../lib/assistant.ts";
import { Orb, type OrbLook } from "../../../ui/Orb.tsx";
import { CardFrame } from "./Frame.tsx";
import { SentenceWithAddresses, WholeAddress } from "./market-copy.tsx";
import {
  exitOf, freeShare, lentShare, MOCK_WORDS, radiusOfShare, RATE_NOTE, readable, readPool, WHOLE_R,
  type Exit, type Pair, type Reserve, type Row,
} from "./PoolCard.read.ts";
import "./pool.css";

/* The stage, in its own units. The two centres are the middles of the two columns of words under it. */
const W = 310;
const H = 164;
const LEFT = W / 4;
const RIGHT = (W * 3) / 4;
const CY = H / 2;
/** The narrowest the stage is drawn, in px per unit: words are only put inside a body if they fit even then. */
const NARROWEST = 0.82;

const pct = (value: number, of: number) => `${((value / of) * 100).toFixed(3)}%`;
/** An orb picture's box is 1.25 times its glass. */
const boxStyle = (cx: number, r: number): CSSProperties => ({ left: pct(cx, W), top: pct(CY, H), width: pct(r * 2.5, W) });

function Body({ cx, r, look, live }: { cx: number; r: number; look: OrbLook; live: boolean }) {
  return (
    <div className="pool-body" style={boxStyle(cx, r)} data-r={r.toFixed(2)}>
      <Orb look={look} size={Math.round(r * 2.5)} live={live} />
    </div>
  );
}

/** The largest size at which a figure fits inside a body of this radius, or null. */
function sizeInside(r: number | null, text: string): number | null {
  if (r === null) return null;
  return [28, 22, 17].find((size) => text.length * size * 0.56 <= r * 1.7 * NARROWEST && size * 2.2 <= r * 1.8 * NARROWEST) ?? null;
}

function LendingStage({ reserve, live }: { reserve: Reserve; live: boolean }) {
  const free = radiusOfShare(freeShare(reserve));
  const lent = radiusOfShare(lentShare(reserve));
  const { coin, supplied } = reserve;
  const freeText = reserve.free === null ? "Not known" : readable(reserve.free);
  const suppliedText = supplied === null ? "not known" : readable(supplied);
  const lentText = reserve.lentOut === null ? "Not known" : `${reserve.lentOut}%`;
  const none = reserve.free === 0n;
  const freeSize = sizeInside(free ?? (none ? WHOLE_R : null), freeText);
  const freeSub = <>{coin} free{none ? " now" : ` of ${suppliedText}`}</>;

  // With nothing to draw, the figures stand alone: an empty stage would look broken.
  const shapes = free !== null || lent !== null || none;
  // A long figure takes the whole width, so that it is never broken between its digits.
  const long = Math.max(freeText.length, suppliedText.length) > 14;

  return (
    <>
      <div className="pool-picture" aria-hidden="true">
        {shapes && <div className="pool-stage">
          <svg className="pool-rings" viewBox={`0 0 ${W} ${H}`}>
            {(free !== null || lent !== null) && <ellipse className="pool-orbit" cx={W / 2} cy={CY} rx="150" ry="74" />}
            {free !== null && <circle className="pool-whole" cx={LEFT} cy={CY} r={WHOLE_R + 7} />}
            {none && <circle className="pool-empty" cx={LEFT} cy={CY} r={WHOLE_R} />}
          </svg>
          {free !== null && <Body cx={LEFT} r={free} look="violet" live={live} />}
          {lent !== null && <Body cx={RIGHT} r={lent} look={none ? "silver" : "abyss"} live={live && free === null} />}
          {freeSize !== null && (
            <div className={none ? "pool-in is-amber" : "pool-in"} style={{ left: pct(LEFT, W) }}>
              <b style={{ fontSize: freeSize }}>{freeText}</b>
            </div>
          )}
        </div>}
        <div className={long ? "pool-under is-long" : "pool-under"}>
          <p>
            {freeSize === null && <b className={none ? "is-amber" : undefined}>{freeText}</b>}
            <span>{freeSub}</span>
          </p>
          <p>
            <b>{lentText}</b>
            <span>{coin} lent out</span>
          </p>
        </div>
        {(free !== null || lent !== null) && <p className="pool-scale">A circle's area is its share of what was put in.</p>}
      </div>
      <p className="sr-only">{reserve.line}</p>
    </>
  );
}

/** Two different coins cannot be compared by size: the two bodies are always alike. */
function ExchangeStage({ pair, live }: { pair: Pair; live: boolean }) {
  const r = 56;
  const figure = (atoms: bigint | null) => (atoms === null ? "Not known" : readable(atoms));
  return (
    <div className="pool-picture">
      <div className="pool-stage" aria-hidden="true">
        <svg className="pool-rings" viewBox={`0 0 ${W} ${H}`}>
          <ellipse className="pool-orbit" cx={W / 2} cy={CY} rx="150" ry="74" />
        </svg>
        <Body cx={W / 2 - 46} r={r} look="silver" live={live} />
        <Body cx={W / 2 + 46} r={r} look="abyss" live={false} />
      </div>
      <dl className="pool-under">
        <div><dt>XLM in the pool</dt><dd>{figure(pair.xlm)}</dd></div>
        <div><dt>USDC in the pool</dt><dd>{figure(pair.usdc)}</dd></div>
      </dl>
    </div>
  );
}

function UnreadStage() {
  return (
    <div className="pool-picture" aria-hidden="true">
      <div className="pool-stage">
        <svg className="pool-rings" viewBox={`0 0 ${W} ${H}`}>
          <circle className="pool-unread" cx={W / 2} cy={CY} r={WHOLE_R} />
        </svg>
        <div className="pool-in" style={{ left: "50%" }}><b className="pool-unread-word">Not known</b></div>
      </div>
    </div>
  );
}

/** The figures of a further coin, beside the one drawn. */
const otherRow = (r: Reserve): Row => ({
  label: r.coin,
  value: `${r.free === null ? "not known" : readable(r.free)} free of ${r.supplied === null ? "not known" : readable(r.supplied)}, `
    + `${r.lentOut === null ? "share lent not known" : `${r.lentOut}% lent out`}`,
});

function Verdict({ exit, drawn }: { exit: Exit; drawn: boolean }) {
  return (
    <>
      <p className="pool-eyebrow">Can you take it out?</p>
      <h3 className={exit.amber ? "pool-status is-amber" : "pool-status"}>{exit.headline}</h3>
      <p className="pool-say">
        {exit.before}
        {/* Where the picture shows this figure, the sentence is still read out. */}
        {exit.figure && <span className={drawn ? "sr-only" : undefined}>{exit.figure} </span>}
        {exit.after}
      </p>
    </>
  );
}

const Cue = ({ children }: { children: string }) => (
  <p className="pool-cue"><span aria-hidden="true">!</span>{children}</p>
);

function Loss({ loss }: { loss: NonNullable<CardOf<"POOL">["body"]["loss"]> }) {
  return (
    <section className="pool-loss" aria-label="Loss from price moves">
      <p className="pool-loss-asked">{loss.asked}</p>
      {loss.lines.map((line, i) => <p key={i}>{line}</p>)}
      {loss.noFees && <p>{loss.noFees}</p>}
      {loss.toZero && <p>{loss.toZero}</p>}
    </section>
  );
}

/** An unknown pool: its address and our fixed sentences, and no figure of any pool. */
function NoRecord({ card }: { card: CardOf<"POOL"> }) {
  const { circleLine, address, canGetOut } = card.body;
  return (
    <CardFrame card={card} className="pool-card">
      <div className="pool-norecord">
        <h3 className="pool-status">{circleLine}</h3>
        {address && <WholeAddress address={address} />}
        {canGetOut !== circleLine && <p className="pool-say">{canGetOut}</p>}
      </div>
    </CardFrame>
  );
}

export function PoolCard({ card, live = false }: {
  card: CardOf<"POOL">;
  /** True only on the last card in the chat; older cards show the still picture. */
  live?: boolean;
}) {
  const { body } = card;
  if (body.circle === "UNKNOWN") return <NoRecord card={card} />;

  const read = readPool(body);
  // The exchange pool is not one a group takes money out of: it says what the pool itself does.
  const exchange = card.title.startsWith("Aquarius");
  const exit = exchange ? null : exitOf(body);
  const reserve = read.reserves.find((r) => r.coin === exit?.coin) ?? read.reserves[0] ?? null;
  const others = read.reserves.filter((r) => r !== reserve);
  const rows: readonly Row[] = [...others.map(otherRow), ...read.rows, ...(reserve && !read.rated ? [{ label: "Rate a year", value: "Not known" }] : [])];
  const emergency = body.warnings.some((w) => w.startsWith("Emergency mode is on"));
  const stopped = exchange && body.canGetOut !== "The pool itself takes swaps now.";
  const amber = (exit?.amber ?? false) || emergency || stopped;

  return (
    <CardFrame card={card} foot={body.circleLine} className={amber ? "pool-card is-amber" : "pool-card"}>
      <div className="pool-layout">
        {reserve ? <LendingStage reserve={reserve} live={live} /> : read.pair ? <ExchangeStage pair={read.pair} live={live} /> : <UnreadStage />}

        <div className="pool-info">
          {exit
            ? <Verdict exit={exit} drawn={reserve !== null && reserve.coin === exit.coin && reserve.free !== null} />
            : <h3 className={stopped ? "pool-status is-amber" : "pool-status"}>{body.canGetOut}</h3>}
          {body.yourPart && <p className="pool-yours">{body.yourPart}</p>}
          {body.warnings.map((line, i) => <Cue key={i}>{line}</Cue>)}
          {rows.length > 0 && (
            <dl className="pool-rows">
              {rows.map((row) => (
                <div key={row.label}>
                  <dt>{row.label}</dt>
                  <dd className={row.amber ? "is-amber" : row.value === "Not known" ? "is-muted" : undefined}>{row.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {read.rated && <p className="pool-note">{RATE_NOTE}</p>}
          {read.mock && <Cue>{MOCK_WORDS}</Cue>}
          {read.words.map((line, i) => <p key={i} className="pool-note">{line}</p>)}
          <details className="sync-more pool-more">
            <summary>More</summary>
            <div className="sync-more-body">
              {body.address && <SentenceWithAddresses text={`Pool: ${body.address}`} />}
              {body.coins.length > 0 && <p>Coins: {body.coins.join(", ")}</p>}
              {body.wentWrongBefore.map((line, i) => <p key={i}>{line}</p>)}
            </div>
          </details>
        </div>
      </div>
      {body.loss && <Loss loss={body.loss} />}
    </CardFrame>
  );
}
