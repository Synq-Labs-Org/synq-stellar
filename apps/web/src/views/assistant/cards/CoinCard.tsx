/** One coin on the real market ("Orbit 3"), and the calm card for a coin Sync has no record of. */
import { ISSUER_STATES, type CardOf } from "../../../lib/assistant.ts";
import { Orb } from "../../../ui/Orb.tsx";
import { CardFrame } from "./Frame.tsx";
import { SentenceWithAddresses, WholeAddress } from "./market-copy.tsx";
import { isIssuerWarning, shortUtcDate, splitCoinName } from "./market-format.ts";
import { dateOnly } from "./words.ts";
import "./market.css";

function priceSizeClass(price: string): string {
  if (price.length > 10) return "sync-coin-price is-very-long";
  if (price.length > 7) return "sync-coin-price is-long";
  return "sync-coin-price";
}

export function CoinCard({ card, live = false }: {
  card: CardOf<"COIN">;
  /** True only on the last card in the chat; older cards show the still picture. */
  live?: boolean;
}) {
  const { coin, name, use, issuer, price, moves, powers, more, short } = card.body;
  const { main, code } = splitCoinName(name, coin);
  const warn = isIssuerWarning(short.issuer);
  const checkedShort = shortUtcDate(powers.checkedOn, card.source.at);
  const moreLines = [
    issuer,
    ...(short.price !== null ? [price] : []),
    moves,
    `${powers.words} (checked on ${dateOnly(powers.checkedOn)})`,
    ...more,
  ];

  return (
    <CardFrame card={card} className="sync-mkt-card">
      <div className="sync-coin">
        <div className="sync-coin-stage">
          <div className="sync-coin-orbit-wrap">
            <svg className="sync-coin-rings" viewBox="0 0 360 320" aria-hidden="true">
              <ellipse cx="180" cy="160" rx="164" ry="86" transform="rotate(18 180 160)" />
            </svg>
            <div className="sync-coin-orb">
              <Orb look="silver" size={280} live={live} />
              <div className="sync-coin-inorb">
                {short.price !== null ? (
                  <>
                    <strong className={priceSizeClass(short.price)}>{short.price}</strong>
                    <span className="sync-coin-unit">US dollars</span>
                  </>
                ) : (
                  <strong className="sync-coin-unknown">Price not known</strong>
                )}
              </div>
            </div>
          </div>
          {short.price === null && <p className="sync-coin-price-full">{price}</p>}
        </div>

        <div className="sync-coin-info">
          <h3 className="sync-coin-name">
            {main}{code && <span className="sync-coin-code">{code}</span>}
          </h3>
          <p className={warn ? "sync-coin-issuer is-warn" : "sync-coin-issuer"}>
            {warn && <span className="sync-coin-issuer-q" aria-hidden="true">?</span>}
            <span>{ISSUER_STATES[short.issuer]}</span>
          </p>
          <p className="sync-coin-say">{short.about}</p>
          <p className="sync-coin-say">{short.low}</p>
          <p className="sync-coin-power">
            {short.power} <span className="sync-coin-checked">checked {checkedShort}</span>
          </p>
          <p className="sync-coin-use">{use}</p>

          <details className="sync-more sync-mkt-more sync-coin-more">
            <summary>More</summary>
            {moreLines.map((line, i) => <SentenceWithAddresses key={i} text={line} />)}
          </details>
        </div>
      </div>
    </CardFrame>
  );
}

export function UnknownCoinCard({ card }: { card: CardOf<"UNKNOWN_COIN"> }) {
  return (
    <CardFrame card={card} className="sync-mkt-card">
      <div className="sync-unk">
        <p className="sync-unk-says">{card.body.says}</p>
        {card.body.address && <WholeAddress address={card.body.address} />}
      </div>
    </CardFrame>
  );
}
