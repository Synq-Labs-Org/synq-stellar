/** Account creation is sponsored by @sync-stellar/sponsor. This only pins that sponsorship to the testnet smart account. */
import { createDeploymentSponsor, type DeploymentDeps, type DeploymentPolicy, type Quota } from "@sync-stellar/sponsor";
import { TESTNET_SMART_ACCOUNT } from "./config.ts";

export { contractIdFor } from "@sync-stellar/sponsor";

export interface DeployerDeps extends Omit<DeploymentDeps, "policy"> {
  readonly maxFeeStroops: bigint;
  readonly quotas: { readonly perSession: Quota; readonly perAccount: Quota; readonly global: Quota };
  readonly accountWasmHash?: string;
  readonly webauthnVerifier?: string;
}

export function createAccountDeployer({ maxFeeStroops, quotas, accountWasmHash, webauthnVerifier, ...deps }: DeployerDeps) {
  const policy: DeploymentPolicy = {
    accountWasmHash: accountWasmHash ?? TESTNET_SMART_ACCOUNT.accountWasmHash,
    webauthnVerifier: webauthnVerifier ?? TESTNET_SMART_ACCOUNT.webauthnVerifier,
    maxFeeStroops, ...quotas,
  };
  return createDeploymentSponsor({ ...deps, policy });
}

export type AccountDeployer = ReturnType<typeof createAccountDeployer>;
