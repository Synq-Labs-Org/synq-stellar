import type {
  AuthorisePaymentRequest, CreateSwapRequest, SigningPayloadRequest, SwapAvailability, SwapDto, SwapList, SwapSigningPayload,
} from "@sync-stellar/schemas";
import type { CapabilitiesPort } from "../ports.ts";

/**
 * Each method takes the signed-in member first and answers only about their own swaps. These routes are the only way
 * a swap starts: nothing else in the server holds this port or the engine behind it, and no agent has a session.
 */
export interface SwapsPort {
  availability(): Promise<SwapAvailability>;
  list(userId: string): Promise<SwapList>;
  create(userId: string, key: string, input: CreateSwapRequest): Promise<SwapDto>;
  get(userId: string, id: string): Promise<SwapDto>;
  signingPayload(userId: string, id: string, input: SigningPayloadRequest, sessionHash?: string): Promise<SwapSigningPayload>;
  authorise(userId: string, id: string, input: AuthorisePaymentRequest): Promise<SwapDto>;
  submit(userId: string, id: string): Promise<SwapDto>;
  cancel(userId: string, id: string): Promise<SwapDto>;
  capabilities(): ReturnType<CapabilitiesPort["list"]>;
}
