/** The 402 challenge is untrusted input. Only the entry that equals the allowlisted terms is kept. */
import { Refusal } from "@sync-stellar/domain";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { z } from "zod";

export interface ResearchService {
  readonly serviceId: string;
  /** Exact URL, the same string as the purse grant. */
  readonly resource: string;
  readonly recipient: string;
  readonly asset: string;
  /** The listed price. A challenge asking anything else is refused. */
  readonly priceAtoms: bigint;
  /** The longest signature lifetime the client will grant. */
  readonly maxTimeoutSeconds: number;
  /** Observation ids the delivery must contain. */
  readonly requiredIds: readonly string[];
}

const Requirement = z.looseObject({
  scheme: z.string(), network: z.string(), asset: z.string(), amount: z.string(), payTo: z.string(),
  maxTimeoutSeconds: z.number().int().positive(), extra: z.record(z.string(), z.unknown()).optional(),
});
const Challenge = z.looseObject({
  x402Version: z.literal(2),
  resource: z.looseObject({ url: z.string().max(2048) }),
  accepts: z.array(Requirement).min(1).max(8),
});

export function validateChallenge(header: string | undefined, service: ResearchService): PaymentRequired {
  const refuse = (field: string) => new Refusal("CHALLENGE_MISMATCH", { field, service: service.serviceId });
  if (!header || header.length > 16 * 1024) throw refuse("header");
  let raw: unknown;
  try {
    raw = decodePaymentRequiredHeader(header);
  } catch {
    throw refuse("header");
  }
  const parsed = Challenge.safeParse(raw);
  if (!parsed.success) throw refuse("shape");
  if (parsed.data.resource.url !== service.resource) throw refuse("resource");
  const candidates = parsed.data.accepts.filter((a) => a.scheme === "exact" && a.network === "stellar:testnet");
  if (candidates.length === 0) throw refuse("network");
  const differs = (a: z.infer<typeof Requirement>): string | null =>
    a.asset !== service.asset ? "asset"
      : a.payTo !== service.recipient ? "payTo"
        : a.amount !== service.priceAtoms.toString() ? "amount"
          : a.maxTimeoutSeconds > service.maxTimeoutSeconds ? "maxTimeoutSeconds"
            : a.extra?.areFeesSponsored !== true ? "areFeesSponsored" : null;
  const match = candidates.find((a) => differs(a) === null);
  if (!match) throw refuse(differs(candidates[0]!)!);
  return { ...(raw as PaymentRequired), accepts: [match as PaymentRequired["accepts"][number]] };
}
