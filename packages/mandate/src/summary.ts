import { formatAtoms, USDC_STELLAR_DECIMALS } from "@sync-stellar/domain";
import { encodeParams, type MandateParams } from "./params.ts";

const percent = (bps: number): string => `${formatAtoms(BigInt(bps), 2)}%`;
const amount = (atoms: bigint): string => `${formatAtoms(atoms, USDC_STELLAR_DECIMALS)} (${atoms} atoms at ${USDC_STELLAR_DECIMALS} decimals)`;
function time(seconds: bigint): string {
  const date = new Date(Number(seconds) * 1000);
  return Number.isNaN(date.getTime()) ? `Unix time ${seconds}` : `${date.toISOString()} (Unix ${seconds})`;
}

/** What a member reads before approving. Built only from the params, so it cannot disagree with what is signed. */
export function approvalSummary(params: MandateParams): string {
  const lines = [
    `Mandate version ${params.version}`,
    `Mandate hash: ${encodeParams(params).hash}`,
    `Network ID: ${params.networkId}`,
    `Group ID: ${params.groupId}`,
    `Vault: ${params.vault}`,
    `Authority contract: ${params.authority}`,
    `Vault asset: ${params.asset}`,
    `Members (${params.members.length}), each must approve:`,
    ...params.members.map((m) => `  - ${m}`),
    "Any other member who still holds vault shares must approve too.",
    params.pools.length === 0 ? "Allowed pools: none" : `Allowed pools (${params.pools.length}):`,
    ...params.pools.map((p) => `  - ${p.pool} (code ${p.wasmHash}), at most ${percent(p.maxExposureBps)} of the vault`),
    params.debt === null
      ? "Borrowing: not permitted"
      : `Borrowing: permitted, asset ${params.debt.asset}, debt at most ${amount(params.debt.maxDebt)}, health at least ${percent(params.debt.minHealthBps)}`,
    `Kept liquid: at least ${percent(params.minLiquidBps)}`,
    `Largest single action: ${amount(params.maxAction)}`,
    `Spend limit: ${amount(params.maxPeriodSpend)} per ${params.periodSecs} seconds`,
    `Agent budget: ${amount(params.agentBudget)}`,
    `Agent: ${params.agent}, authority ends ${time(params.agentExpiresAt)}`,
    `Oracle prices: at most ${params.oracleMaxAge} seconds old, at most ${percent(params.oracleMaxDevBps)} deviation`,
    `Approve before: ${time(params.approvalDeadline)}`,
    `Mandate ends: ${time(params.expiresAt)}`,
    `Off-chain terms hash (objective, horizon, exit rules, source messages): ${params.termsHash}`,
  ];
  return lines.join("\n");
}
