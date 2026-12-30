/** What the four bridge-arrival routes are built from. Every method takes the actor from the session. */
import { Refusal } from "@sync-stellar/domain";
import type {
  ArrivalBurn, ArrivalOffer, ArrivalQuote, ArrivalQuoteRequest, ArrivalStatus, GuestArrivalQuoteRequest, GuestArrivalRequest, GuestArrivalSourceRequest,
  GroupArrival, GroupArrivalRequest, GuestLatestArrival, LatestArrival, MyArrivals,
} from "@sync-stellar/schemas";
import type { SigningChoice } from "@sync-stellar/identity";

export interface ArrivalsPort {
  /** `key` is the request's idempotency key: the same one finds the same arrival again. */
  quote(userId: string, input: ArrivalQuoteRequest, key: string): Promise<ArrivalQuote>;
  burn(userId: string, id: string): Promise<ArrivalBurn>;
  /** Into a one-coin group: the receiver is made and the member's own call is prepared. */
  intoGroup(userId: string, groupId: string, input: GroupArrivalRequest, key: string, choice?: SigningChoice): Promise<GroupArrival>;
  source(userId: string, id: string, txHash: string): Promise<void>;
  /** Null when missing or not the actor's. */
  status(userId: string, id: string): Promise<ArrivalStatus | null>;
  /** A guest paying an invoice: the checkout link says which, and the key only their browser holds says whose. */
  guestQuote(input: GuestArrivalQuoteRequest, key: string): Promise<ArrivalQuote>;
  guestBurn(input: GuestArrivalRequest): Promise<ArrivalBurn>;
  guestSource(input: GuestArrivalSourceRequest): Promise<void>;
  guestStatus(input: GuestArrivalRequest): Promise<ArrivalStatus | null>;
  /** For checkout: how this invoice could be paid from another chain now, or null. */
  offer(invoice: { claimId: string; expiresAt: number }): Promise<ArrivalOffer | null>;
  latest(userId: string, checkoutToken: string): Promise<LatestArrival>;
  /** What may be offered to a member now, and their own transfers. */
  mine(userId: string): Promise<MyArrivals>;
  guestLatest(checkoutToken: string): Promise<GuestLatestArrival>;
}

const unavailable = async (): Promise<never> => {
  throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "bridge.arrivals" });
};
export const unavailableArrivals: ArrivalsPort = {
  quote: unavailable, burn: unavailable, intoGroup: unavailable, source: unavailable, status: unavailable,
  guestQuote: unavailable, guestBurn: unavailable, guestSource: unavailable, guestStatus: unavailable,
  offer: async () => null, mine: unavailable, latest: unavailable, guestLatest: unavailable,
};

/** The route handlers, spread into the server's handler table. */
export function arrivalHandlers(arrivals: ArrivalsPort) {
  interface Ctx<B> { session: { user: { id: string } }; choice?: SigningChoice; params: unknown; body: B; key: string }
  const id = (ctx: { params: unknown }) => (ctx.params as { id: string }).id;
  return {
    quoteArrival: (ctx: Ctx<unknown>) => arrivals.quote(ctx.session.user.id, ctx.body as ArrivalQuoteRequest, ctx.key),
    arrivalBurn: (ctx: Ctx<unknown>) => arrivals.burn(ctx.session.user.id, id(ctx)),
    groupArrival: (ctx: Ctx<unknown>) => arrivals.intoGroup(ctx.session.user.id, id(ctx), ctx.body as GroupArrivalRequest, ctx.key, ctx.choice),
    async arrivalSource(ctx: Ctx<unknown>) {
      await arrivals.source(ctx.session.user.id, id(ctx), (ctx.body as { txHash: string }).txHash);
      return { ok: true as const };
    },
    guestArrivalQuote: (ctx: Ctx<unknown>) => arrivals.guestQuote(ctx.body as GuestArrivalQuoteRequest, ctx.key),
    guestArrivalBurn: (ctx: Ctx<unknown>) => arrivals.guestBurn(ctx.body as GuestArrivalRequest),
    async guestArrivalSource(ctx: Ctx<unknown>) {
      await arrivals.guestSource(ctx.body as GuestArrivalSourceRequest);
      return { ok: true as const };
    },
    async guestArrival(ctx: Ctx<unknown>) {
      const found = await arrivals.guestStatus(ctx.body as GuestArrivalRequest);
      if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
      return found;
    },
    myArrivals: (ctx: Ctx<unknown>) => arrivals.mine(ctx.session.user.id),
    latestArrival: (ctx: Ctx<unknown>) => arrivals.latest(ctx.session.user.id, (ctx.body as { checkoutToken: string }).checkoutToken),
    guestLatestArrival: (ctx: Ctx<unknown>) => arrivals.guestLatest((ctx.body as { checkoutToken: string }).checkoutToken),
    async arrival(ctx: Ctx<unknown>) {
      const found = await arrivals.status(ctx.session.user.id, id(ctx));
      if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
      return found;
    },
  };
}
