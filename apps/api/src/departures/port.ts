/** What the departure routes are built from. Every method takes the actor from the session. */
import { Refusal } from "@sync-stellar/domain";
import type { CreateDepartureRequest, Departure, DepartureList, DepartureSignatureRequest, DepartureSigning } from "@sync-stellar/schemas";
import type { SigningChoice } from "@sync-stellar/identity";

export interface DeparturesPort {
  list(userId: string): Promise<DepartureList>;
  /** `key` is the request's idempotency key: the same one finds the same transfer again. */
  create(userId: string, key: string, input: CreateDepartureRequest): Promise<Departure>;
  get(userId: string, id: string): Promise<Departure>;
  prepare(userId: string, id: string, choice?: SigningChoice): Promise<DepartureSigning>;
  sign(userId: string, sessionId: string, id: string, input: DepartureSignatureRequest): Promise<Departure>;
}

const unavailable = async (): Promise<never> => {
  throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "bridge.departures" });
};
export const unavailableDepartures: DeparturesPort = { list: unavailable, create: unavailable, get: unavailable, prepare: unavailable, sign: unavailable };

/** The route handlers, spread into the server's handler table. */
export function departureHandlers(departures: DeparturesPort) {
  interface Ctx { session: { user: { id: string } }; choice: SigningChoice; params: unknown; body: unknown; key: string }
  const who = (ctx: Ctx) => ctx.session.user.id;
  const id = (ctx: Ctx) => (ctx.params as { id: string }).id;
  return {
    myDepartures: (ctx: Ctx) => departures.list(who(ctx)),
    createDeparture: (ctx: Ctx) => departures.create(who(ctx), ctx.key, ctx.body as CreateDepartureRequest),
    departure: (ctx: Ctx) => departures.get(who(ctx), id(ctx)),
    prepareDeparture: (ctx: Ctx) => departures.prepare(who(ctx), id(ctx), ctx.choice),
    signDeparture: (sessionId: string, ctx: Ctx) => departures.sign(who(ctx), sessionId, id(ctx), ctx.body as DepartureSignatureRequest),
  };
}
