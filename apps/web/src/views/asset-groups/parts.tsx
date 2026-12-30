/** Pieces of the screens for groups that hold USDC, XLM or both. They take plain figures and no server shapes. */
import { useId } from "react";
import { amountProblem, coinAmount, COINS, coinsOf, slotOf, FIXED_CHOICE, MODE_MEANING, MODES, NO_CONVERSION, shareCount, type Coin, type Example, type Mode, type Pair } from "../../lib/asset-groups.ts";
import { grouped } from "../../lib/amount.ts";
import { assetRefusal } from "../../lib/asset-groups-words.ts";
import { CoinMark } from "../../ui/Coin.tsx";
import { Failure, Notice } from "../../ui/components.tsx";
import { useGroupLook } from "../../lib/group-look.ts";
import { Orb } from "../../ui/Orb.tsx";
import "../../styles/money.css";
import "./asset-groups.css";

/** What each choice is called on its card, and what it is in a few words. The full meaning is `MODE_MEANING`. */
const CARDS: Record<Mode, readonly [title: string, line: string]> = {
  USDC_ONLY: ["USDC", "Digital dollars"], XLM_ONLY: ["XLM", "Price moves"], MIXED: ["USDC + XLM", "A share of both"], EURC_ONLY: ["EURC", "Digital euros"],
};

/**
 * The three choices as cards with their coins: real radio buttons, so the arrow keys move between them. Each coin says
 * where it is (`data-coin-from`), so that the new group's page can lift it out of its card.
 */
export function CoinCards({ value, onChange, hideLegend = false }: { value: Mode | null; onChange: (mode: Mode) => void; hideLegend?: boolean }) {
  const id = useId();
  return (
    <fieldset className="modes">
      <legend className={hideLegend ? "sr-only" : undefined}>What the group holds</legend>
      <div className="mode-cards">
        {MODES.map((mode) => (
          <label key={mode} className="mode">
            <input type="radio" name={id} checked={value === mode} onChange={() => onChange(mode)} aria-labelledby={`${id}-${mode}-name`} aria-describedby={`${id}-${mode}`} />
            <span className="mode-coins">
              {coinsOf(mode).map((coin) => <span key={coin} data-coin-from={`${mode}-${coin}`}><CoinMark coin={coin} size={48} /></span>)}
            </span>
            <span className="mode-words">
              <strong id={`${id}-${mode}-name`}>{CARDS[mode][0]}</strong>
              <span id={`${id}-${mode}`}>{CARDS[mode][1]}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The cards with what the chosen one means, for the page that sets the contracts up. */
export function ModeChoice({ value, onChange }: { value: Mode | null; onChange: (mode: Mode) => void }) {
  return (
    <>
      <CoinCards value={value} onChange={onChange} />
      {value && <p className="modes-meaning">{MODE_MEANING[value]}</p>}
      <p className="modes-note">{FIXED_CHOICE}</p>
    </>
  );
}

export function AmountInput({ label, value, onChange }: { label: string; value: string; onChange: (text: string) => void }) {
  const id = useId();
  const problem = amountProblem(value);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="amount-input" inputMode="decimal" autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)}
        aria-invalid={problem ? true : undefined} aria-describedby={problem ? `${id}-problem` : undefined} />
      {problem && <span id={`${id}-problem`} className="bad">{problem}</span>}
    </div>
  );
}

const HeldOrb = ({ groupId }: { groupId: string }) => <Orb look={useGroupLook(groupId)} size={88} live />;

/** The group's coins, one large figure for each, with the group's orb beside them when its id is given. */
export function CoinBlock({ label, figures, note, orb }: { label: string; figures: readonly (readonly [Coin, string | null])[]; note?: string; orb?: string }) {
  return (
    <section className="pool-block money-pool" aria-label={label}>
      <div className="money-head">
        {orb && <HeldOrb groupId={orb} />}
        <div className="money-figures">
          {figures.map(([coin, atoms]) => (
            <div key={coin}>
              <p className="money-label">{coin} in the group</p>
              <p className="figure">{atoms === null ? "Not known" : grouped(atoms)}</p>
            </div>
          ))}
        </div>
      </div>
      {note && <p className="money-read">{note}</p>}
    </section>
  );
}

/** The figures of the coins the group holds, never of one it was not made to hold. */
export const bothCoins = (pair: Pair, coins: readonly Coin[] = COINS): string => coins.map((c) => coinAmount(pair[slotOf(c)]!, c)).join(" and ");

/** What a share of a two-coin group is, on the group's own figures. Shown before anything is approved. */
export function ShareRisk({ added, example }: { added: Pair; example: Example | null }) {
  return (
    <Notice tone="warn">
      <p><strong>You own a share of everything in the group, not the coins you put in.</strong></p>
      {example ? (
        <p data-testid="worked-example">
          With the group as it is now: you add {bothCoins(added)} and get {shareCount(example.shares)} shares, {example.part} of the group.
          Leaving at once would pay you about {bothCoins(example.back)}.
        </p>
      ) : <p>Enter an amount to see what you would get back.</p>}
      <p>Later the group may hold more of one coin and less of the other, and prices move. What you get back changes with it, and can be worth less than you put in. {NO_CONVERSION}</p>
    </Notice>
  );
}

export function AssetFailure({ error, what }: { error: unknown; what: string }) {
  const words = assetRefusal(error);
  return words ? <Notice tone="error"><strong>{what}:</strong> {words}</Notice> : <Failure error={error} what={what} />;
}
