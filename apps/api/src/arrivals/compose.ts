/** Wires the arrival routes to the chain. The API signs nothing for a relayer: the worker in workers/arrivals sends. */
import type { AssetGroupsPort } from "../asset-groups.ts";
import { createPipeline, type ChainClient, type EnvelopeSigner, type ExecutionStore } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createArrivalChainPort, createArrivalStore, createGroupStatus, type ArrivalRouteGate } from "@sync-stellar/funding";
import { createAccountBindings, TESTNET_SMART_ACCOUNT } from "@sync-stellar/identity";
import { createExecutionStore, readWorkerPasses, type Pool } from "@sync-stellar/ledger";
import { arrivalGate, ARRIVAL_RECEIVER, createRouteChecks, DEPOSIT_RECEIVER_CODE_HASH, STELLAR, type RouteChecks } from "@sync-stellar/plugin-cctp";
import type { Quota } from "@sync-stellar/sponsor";
import { createContractDeployer } from "../contract-deployer.ts";
import { createGroupArrivals } from "./group.ts";
import type { ArrivalsPort } from "./port.ts";
import { createArrivalsPort, type ArrivalInvoicePort, type ArrivalReceiverDeployer } from "./service.ts";

/** Stands for the invoice service until it is composed: see `composePorts`. */
export function laterInvoices() {
  let held: ArrivalInvoicePort | undefined;
  const get = () => {
    if (!held) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "invoices" });
    return held;
  };
  const port: ArrivalInvoicePort = {
    terms: async (token, guest) => get().terms(token, guest), open: async (ref, guest) => get().open(ref, guest), refOf: async (token) => get().refOf(token),
    status: async (ref, now) => get().status(ref, now), outcome: async (ref, tx) => get().outcome(ref, tx),
  };
  return { port, attach(invoices: ArrivalInvoicePort) { held = invoices; } };
}

export interface ArrivalsComposeOptions {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly sponsor?: EnvelopeSigner;
  /** The store that stops short of the sponsor's reserve, and the ceilings of one receiver creation. */
  readonly store?: ExecutionStore;
  readonly limits: { readonly maxFeeStroops: bigint; readonly perSession: Quota; readonly perAccount: Quota; readonly global: Quota };
  readonly invoices?: ArrivalInvoicePort;
  /** The asset groups, so that money from another chain can join one. */
  readonly groups?: AssetGroupsPort;
  /** The routes this server was started with; without it every one is closed. */
  readonly gate?: ArrivalRouteGate;
  /** The pin check per source chain; the real one unless a test says otherwise. */
  readonly routes?: Pick<RouteChecks, "open">;
  readonly poll?: { attempts: number; intervalMs: number };
}

/** A source account for reads and records only; nothing is ever signed with it. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export function composeArrivals(options: ArrivalsComposeOptions): ArrivalsPort {
  const { pool, client, sponsor } = options;
  const bindings = createAccountBindings({ pool, client, ...TESTNET_SMART_ACCOUNT });
  const ownAccount = async (userId: string) => {
    const found = await bindings.check(userId);
    return found?.status === "VERIFIED" ? found.address : null;
  };
  const executions = options.store ?? createExecutionStore(pool);
  const refuse = async (): Promise<never> => { throw new Refusal("SIGN_REFUSED", { field: "api" }); };
  const source = sponsor?.publicKey ?? NOBODY;
  const unsigned = createPipeline({ client, store: executions, envelopeSigner: { publicKey: source, signEnvelope: refuse } });
  const chain = createArrivalChainPort({
    client, pipeline: unsigned, source, maxFeeStroops: 0n, db: pool,
    // Any member's passkey account, for a business paid at a contract address. It must pass the same check as their own.
    async account(address) {
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM users WHERE smart_account = $1 AND network_id = $2", [address, client.network.networkId]);
      if (!rows[0] || (await ownAccount(rows[0].id)) !== address) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "CONTRACT" });
    },
  });
  let receivers: ArrivalReceiverDeployer | undefined;
  if (sponsor) {
    const { maxFeeStroops, ...quotas } = options.limits;
    const contracts = createContractDeployer({
      client, store: executions, signer: sponsor, allowedWasm: [ARRIVAL_RECEIVER.codeHash], maxFeeStroops, quotas, pool: "arrival-receiver",
      ...(options.poll ? { poll: options.poll } : {}),
    });
    receivers = {
      deployer: sponsor.publicKey,
      async deploy({ userId, salt, constructorArgs }) {
        const address = contracts.addressOf(salt);
        const failed = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')", [`contract:${address}:%`]);
        // A receiver belongs to no group.
        const made = await contracts.deploy({
          sessionId: userId, accountId: userId, groupId: null as unknown as string, wasmHash: ARRIVAL_RECEIVER.codeHash, salt, constructorArgs,
        }, failed.rows[0]!.n + 1);
        if (!made.exists) throw new Refusal("RECEIVER_NOT_READY", { field: "deploy" });
      },
    };
  }
  const routes = options.routes ?? createRouteChecks({ stellar: client });
  const store = createArrivalStore({
    pool, networkId: client.network.networkId, groupStatus: createGroupStatus({ pool, client }),
    ...(options.invoices ? { invoiceStatus: (arrival, now) => options.invoices!.status(arrival.claimRef!, now) } : {}),
  });
  // Receivers of group money are made like the receivers of a group's own deposits, and counted against the same ceilings.
  let intoGroup: ArrivalsPort["intoGroup"] | undefined;
  if (sponsor && options.groups) {
    const { maxFeeStroops, ...quotas } = options.limits;
    const receivers = createContractDeployer({
      client, store: executions, signer: sponsor, allowedWasm: [DEPOSIT_RECEIVER_CODE_HASH], maxFeeStroops, quotas, pool: "receiver",
      ...(options.poll ? { poll: options.poll } : {}),
    });
    const gate = options.gate ?? arrivalGate(undefined, client.network.passphrase);
    intoGroup = createGroupArrivals({
      pool, client, store, groups: options.groups, receivers, ownAccount,
      async routeOpen(domain) {
        gate.assert(domain, STELLAR.domain);
        if (!(await routes.open(domain))) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "pins" });
        if (!(await readWorkerPasses(pool)).otherChainPayments.running) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "worker" });
      },
    });
  }
  return createArrivalsPort({
    ...(intoGroup ? { intoGroup } : {}),
    pinned: (domain) => routes.open(domain),
    ...(options.gate ? { gate: options.gate } : {}),
    following: async () => (await readWorkerPasses(pool)).otherChainPayments.running,
    store, chain, passphrase: client.network.passphrase, ownAccount,
    ...(receivers ? { receivers } : {}),
    ...(options.invoices ? { invoices: options.invoices } : {}),
  });
}
