/**
 * Sessions do not record which passkey opened them. So before a member approves, activates, links a wallet or pays, the
 * account is asked whether a passkey has lost its rule; if one has, the member's sessions end and nothing is done. Ways
 * out never ask: the chain itself refuses the removed passkey there, and no read may stand between a member and theirs.
 */
import type { DeparturesPort } from "./departures/port.ts";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { listCredentials, syncAccount } from "@sync-stellar/identity";
import type { Invoices } from "@sync-stellar/invoices";
import type { Pool } from "@sync-stellar/ledger";
import { WAYS_OUT } from "./account-checks.ts";
import type { ArrivalsPort } from "./arrivals/port.ts";
import type { PaymentPort, RecurringPort, RequestPort, SponsorPort, WalletPort } from "./ports.ts";
import type { PrivatePort } from "./private/port.ts";
import type { SwapsPort } from "./swaps/port.ts";
import type { WalletSendPort } from "./wallet-send/port.ts";
import type { AccountSendPort } from "./account-send/port.ts";

const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function passkeyChecks(pool: Pool, client: ChainClient, webauthnVerifier: string) {
  async function current(userId: string): Promise<void> {
    const { rows } = await pool.query<{ smart_account: string }>(
      `SELECT smart_account FROM users u WHERE u.id = $1 AND u.smart_account IS NOT NULL
         AND (SELECT count(*) FROM credentials c WHERE c.user_id = u.id AND c.removed_at IS NULL) >= 2`, [userId]);
    // With one passkey there is none that could have been removed: the last rule cannot go.
    if (!rows[0]) return;
    const working = (await listCredentials(pool, userId)).filter((c) => c.active);
    const now = await (async () => {
      // Not from behind the latest ledger, or a passkey just added would look removed.
      const minLedger = (await (await client.rpc()).getLatestLedger()).sequence;
      return syncAccount({ pool, client, webauthnVerifier }, userId, rows[0]!.smart_account, { minLedger, archived: true });
    })().catch(() => { throw new Refusal("READ_UNAVAILABLE"); });
    if (working.some((c) => !now.some((n) => n.credentialId === c.credentialId && n.active))) throw new Refusal("SESSION_EXPIRED");
  }

  return {
    sponsor: (port: SponsorPort): SponsorPort => ({
      ...port,
      async submit(userId, operationId, signature, sessionId) {
        const own = UUID.test(operationId)
          ? (await pool.query<{ kind: string }>("SELECT kind FROM operations WHERE id = $1 AND user_id = $2", [operationId, userId])).rows[0] : undefined;
        if (own && !WAYS_OUT.has(own.kind)) await current(userId);
        return port.submit(userId, operationId, signature, sessionId);
      },
      async activate(userId, target, sessionId) {
        await current(userId);
        return port.activate(userId, target, sessionId);
      },
    }),

    recurring: (port: RecurringPort): RecurringPort => ({
      ...port,
      async approve(userId, id, input) {
        await current(userId);
        return port.approve(userId, id, input);
      },
    }),

    wallets: (port: WalletPort): WalletPort => ({
      ...port,
      async challenge(userId, sessionHash, input) {
        await current(userId);
        return port.challenge(userId, sessionHash, input);
      },
      async verify(userId, sessionHash, input) {
        await current(userId);
        return port.verify(userId, sessionHash, input);
      },
    }),

    payments: (port: PaymentPort): PaymentPort => ({
      ...port,
      async authorise(userId, id, input) {
        await current(userId);
        return port.authorise(userId, id, input);
      },
      async activate(userId) {
        await current(userId);
        return port.activate(userId);
      },
    }),

    swaps: (port: SwapsPort): SwapsPort => ({
      ...port,
      async authorise(userId, id, input) {
        await current(userId);
        return port.authorise(userId, id, input);
      },
    }),

    private: (port: PrivatePort): PrivatePort => ({
      ...port,
      async putKey(caller, input) {
        await current(caller.userId);
        return port.putKey(caller, input);
      },
      async payIn(caller, input) {
        await current(caller.userId);
        return port.payIn(caller, input);
      },
      async submitPayIn(caller, input) {
        await current(caller.userId);
        return port.submitPayIn(caller, input);
      },
    }),

    // Money going to somebody, like any payment from the account. Leaving a group never comes through here.
    accountSends: (port: AccountSendPort): AccountSendPort => ({
      ...port,
      async create(caller, key, input) {
        await current(caller.userId);
        return port.create(caller, key, input);
      },
      async submit(caller, id, signature) {
        await current(caller.userId);
        return port.submit(caller, id, signature);
      },
    }),
    departures: (port: DeparturesPort): DeparturesPort => ({
      ...port,
      async sign(userId, sessionId, id, input) {
        await current(userId);
        return port.sign(userId, sessionId, id, input);
      },
    }),

    walletSends: (port: WalletSendPort): WalletSendPort => ({
      ...port,
      async create(userId, key, input) {
        await current(userId);
        return port.create(userId, key, input);
      },
      async submit(userId, id, input) {
        await current(userId);
        return port.submit(userId, id, input);
      },
    }),

    // Where a business is paid, what it signs and what a member pays of it. Voiding, recording and reading never ask.
    invoices: (service: Invoices): Invoices => ({
      ...service,
      businesses: {
        ...service.businesses,
        async setReceiving(userId, sessionHash, businessId) {
          await current(userId);
          return service.businesses.setReceiving(userId, sessionHash, businessId);
        },
      },
      async issue(userId, id, input) {
        await current(userId);
        return service.issue(userId, id, input);
      },
      async pay(userId, token, choices) {
        await current(userId);
        return service.pay(userId, token, choices);
      },
    }),

    // Only the burn: what follows it, and the way back, never ask.
    arrivals: (port: ArrivalsPort): ArrivalsPort => ({
      ...port,
      async burn(userId, id) {
        await current(userId);
        return port.burn(userId, id);
      },
    }),

    payee: (userId: string): Promise<void> => current(userId).then(() => {}),

    requests: (port: RequestPort): RequestPort => ({
      ...port,
      async pay(userId, id, input) {
        await current(userId);
        return port.pay(userId, id, input);
      },
    }),
  };
}
