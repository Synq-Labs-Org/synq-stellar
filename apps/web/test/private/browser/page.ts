/** Loads the private wallet as the built app would and makes two real proofs. Results are left on `window`. */
import "../../../src/lib/csp-setup.ts";
import { buildPayIn, buildPayment, ownReceivingKey } from "@sync-stellar/private-wallet/spend";
import { newRecoveryCode, WalletSecrets } from "@sync-stellar/private-wallet/secrets";
import { emptyState } from "@sync-stellar/private-wallet/state";
import { sync } from "@sync-stellar/private-wallet/sync";
import { browserClient } from "../../../src/lib/private/browser.ts";
import { pinnedFile } from "../../../src/lib/private/engine-load.ts";
import { startEngine } from "../../../src/lib/private/engine.ts";
import { ARTIFACTS, ARTIFACTS_PATH } from "../../../src/lib/private/pins.ts";
import { indexedStore } from "../../../src/lib/private/store.ts";
import { openVault } from "../../../src/lib/private/vault.ts";
import { forgetPrivateOnSignOut } from "../../../src/lib/private/forget.ts";

const violations: string[] = [];
addEventListener("securitypolicyviolation", (e) => violations.push(`${e.effectiveDirective} ${e.blockedURI}`));

async function run() {
  const passphrase = "Test SDF Network ; September 2015";
  const pool = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const code = newRecoveryCode();
  const scope = { userId: "made-up", network: passphrase, pool };
  await openVault(indexedStore(), scope).saveCode(code);
  const kept = await openVault(indexedStore(), scope).code() === code;
  await forgetPrivateOnSignOut();
  const gone = await openVault(indexedStore(), scope).code() === null;

  let progress = 0;
  const prover = startEngine((part) => { if (part !== null) progress++; });
  const verifyingKey = await pinnedFile(ARTIFACTS_PATH, ARTIFACTS.verifyingKey);
  const wallet = { prover, secrets: WalletSecrets.fromCode(code), target: { passphrase, pool, verifyingKey } };
  let started = performance.now();
  const payIn = await buildPayIn(wallet, { asset: 1, amount: 100_000_000n });
  const loadMs = performance.now() - started;
  const local = {
    head: async () => ({ count: 1, root: await prover.root([payIn.leaf]), time: 0 }), isSpent: async () => false,
    notes: async () => [{ position: 0, leaf: payIn.leaf, sealed: payIn.sealed }],
  };
  const state = await sync(emptyState(passphrase, pool), { ...wallet, ledger: local, source: local });
  const to = await ownReceivingKey(wallet);
  const pay = async () => {
    started = performance.now();
    await buildPayment(wallet, state, { to, asset: 1, amount: 10_000_000n, inputs: state.notes, deadline: 600 });
    return Math.round(performance.now() - started);
  };
  const firstProofMs = await pay();
  const secondProofMs = await pay();
  // The whole wallet, chain reading included: with no server behind it, the feature is absent.
  const client = browserClient("made-up");
  await client.init();
  return { kept, gone, progress: progress > 0, loadMs: Math.round(loadMs), firstProofMs, secondProofMs, client: client.snapshot().status };
}

(window as unknown as { result: Promise<unknown> }).result = run().then((r) => ({ ...r, violations }), (e: unknown) => ({ failed: String(e), violations }));
