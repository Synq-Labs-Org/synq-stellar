/** Wires the departure routes. The server's setting DEPARTURE_ROUTES names the chains money may leave to. */
import { createPipeline, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { createDepartureFollower } from "@sync-stellar/funding";
import { createAccountBindings, TESTNET_SMART_ACCOUNT, type Approvals, type SponsorFactory } from "@sync-stellar/identity";
import { createExecutionStore, type Pool } from "@sync-stellar/ledger";
import { createIrisClient, createMintReader, createRouteChecks, departureGate } from "@sync-stellar/plugin-cctp";
import type { DeparturesPort } from "./port.ts";
import { createDeparturesPort } from "./service.ts";

/** A source account for records only; nothing is ever signed with it. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export function composeDepartures(options: {
  pool: Pool; client: ChainClient; opened: string | undefined;
  signing?: { approvals: Approvals; sponsorFor: SponsorFactory; origin: string };
}): DeparturesPort {
  const { pool, client } = options;
  const gate = departureGate(options.opened, client.network.passphrase, TESTNET_PASSPHRASE);
  const refuse = async (): Promise<never> => { throw new Refusal("SIGN_REFUSED", { field: "api" }); };
  const unsigned = createPipeline({ client, store: createExecutionStore(pool), envelopeSigner: { publicKey: NOBODY, signEnvelope: refuse } });
  const follower = createDepartureFollower({
    pool, client, reconcile: (id) => unsigned.reconcileById(id), attestations: createIrisClient(), mints: createMintReader(),
  });
  const bindings = createAccountBindings({ pool, client, ...TESTNET_SMART_ACCOUNT });
  const routes = createRouteChecks({ stellar: client });
  return createDeparturesPort({
    pool, client, follower, gate, pinned: (domain) => routes.open(domain),
    async ownAccount(userId) {
      const found = await bindings.check(userId);
      return found?.status === "VERIFIED" ? found.address : null;
    },
    ...(options.signing ? { signing: options.signing } : {}),
  });
}
