import { randomUUID } from "node:crypto";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  createPipeline, credentialsOf, decodeAuth, EstimateUnavailable,
  type ChainClient, type EnvelopeSigner, type ExecutionRecord, type ExecutionStore, type ExpectedAuth, type Invocation, type PipelineDeps, type Reservation, type WireInvocation, type ActionRequest } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";

export interface AllowedCall {
  readonly contract: string;
  readonly fn: string;
  /** May appear only as a nested authorization (for example a token transfer), never as the sponsored call. */
  readonly nestedOnly?: boolean;
}

export interface Quota { readonly maxStroops: bigint; readonly maxOperations: number }

export interface SponsorPolicy {
  readonly allow: readonly AllowedCall[];
  readonly maxFeeStroops: bigint;
  /** For ways out and safety calls: see `ActionRequest.restoreFeeStroops`. */
  readonly restoreFeeStroops?: bigint;
  /** See `ActionRequest.memberRestores`. */
  readonly memberRestores?: boolean;
  readonly perSession: Quota;
  readonly perAccount: Quota;
  readonly global: Quota;
  /** Counts against its own quota rows, so that what fills the ordinary pool cannot block these calls. */
  readonly pool?: string;
  /** A second set of quota rows, drawn on only when the ones above have no room. It must name another pool. */
  readonly overflow?: { readonly pool: string; readonly perSession: Quota; readonly perAccount: Quota; readonly global: Quota };
}

export interface SponsorRequest {
  /** Taken from the authenticated session, never from the request body. */
  readonly sessionId: string;
  readonly accountId: string;
  /** Idempotency key within the account. */
  readonly requestKey: string;
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly xdr.ScVal[];
  /** Authorization entries already signed by their owners. The sponsor never signs one. */
  readonly auth: readonly string[];
  readonly groupId?: string;
  /** A member's payment that restores entries for them: see `ActionRequest.wake`. */
  readonly wake?: ActionRequest["wake"];
}

export interface SponsorDeps {
  readonly client: ChainClient;
  readonly store: ExecutionStore;
  /** The separate fee-source account. It only ever signs envelopes. */
  readonly signer: EnvelopeSigner;
  readonly policy: SponsorPolicy;
  readonly poll?: PipelineDeps["poll"];
  readonly verifyEffect?: PipelineDeps["verifyEffect"];
  readonly checkpoint?: PipelineDeps["checkpoint"];
  /** For calls the RPC cannot simulate. The same screening, fee cap and quotas apply. */
  readonly localEstimate?: PipelineDeps["localEstimate"];
  /** Estimates running at once in this process, for each quota pool. Over it a call is refused, never queued. */
  readonly estimateCaps?: { readonly perAccount: number; readonly total: number };
}

const DEFAULT_ESTIMATE_CAPS = { perAccount: 1, total: 2 };
/** Process-wide, since a sponsor is built for each request. Keys are pool then account; an entry is one running estimate. */
const estimating = new Map<string, Map<string, number>>();

/** Takes a slot, or throws. */
function estimateSlot(pool: string, account: string, caps: { perAccount: number; total: number }): () => void {
  const running = estimating.get(pool) ?? new Map<string, number>();
  estimating.set(pool, running);
  const mine = running.get(account) ?? 0;
  if (mine >= caps.perAccount) throw new Refusal("ESTIMATES_BUSY", { scope: "ACCOUNT" });
  if ([...running.values()].reduce((a, b) => a + b, 0) >= caps.total) throw new Refusal("ESTIMATES_BUSY", { scope: "GLOBAL" });
  running.set(account, mine + 1);
  return () => {
    const left = running.get(account)! - 1;
    if (left) running.set(account, left);
    else running.delete(account);
  };
}

const fromWire = (node: WireInvocation): Invocation => ({
  contract: node.contract, fn: node.fn, args: node.args.map((a) => xdr.ScVal.fromXdr(a, "base64")), sub: node.sub.map(fromWire),
});

