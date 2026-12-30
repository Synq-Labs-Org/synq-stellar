/** The drawing of each card. A type without one does not compile. */
import type { PictureCard } from "../../../lib/assistant.ts";
import { CoinCard, UnknownCoinCard } from "./CoinCard.tsx";
import { LookBackCard } from "./LookBackCard.tsx";
import { MoodCard } from "./MoodCard.tsx";
import { OptionsCard } from "./OptionsCard.tsx";
import { PoolCard } from "./PoolCard.tsx";

export function Card({ card, turnId, groupId, live = false }: {
  card: PictureCard;
  /** The answer the card is of. Null where it is only shown, and then no option can be pressed. */
  turnId: string | null;
  /** The group whose rules an option would fill. */
  groupId: string;
  /** The newest card on the page: its glass moves, and older ones keep the still picture. */
  live?: boolean;
}) {
  switch (card.type) {
    case "OPTIONS": return <OptionsCard card={card} turnId={turnId} groupId={groupId} live={live} />;
    case "LOOK_BACK": return <LookBackCard card={card} />;
    case "POOL": return <PoolCard card={card} live={live} />;
    case "COIN": return <CoinCard card={card} live={live} />;
    case "UNKNOWN_COIN": return <UnknownCoinCard card={card} />;
    case "MOOD": return <MoodCard card={card} />;
  }
}
