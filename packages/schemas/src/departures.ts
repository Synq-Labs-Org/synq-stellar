/** USDC a member sends from their own account to an address on another chain (docs/DEPARTURES.md). Browser-safe. */
import { z } from "zod";
import { atomsSchema, hex32Schema } from "./common.ts";
import { invocationSchema, signingAuthorizationSchema, submitSignatureRequestSchema } from "./dto.ts";
import type { RouteDef } from "./routes.ts";

const domain = z.number().int().min(0).max(0xffffffff);
const evmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const txHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const positive = atomsSchema.refine((v) => v !== "0", "must be above zero");

export const createDepartureRequestSchema = z.strictObject({ domain, recipient: evmAddress, amountAtoms: positive });
export type CreateDepartureRequest = z.infer<typeof createDepartureRequestSchema>;

export const DEPARTURE_STATES = ["APPROVE", "APPROVING", "BURN", "BURNING", "BURNED", "ATTESTED", "ARRIVED"] as const;
export const departureSchema = z.object({
  id: hex32Schema, state: z.enum(DEPARTURE_STATES), domain, chainId: z.number().int().positive(), chainName: z.string(), recipient: evmAddress,
  /** What leaves the account: the typed amount cut to six decimals. */
  amountAtoms: atomsSchema,
  /** The most that is taken on the way, as signed; once Circle has attested, exactly what is taken. */
  feeAtoms: atomsSchema, arrivesAtoms: atomsSchema, feeFinal: z.boolean(),
  /** How long after the second signature the money is usually there. */
  expectedSeconds: z.number().int().positive(),
  createdAt: z.iso.datetime(), sentAt: z.iso.datetime().optional(), burnTxHash: hex32Schema.nullable(), mintTxHash: txHash.nullable(), reason: z.string().nullable(),
  /** Once attested: the call anybody can send on the other chain, should Circle not mint it. */
  manual: z.object({ chainId: z.number().int().positive(), to: evmAddress, data: z.string().regex(/^0x([0-9a-f]{2})+$/) }).nullable(),
});
export type Departure = z.infer<typeof departureSchema>;

export const departureListSchema = z.object({
  /** Where money may be sent now; empty while nothing is switched on. */
  chains: z.array(z.object({ domain, chainId: z.number().int().positive(), name: z.string(), expectedSeconds: z.number().int().positive() })),
  departures: z.array(departureSchema),
});
export type DepartureList = z.infer<typeof departureListSchema>;

export const departureSigningSchema = z.object({
  operationId: z.uuid(), step: z.enum(["APPROVE", "BURN"]), invocation: invocationSchema,
  networkId: hex32Schema, signingPayload: z.string(), expiresAt: z.iso.datetime(), credentialId: z.string(), rpId: z.string(),
  allowCredentials: z.array(z.object({ type: z.literal("public-key"), id: z.string() })), authorization: signingAuthorizationSchema,
});
export type DepartureSigning = z.infer<typeof departureSigningSchema>;
export const departureSignatureRequestSchema = z.strictObject({ operationId: z.uuid(), signature: submitSignatureRequestSchema });
export type DepartureSignatureRequest = z.infer<typeof departureSignatureRequestSchema>;

const mine = { auth: "session", personal: true, notFound: "RESOURCE_NOT_FOUND", params: z.strictObject({ id: hex32Schema }) } as const;

export const departureRoutes = {
  myDepartures: { method: "GET", path: "/v1/departures", summary: "Where USDC may be sent now, and the member's own transfers out", auth: "session", personal: true, response: departureListSchema },
  createDeparture: { method: "POST", path: "/v1/departures", summary: "The terms of a transfer to another chain: amount, fee and address. Nothing is signed or sent", auth: "session", personal: true, body: createDepartureRequestSchema, response: departureSchema, replay: "rebuild" },
  departure: { ...mine, method: "GET", path: "/v1/departures/:id", summary: "Where the money is", response: departureSchema },
  prepareDeparture: { ...mine, method: "POST", path: "/v1/departures/:id/prepare", summary: "The next call for the member's passkey", body: z.strictObject({}), response: departureSigningSchema, replay: false },
  signDeparture: { ...mine, method: "POST", path: "/v1/departures/:id/signature", summary: "Send the signed call once; asking again only finds out what happened", body: departureSignatureRequestSchema, response: departureSchema, replay: "rerun" },
} as const satisfies Record<string, RouteDef>;