/** Checks the request against policy and returns the authorization it is allowed to carry. */
export function screenRequest(policy: SponsorPolicy, sponsor: string, request: SponsorRequest): ExpectedAuth[] {
  const allowed = (contract: string, fn: string, nested: boolean) =>
    policy.allow.some((a) => a.contract === contract && a.fn === fn && (nested || !a.nestedOnly));
  if (!StrKey.isValidContract(request.contract) || !allowed(request.contract, request.fn, false)) {
    throw new Refusal("SPONSOR_CALL_NOT_ALLOWED", { contract: request.contract, fn: request.fn });
  }
  return request.auth.map((text) => {
    let entry: xdr.SorobanAuthorizationEntry;
    try {
      entry = xdr.SorobanAuthorizationEntry.fromXdr(text, "base64");
    } catch {
      throw new Refusal("SPONSOR_AUTH_MALFORMED");
    }
    const credentials = credentialsOf(entry);
    // Source-account credentials would be authorized by the sponsor's envelope signature.
    if (!credentials) throw new Refusal("SPONSOR_SOURCE_AUTH_REFUSED");
    if (Address.fromScAddress(credentials.address).toString() === sponsor) throw new Refusal("SPONSOR_SOURCE_AUTH_REFUSED");
    if (credentials.signature.type === "scvVoid") throw new Refusal("SPONSOR_AUTH_UNSIGNED");
    const decoded = decodeAuth(entry, sponsor);
    const root = decoded.invocation;
    if (root.contract !== request.contract || root.fn !== request.fn) throw new Refusal("SPONSOR_AUTH_ROOT_MISMATCH", { contract: root.contract, fn: root.fn });
    const walk = (node: WireInvocation) => {
      for (const child of node.sub) {
        if (!allowed(child.contract, child.fn, true)) throw new Refusal("SPONSOR_CALL_NOT_ALLOWED", { contract: child.contract, fn: child.fn });
        walk(child);
      }
    };
    walk(root);
    return { address: decoded.address, invocation: fromWire(root) };
  });
}

export function createSponsor(deps: SponsorDeps) {
  const { policy, signer } = deps;
  return {
    address: signer.publicKey,
    /**
     * Screens, simulates, caps the fee, reserves quota, signs the envelope, persists and submits.
     * Every refusal is thrown before the signer is called. A call that needs a local estimate is charged one operation of
     * its session's and account's quota before the estimator runs, whatever comes of it.
     */
    async sponsor(request: SponsorRequest): Promise<ExecutionRecord> {
      const auth = screenRequest(policy, signer.publicKey, request);
      const prefix = policy.pool ? `${policy.pool}:` : "";
      const scope = (kind: Reservation["scopes"][number]["kind"], id: string, quota: Quota) => ({ kind, id, ...quota });
      const callerScopes = [
        scope("SESSION", `${prefix}${request.sessionId}`, policy.perSession), scope("ACCOUNT", `${prefix}${request.accountId}`, policy.perAccount),
      ];
      const overflowScopes = (o: NonNullable<SponsorPolicy["overflow"]>) => [
        scope("SESSION", `${o.pool}:${request.sessionId}`, o.perSession), scope("ACCOUNT", `${o.pool}:${request.accountId}`, o.perAccount),
        scope("GLOBAL", o.pool, o.global),
      ];
      /** The charge is its own row, which nothing moves on, so no outcome of the call gives the operation back. */
      async function admitEstimate(): Promise<() => void> {
        const release = estimateSlot(policy.pool ?? "", request.accountId, deps.estimateCaps ?? DEFAULT_ESTIMATE_CAPS);
        try {
          const attempt = await deps.store.open({ actionKey: `sponsor-estimate:${request.accountId}:${randomUUID()}`, kind: "SPONSOR_ESTIMATE", expected: {} });
          await deps.store.transition(attempt.id, attempt.version, "VALIDATED", { reservation: { feeStroops: 0n, scopes: callerScopes } });
        } catch (error) {
          release();
          throw error;
        }
        return release;
      }
      const pipeline = createPipeline({
        client: deps.client, store: deps.store, envelopeSigner: signer, admitEstimate,
        reservation: (feeStroops) => ({
          feeStroops,
          scopes: [...callerScopes, scope("GLOBAL", policy.pool ?? "global", policy.global)],
          ...(policy.overflow ? { overflow: overflowScopes(policy.overflow) } : {}),
        }),
        ...(deps.poll ? { poll: deps.poll } : {}),
        ...(deps.verifyEffect ? { verifyEffect: deps.verifyEffect } : {}),
        ...(deps.checkpoint ? { checkpoint: deps.checkpoint } : {}),
        ...(deps.localEstimate ? { localEstimate: deps.localEstimate } : {}),
      });
      const record = await pipeline.run({
        actionKey: `sponsor:${request.accountId}:${request.requestKey}`,
        kind: "SPONSORED",
        source: signer.publicKey,
        call: { contract: request.contract, fn: request.fn, args: request.args },
        auth,
        presignedAuth: request.auth,
        maxFeeStroops: policy.maxFeeStroops,
        ...(policy.restoreFeeStroops === undefined ? {} : { restoreFeeStroops: policy.restoreFeeStroops }),
        ...(request.wake ? { wake: request.wake } : policy.memberRestores ? { memberRestores: true } : {}),
        ...(request.groupId ? { groupId: request.groupId } : {}),
      }).catch((error: unknown) => {
        // The row is left resumable: the same request key may be sent again. The caller is still told a code.
        throw error instanceof EstimateUnavailable ? new Refusal(error.code, error.detail) : error;
      });
      if (record.state === "REJECTED") throw new Refusal(record.denialCode ?? "SPONSOR_REFUSED", { executionId: record.id });
      return record;
    },
  };
}

export * from "./deployment.ts";
