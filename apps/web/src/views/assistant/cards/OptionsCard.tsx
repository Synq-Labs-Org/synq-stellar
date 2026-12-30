/**
 * What the group could do with one coin, drawn in the Orbit look.
 * Every figure and sentence comes finished from the server. Choosing an option only previews it and links to the rules
 * form; nothing here proposes, signs, or sends.
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { grouped } from "../../../lib/amount.ts";
import type { CardOf } from "../../../lib/assistant.ts";
import { optionHref } from "../../../lib/option-rules.ts";
import { Orb } from "../../../ui/Orb.tsx";
import { CardFrame } from "./Frame.tsx";
import {
  fitsInOrb, formatOptionAmount, formatOptionPercent, groupIdFromHash, hasLongOptionAmounts, hasUnknownOrbFigures,
  inOrbFontSize, isStuckStep, mayLendAtoms, NOT_KNOWN, optionShortTag, ORB_BOX_RATIO, orbRadius, parseAtoms,
  poolCopy, shareForGeometry, spokenSummary, totalOptionAtoms, type OptionItem,
} from "./options-math.ts";
import "./options.css";

/** Small diamond mark for rule power changes (never an arrow that says buy/good). */
function PowerMark({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d="M8 1.5 14.5 8 8 14.5 1.5 8Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

/** Coordinates in a clean 600×316 viewBox that scales smoothly to desktop, 390 px, and 320 px. */
const STAGE_W = 600;
const STAGE_H = 316;
const CASH_X = 216;
const CASH_Y = 158;
const POOL_X = 436;
const POOL_Y = 138;
const BASE_R = 100;
const EMPTY_POOL_R = 32;

const pctX = (x: number) => `${((x / STAGE_W) * 100).toFixed(2)}%`;
const pctY = (y: number) => `${((y / STAGE_H) * 100).toFixed(2)}%`;

export interface OptionsCardProps {
  card: CardOf<"OPTIONS">;
  turnId: string | null;
  /** Group whose rules form "Fill the form" links to. Falls back to the current `#/g/<groupId>/...` route. */
  groupId?: string | null;
  /** True only for the last card on screen: enables living WebGL orbs via `ui/Orb.tsx`. */
  live?: boolean;
  /** Initial selected index (for stories). Defaults to 0 ("Leave it as it is"). */
  initialSelected?: number;
  /** Whether "More" starts open (for stories). */
  initialMoreOpen?: boolean;
}

export function OptionsCard({
  card,
  turnId,
  groupId: groupIdProp = null,
  live = false,
  initialSelected = 0,
  initialMoreOpen = false,
}: OptionsCardProps) {
  const { coin, options, worst, reason, notes, pace } = card.body;
  const maxIndex = Math.max(0, options.length - 1);
  const [selectedIndex, setSelectedIndex] = useState(() => Math.min(maxIndex, Math.max(0, initialSelected)));
  const [ghostIndex, setGhostIndex] = useState<number | null>(null);
  const [hashGroupId, setHashGroupId] = useState<string | null>(() =>
    typeof location === "undefined" ? null : groupIdFromHash(location.hash));
  const radioRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState(STAGE_W);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const next = el.clientWidth;
      if (next > 0) setStageWidth(next);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (groupIdProp || typeof addEventListener !== "function") return;
    const onHash = () => setHashGroupId(groupIdFromHash(location.hash));
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, [groupIdProp]);

  const groupId = groupIdProp ?? hashGroupId;
  const activeIndex = Math.min(maxIndex, selectedIndex);
  const selected = options[activeIndex]!;
  const isNow = selected.kind === "NOW";
  const single = options.length <= 1;

  const cashAtoms = parseAtoms(selected.figures.cash);
  const lentAtoms = parseAtoms(selected.figures.lent);
  const totalAtoms = totalOptionAtoms(selected.figures);
  const unknown = hasUnknownOrbFigures(selected.figures) || totalAtoms === null;
  const mayLend = mayLendAtoms(options[0]!);
  const showMayLend = isNow && mayLend !== null && mayLend > 0n;
  const stuck = isStuckStep(selected);

  const cashShare = !unknown && totalAtoms! > 0n ? shareForGeometry(cashAtoms, totalAtoms) ?? 0 : 0;
  const lentShare = !unknown && totalAtoms! > 0n ? shareForGeometry(lentAtoms, totalAtoms) ?? 0 : 0;
  const scale = Math.max(0.4, Math.min(1.15, stageWidth / STAGE_W));
  const rCashRaw = unknown ? 0 : totalAtoms === 0n ? 0 : orbRadius(cashShare, BASE_R);
  const rLentRaw = unknown ? 0 : lentAtoms! > 0n ? Math.max(16, orbRadius(lentShare, BASE_R)) : 0;
  const rCash = rCashRaw * scale;
  const rLent = rLentRaw * scale;
  const hasLentOrb = !unknown && lentAtoms !== null && lentAtoms > 0n;

  // Ghost ring of the previously viewed step so two choices can be compared calmly.
  const ghostOption = !isNow && ghostIndex !== null && ghostIndex !== activeIndex && options[ghostIndex]?.kind !== "NOW"
    ? options[ghostIndex]
    : null;
  const ghostTotal = ghostOption ? totalOptionAtoms(ghostOption.figures) : null;
  const ghostShare = ghostOption && ghostTotal && ghostTotal > 0n
    ? shareForGeometry(parseAtoms(ghostOption.figures.lent), ghostTotal)
    : null;
  const rGhostRaw = ghostShare !== null && ghostShare > 0 ? Math.max(16, orbRadius(ghostShare, BASE_R)) : 0;
  const rGhost = rGhostRaw * scale;
  const showGhost = rGhostRaw > 2 && rGhostRaw > rLentRaw + 4;

  const cashText = formatOptionAmount(selected.figures.cash);
  const lentText = formatOptionAmount(selected.figures.lent);
  const cashFits = fitsInOrb(rCash, cashText);
  const lentFits = fitsInOrb(rLent, lentText);
  const pool = poolCopy(selected, reason === null);
  const long = hasLongOptionAmounts(options);

  const canFill = !isNow && selected.share !== null && turnId !== null && groupId !== null;
  const fillHref = canFill ? optionHref(groupId, turnId, card.ref, activeIndex) : null;

  const select = (nextIndex: number, focus = false) => {
    const clamped = Math.max(0, Math.min(maxIndex, nextIndex));
    if (clamped !== activeIndex) {
      setGhostIndex(activeIndex === 0 ? ghostIndex : activeIndex);
      setSelectedIndex(clamped);
    }
    if (focus) radioRefs.current[clamped]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "Escape") {
      event.preventDefault();
      select(0, true);
      return;
    }
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      select(index + 1, true);
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      select(index - 1, true);
      return;
    }
    if (event.key === "Enter" && options[index]!.kind !== "NOW" && options[index]!.share !== null && turnId !== null && groupId !== null) {
      event.preventDefault();
      location.hash = optionHref(groupId, turnId, card.ref, index);
    }
  };

  const hasSide = (!isNow && !single) || showMayLend || !!reason;
  const otherOptions = options.map((opt, idx) => ({ opt, idx })).filter(({ idx }) => idx !== activeIndex);

  const moreDetails = (inline: boolean) => (
    <details className={inline ? "sync-more opt-more opt-more-inline" : "sync-more opt-more"} open={initialMoreOpen || undefined}>
      <summary>More</summary>
      <div className="sync-more-body">
        <p className="opt-more-option-head">{selected.name}</p>
        {selected.asked && <p><bdi>{selected.asked.by}</bdi> asked for this one: “{selected.asked.wrote}”</p>}
        {[selected.cash, selected.lent, selected.added, selected.ifRateZero, selected.worst, selected.takeBack, ...selected.changes].map((line, i) => (
          <p key={i}>{line}</p>
        ))}
        <p>{worst}</p>
        {notes.map((line, i) => <p key={`note-${i}`}>{line}</p>)}
        {otherOptions.length > 0 && (
          <details className="opt-other-details">
            <summary>Other options</summary>
            {otherOptions.map(({ opt, idx }) => (
              <div className="opt-other-block" key={idx}>
                <strong>{opt.name}</strong>
                {opt.asked && <p><bdi>{opt.asked.by}</bdi> asked for this one: “{opt.asked.wrote}”</p>}
                {[opt.cash, opt.lent, opt.added, opt.ifRateZero, opt.worst, opt.takeBack, ...opt.changes].map((line, j) => (
                  <p key={j}>{line}</p>
                ))}
              </div>
            ))}
          </details>
        )}
      </div>
    </details>
  );

  // Pool label vertical offset sits cleanly beneath either the orb, ghost ring, or empty dashed ring.
  const poolBottomR = Math.max(hasLentOrb ? rLent : EMPTY_POOL_R * scale, showGhost ? rGhost : 0);
  const cashOrbBoxPx = Math.round(rCash * 2 * ORB_BOX_RATIO);
  const lentOrbBoxPx = Math.round(rLent * 2 * ORB_BOX_RATIO);

  return (
    <CardFrame card={card} foot={pace} className="opt-card">
      <p className="sr-only" aria-live="polite">{spokenSummary(selected, coin)}</p>

      <div className={hasSide ? "opt-body has-side" : "opt-body"}>
        {unknown ? (
          <div className="opt-unknown">
            <p className="opt-unknown-label">{NOT_KNOWN}</p>
            <p className="opt-unknown-sub">{selected.cash}</p>
            <p className="opt-unknown-sub">{selected.lent}</p>
          </div>
        ) : (
          <div ref={stageRef} className="opt-stage" aria-hidden="true">
            <svg className="opt-rings" viewBox={`0 0 ${STAGE_W} ${STAGE_H}`} preserveAspectRatio="xMidYMid meet">
              <ellipse cx={CASH_X} cy={CASH_Y} rx="158" ry="110" />
              <ellipse cx={CASH_X} cy={CASH_Y} rx="210" ry="136" transform={`rotate(-4 ${CASH_X} ${CASH_Y})`} />
              <circle className="opt-station-ring" cx={POOL_X} cy={POOL_Y} r={EMPTY_POOL_R} style={{ opacity: hasLentOrb ? 0 : 1 }} />
              <circle className="opt-ghost-ring" cx={POOL_X} cy={POOL_Y} r={showGhost ? rGhostRaw : 0} style={{ opacity: showGhost ? 1 : 0 }} />
            </svg>

            {/* No cash is said as a plain 0, where the orb would stand. */}
            {rCash === 0 && (
              <div className="opt-inorb" style={{ left: pctX(CASH_X), top: pctY(CASH_Y) }}>
                <b style={{ fontSize: "44px" }}>{cashText}</b>
                <span>{coin} in cash</span>
              </div>
            )}

            {/* Cash orb (at most one of the two orbs on the card) */}
            {rCash > 0 && (
              <>
                <div className="opt-orb-slot" style={{ left: pctX(CASH_X), top: pctY(CASH_Y) }}>
                  <div className="opt-orb-wrap opt-orb-cash" style={{ width: cashOrbBoxPx, height: cashOrbBoxPx }}>
                    <Orb look="violet" size={Math.max(44, cashOrbBoxPx)} live={live} />
                  </div>
                </div>
                {cashFits ? (
                  <>
                    <div className="opt-inorb" style={{ left: pctX(CASH_X), top: pctY(CASH_Y) }}>
                      <b style={{ fontSize: `${inOrbFontSize(rCash, cashText).toFixed(1)}px` }}>{cashText}</b>
                      {rCash >= 48 && <span>{rCash < 58 ? "in cash" : `${coin} in cash`}</span>}
                    </div>
                    {rCash < 48 && (
                      <div className="opt-cash-outside" style={{ left: pctX(CASH_X), top: `calc(${pctY(CASH_Y)} + ${Math.round(rCash) + 8}px)` }}>
                        <span>in cash</span>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="opt-cash-outside" style={{ left: pctX(CASH_X), top: `calc(${pctY(CASH_Y)} + ${Math.round(rCash) + 8}px)` }}>
                    <b>{cashText}</b>
                    <span>{coin} in cash</span>
                  </div>
                )}
              </>
            )}

            {/* Pool orb (second body glides from cash to pool) */}
            <div
              className="opt-orb-slot"
              style={{
                left: hasLentOrb ? pctX(POOL_X) : pctX(CASH_X),
                top: hasLentOrb ? pctY(POOL_Y) : pctY(CASH_Y),
                opacity: hasLentOrb ? 1 : 0,
              }}
            >
              {hasLentOrb && (
                <div className="opt-orb-wrap opt-orb-lent" style={{ width: lentOrbBoxPx, height: lentOrbBoxPx }}>
                  <Orb look="abyss" size={Math.max(36, lentOrbBoxPx)} live={live} />
                </div>
              )}
            </div>

            {hasLentOrb && lentFits && (
              <div className="opt-inorb" style={{ left: pctX(POOL_X), top: pctY(POOL_Y), opacity: 1 }}>
                <b style={{ fontSize: `${inOrbFontSize(rLent * 1.05, lentText).toFixed(1)}px` }}>{lentText}</b>
              </div>
            )}

            {/* Ghost percent tag above the previous choice's ring */}
            {showGhost && ghostOption && (
              <div className="opt-ghost-tag" style={{ left: pctX(POOL_X), top: `calc(${pctY(POOL_Y)} - ${Math.round(rGhost) + 8}px)` }}>
                {formatOptionPercent(ghostOption.figures.cashBps)}
              </div>
            )}

            {/* Pool caption */}
            <div
              className="opt-pool-label"
              style={{ left: pctX(POOL_X), top: `calc(${pctY(POOL_Y)} + ${Math.round(poolBottomR) + 8}px)` }}
            >
              {hasLentOrb && !lentFits && <span className="opt-outside-amt">{lentText}</span>}
              <b>{pool.title}</b>
              <span className={pool.atRisk ? "is-risk" : undefined}>{pool.sub}</span>
            </div>
          </div>
        )}

        {hasSide && (
          <div className="opt-side">
            {reason && <p className="opt-reason">{reason}</p>}

            {showMayLend && (
              <p className="opt-may-lend">Today&apos;s rules let the agent lend {grouped(mayLend!)} {coin}</p>
            )}

            {!isNow && !single && (
              <>
                <p className="opt-signs">Everybody signs before anything changes.</p>
                {selected.rules === "MORE_POWER" && (
                  <p className="opt-power">
                    <PowerMark size={13} />
                    <span>More power for the agent than today&apos;s rules</span>
                  </p>
                )}
                {stuck && <p className="opt-stuck">{selected.worst}</p>}
                <div className="opt-cta">
                  {fillHref && <a className="opt-fill-btn" href={fillHref}>Fill the form</a>}
                  {moreDetails(true)}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Real text readout of the picture state in reading order */}
      <p className="sr-only">
        {cashText} {coin} in cash. {hasLentOrb ? `${pool.title}: ${lentText} ${coin}, ${pool.sub}.` : `${pool.title}: ${pool.sub}.`}
      </p>

      {!single && (
        <div
          className={long ? "opt-row is-long" : "opt-row"}
          style={{ "--opt-count": options.length } as CSSProperties}
          role="radiogroup"
          aria-label="How much to keep in cash"
        >
          <div className="opt-row-labels" aria-hidden="true">
            <span className="opt-lbl-a">
              <span className="opt-lbl-full">Kept in cash</span>
              <span className="opt-lbl-short">In cash</span>
            </span>
            <span className="opt-lbl-b">
              <span className="opt-lbl-full">Lost or stuck, up to</span>
              <span className="opt-lbl-short">Lost or stuck</span>
            </span>
          </div>
          {options.map((option, index) => (
            <ChoiceButton
              key={index}
              option={option}
              selected={index === activeIndex}
              buttonRef={(el) => { radioRefs.current[index] = el; }}
              onSelect={() => select(index, false)}
              onKeyDown={(e) => handleKeyDown(e, index)}
            />
          ))}
        </div>
      )}

      {(isNow || single) && <div className="opt-more-row">{moreDetails(false)}</div>}
    </CardFrame>
  );
}

function ChoiceButton({ option, selected, buttonRef, onSelect, onKeyDown }: {
  option: OptionItem;
  selected: boolean;
  buttonRef: (el: HTMLButtonElement | null) => void;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const pct = formatOptionPercent(option.figures.cashBps);
  const pctUnknown = option.figures.cashBps === null;
  const risk = formatOptionAmount(option.figures.atRisk);
  const riskUnknown = option.figures.atRisk === null;
  const tag = optionShortTag(option);

  return (
    <button
      ref={buttonRef}
      type="button"
      role="radio"
      aria-checked={selected}
      tabIndex={selected ? 0 : -1}
      className={selected ? "opt-choice is-sel" : "opt-choice"}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      <span className={pctUnknown ? "opt-pct is-unknown" : "opt-pct"}>{pct}</span>
      <span className={riskUnknown ? "opt-lose is-unknown" : "opt-lose"}>{risk}</span>
      <span className="opt-meta">
        {option.kind === "NOW" && <span>{tag.primary}</span>}
        {option.asked && <span className="opt-asked"><bdi>{option.asked.by}</bdi> asked</span>}
        {tag.rulesLabel && (
          <span className={tag.morePower ? "opt-rules is-more-power" : "opt-rules"}>
            {tag.morePower && <PowerMark size={10} />}
            <span>{tag.rulesLabel}</span>
          </span>
        )}
      </span>
    </button>
  );
}
