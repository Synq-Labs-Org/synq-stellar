/** A chat card for something that happened to money, shown only from what the server read from a chain. */
import { fundingCardSchema, redeemCardSchema, sharesCardSchema, type ChatEvent } from "@sync-stellar/schemas";
import { moneyCard } from "../lib/events.ts";
import { dateTime, shortTime } from "../lib/network.ts";
import type { Names } from "../types.ts";
import { StatusTag, TxLink } from "./components.tsx";
import "../styles/people.css";

export const isMoneyEvent = (event: ChatEvent): boolean =>
  (event.kind === "FUNDING_STATE" && fundingCardSchema.safeParse(event.payload).success)
  || (event.kind === "SHARES_CREDITED" && sharesCardSchema.safeParse(event.payload).success)
  || (event.kind === "REDEEM_STATE" && redeemCardSchema.safeParse(event.payload).success);

export function MoneyCard({ event, names }: { event: ChatEvent; names: Names }) {
  const card = moneyCard(event, names)!;
  return (
    <li className="money">
      <div className="money-card hair event-card">
        <div className="card-words">
          <div>{card.text}</div>
          <time dateTime={event.occurredAt} title={dateTime(event.occurredAt)}>{shortTime(event.occurredAt)}</time>
        </div>
        <p className="card-state"><StatusTag status={card.status} label={card.label} /></p>
        {card.txHash && <TxLink hash={card.txHash} />}
      </div>
    </li>
  );
}
