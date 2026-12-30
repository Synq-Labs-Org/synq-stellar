/** Wires the payment service and the request service to each other, and the pass a worker makes over both. */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { RelyingParty } from "@sync-stellar/identity";
import type { Pool, WasmPins } from "@sync-stellar/ledger";
import type { PaymentsOptions } from "./config.ts";
import { createRequests } from "./requests.ts";
import { createWalletSends } from "../wallet-send/service.ts";
import { createPayments, INVOICE_KEY_PREFIX, type Payments } from "./service.ts";
import type { EngineCheckpoint, IntentView } from "@sync-stellar/payments";

/** Another service with its own say over a payment and its own pass over what ended, as invoices are. */
export interface PaymentHooks {
  assertMayApprove(userId: string, intentId: string, reference: string | null): Promise<void>;
  /** May be told of the same payment again. */
  ended(view: IntentView): Promise<void>;
  /** Returns what could not be done, for the log. */
  tick(): Promise<string[]>;
}

export function composePayments(deps: {
  pool: Pool; client: ChainClient; relyingParty: RelyingParty; pins: WasmPins | null; options: PaymentsOptions; poll?: { attempts: number; intervalMs: number };
  log?: (line: string) => void;
  checkpoint?: (point: EngineCheckpoint) => void;
}) {
  const { pool, client } = deps;
  const requests = createRequests({ pool, client, payments: () => payments, enabled: deps.options.flags.requests });
  const log = deps.log ?? ((line: string) => console.warn(line));
  const also: PaymentHooks[] = [];
  /** Passes of services that have no say over a payment. */
  const passes: PaymentHooks["tick"][] = [];
  /** Nothing but invoices attaches a hook. Without one, a payment made for an invoice may not go anywhere new. */
  const invoicing = () => also.length > 0;
  /** Every one is asked before an approval and before a send; any may refuse. */
  const check = {
    async assertMayApprove(userId: string, intentId: string, reference: string | null): Promise<void> {
      await requests.requests.assertMayApprove(userId, intentId, reference);
      if (!invoicing()) {
        const { rows } = await pool.query("SELECT 1 FROM payment_intents WHERE id = $1 AND starts_with(idempotency_key, $2)", [intentId, INVOICE_KEY_PREFIX]);
        if (rows.length) throw new Refusal("REQUEST_NOT_PAYABLE");
      }
      for (const hook of also) await hook.assertMayApprove(userId, intentId, reference);
    },
  };
  /** A receipt for a confirmed payment, or the card that says one to a contact failed. Both are written once. */
  async function ended(view: IntentView): Promise<void> {
    for (const result of await Promise.allSettled(also.map(async (hook) => hook.ended(view)))) {
      // The code and nothing else: a hook's message could carry what a payment was for. The pass repeats what was missed.
      if (result.status === "rejected") log(`payment hook failed: ${result.reason instanceof Refusal ? result.reason.code : "UNAVAILABLE"}`);
    }
    if (view.state === "CONFIRMED") await requests.reportConfirmed();
    else if (view.state === "FAILED") await requests.reportFailed(view.userId, view.id, view.terms.recipient.address);
  }
  const payments: Payments = createPayments({ ...deps, requests: check, onEnded: ended, invoicing });

  /** A linked wallet's own payment: no relayer and no router, on under the same switch as payments. */
  const walletSends = createWalletSends({
    pool, client, origins: deps.relyingParty.origins, directory: payments.who, enabled: deps.options.flags.engine,
    ...(deps.poll ? { poll: deps.poll } : {}),
  });

  /**
   * After a restart and on a timer: finds out what became of open payments, reports the confirmed ones and follows open
   * requests. Returns what could not be done, for the log; nothing here stops at the first failure.
   */
  async function tick(): Promise<string[]> {
    const problems: string[] = [];
    for (const r of await payments.engine.recover()) {
      if (r.error) problems.push(`payment ${r.id}: ${r.error}`);
      else if (r.state === "FAILED") {
        const { rows } = await pool.query<{ user_id: string; address: string }>(
          "SELECT user_id, terms->'recipient'->>'address' AS address FROM payment_intents WHERE id = $1", [r.id]);
        await requests.reportFailed(rows[0]!.user_id, r.id, rows[0]!.address).catch(() => problems.push(`card ${r.id}: UNAVAILABLE`));
      }
    }
    const { rows } = await pool.query<{ user_id: string }>(
      "SELECT n.user_id FROM payment_new_accounts n JOIN users u ON u.id = n.user_id WHERE u.smart_account IS NULL LIMIT 100");
    for (const row of rows) await payments.who.adopt(row.user_id).catch(() => problems.push(`account ${row.user_id}: UNAVAILABLE`));
    for (const r of await requests.reportConfirmed()) problems.push(`receipt ${r.intentId}: ${r.error}`);
    for (const r of await requests.requests.sweep()) problems.push(`request ${r.id}: ${r.error}`);
    problems.push(...await payments.sweepActivations());
    problems.push(...await walletSends.tick());
    for (const hook of also) problems.push(...await hook.tick().catch(() => ["hook: UNAVAILABLE"]));
    for (const pass of passes) problems.push(...await pass().catch(() => ["pass: UNAVAILABLE"]));
    return problems;
  }

  return { payments, requests, walletSends, tick, attach: (hooks: PaymentHooks): void => void also.push(hooks), attachPass: (pass: PaymentHooks["tick"]): void => void passes.push(pass) };
}
export type PaymentServices = ReturnType<typeof composePayments>;
