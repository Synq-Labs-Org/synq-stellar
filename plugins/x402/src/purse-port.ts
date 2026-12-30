/** What this plugin needs from a purse. packages/research-purse satisfies it; plugins do not import that package. */
export interface PurseQuote {
  readonly resource: string;
  readonly method: "GET" | "POST";
  readonly network: string;
  readonly asset: string;
  readonly recipient: string;
  readonly amount: bigint;
  readonly expiresAt: Date;
}

export interface PurseReservation {
  readonly requestKey: string;
  readonly state: "RESERVED" | "PAYING" | "UNCERTAIN" | "SETTLED" | "RELEASED";
  readonly quote: PurseQuote;
  readonly payment: Readonly<Record<string, string>> | null;
  readonly validUntilLedger: number | null;
}

export interface PurseReceipt {
  readonly txHash: string;
  readonly contentHash: string | null;
}

export interface PursePort<R extends PurseReceipt> {
  readonly account: string;
  get(requestKey: string): Promise<PurseReservation | null>;
  reserve(request: { requestKey: string; mode: "X402"; quote: PurseQuote }): Promise<PurseReservation>;
  begin(requestKey: string, attempt: { payment: Record<string, string>; validUntilLedger: number }): Promise<PurseReservation>;
  settle(requestKey: string, proof: { paidAtoms: bigint; txHash: string; ledger: number; contentHash?: string }): Promise<R>;
  release(requestKey: string, proof: { kind: "NOT_SENT" } | { kind: "EXPIRED_UNUSED"; observedLedger: number }): Promise<unknown>;
  uncertain(requestKey: string, reason: string): Promise<unknown>;
  receipt(requestKey: string): Promise<R | null>;
}
