/**
 * Difference view between two versions of the asset-mandate terms. Every differing field is listed. A change is
 * marked `widened` whenever the next version grants a power, a recipient, a target, a cap or a time that is at least
 * as broad as before, or whenever its effect cannot be proven to narrow (the conservative choice). Unknown or
 * binding differences (a different vault, token, network, group or schema) are never hidden.
 */
import { Refusal } from "@sync-stellar/domain";
import { decodeAssetParams, encodeAssetParams, type AssetMandateParams, type DecodedAssetParams } from "./asset-params.ts";

export type ChangePower = "widened" | "narrowed" | "changed" | "neutral";

export interface AssetTermChange {
  readonly path: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
  readonly power: ChangePower;
  readonly widened: boolean;
}

export interface AssetParamsDiff {
  readonly previousHash: string;
  readonly nextHash: string;
  readonly changed: boolean;
  readonly bindingChanged: boolean;
  readonly widened: boolean;
  readonly changes: readonly AssetTermChange[];
  readonly widenedChanges: readonly AssetTermChange[];
  /** Human-readable view; every change appears, widened ones first, never summarized away. */
  readonly text: string;
}

function asDecoded(input: AssetMandateParams | DecodedAssetParams): DecodedAssetParams {
  if (typeof input === "object" && input !== null && "params" in input && "xdrHex" in input && "hash" in input) {
    const decoded = input as DecodedAssetParams;
    const encoded = encodeAssetParams(decoded.params);
    if (encoded.xdrHex !== decoded.xdrHex || encoded.hash !== decoded.hash) {
      throw new Refusal("ASSET_PARAMS_NOT_CANONICAL", { reason: "decoded object does not match its bytes" });
    }
    return decoded;
  }
  return decodeAssetParams(encodeAssetParams(input as AssetMandateParams).xdrHex);
}

/**
 * "Never hides a widened power": every field is compared explicitly; any change we cannot prove narrowing is marked
 * widened. Adding a member, pool, payee, larger cap, longer time, higher exposure, looser liquidity/oracle/weight
 * bound, or a changed wasm hash/agent/binding is widened.
 */
export function diffAssetParams(
  previousInput: AssetMandateParams | DecodedAssetParams,
  nextInput: AssetMandateParams | DecodedAssetParams,
): AssetParamsDiff {
  const previous = asDecoded(previousInput);
  const next = asDecoded(nextInput);
  const a = previous.params;
  const b = next.params;
  const changes: AssetTermChange[] = [];
  let bindingChanged = false;

  const add = (path: string, label: string, before: unknown, after: unknown, power: ChangePower): void => {
    changes.push({
      path, label, before: String(before), after: String(after), power, widened: power === "widened",
    });
  };
  const higherWidens = (path: string, label: string, before: bigint | number, after: bigint | number): void => {
    if (before === after) return;
    add(path, label, before, after, after > before ? "widened" : "narrowed");
  };
  const lowerWidens = (path: string, label: string, before: bigint | number, after: bigint | number): void => {
    if (before === after) return;
    add(path, label, before, after, after < before ? "widened" : "narrowed");
  };
  const anyChangeWidens = (path: string, label: string, before: unknown, after: unknown): void => {
    if (before === after) return;
    add(path, label, before, after, "widened");
  };

  if (a.schema !== b.schema) {
    bindingChanged = true;
    add("schema", "Terms schema changed (not the same mandate format)", a.schema, b.schema, "widened");
  }
  if (a.version !== b.version) add("version", "Mandate version number", a.version, b.version, "neutral");
  for (const [key, label] of [
    ["groupId", "Group ID"], ["networkId", "Network ID"], ["vault", "Vault"], ["authority", "Authority"],
    ["usdc", "USDC token contract"], ["xlm", "XLM token contract"],
  ] as const) {
    if (a[key] !== b[key]) {
      bindingChanged = true;
      add(key, `${label} changed (a different binding, never a narrowing version)`, a[key], b[key], "widened");
    }
  }
  if (a.mode !== b.mode) {
    bindingChanged = true;
    add("mode", "Group mode changed (accepted assets and accounting base)", a.mode, b.mode, "widened");
  }
  if (a.agent !== b.agent) add("agent", "Agent address (new signer of agent actions)", a.agent, b.agent, "widened");
  higherWidens("agentExpiresAt", "Agent authority ends", a.agentExpiresAt, b.agentExpiresAt);
  higherWidens("approvalDeadline", "Approval deadline", a.approvalDeadline, b.approvalDeadline);
  higherWidens("expiresAt", "Mandate expiry", a.expiresAt, b.expiresAt);
  // A shorter period resets the spend cap more often; cannot be proven to narrow in every case.
  anyChangeWidens("periodSecs", "Spend/expense period length (changes how often caps reset)", a.periodSecs, b.periodSecs);
  anyChangeWidens("termsHash", "Off-chain terms reference hash", a.termsHash, b.termsHash);

  const oldMembers = new Set(a.members);
  const newMembers = new Set(b.members);
  for (const member of [...newMembers].filter((m) => !oldMembers.has(m)).sort()) {
    add(`members.added.${member}`, "Member added (gains approval, pause and revoke role; scope of consent changes)", "absent", "present", "widened");
  }
  for (const member of [...oldMembers].filter((m) => !newMembers.has(m)).sort()) {
    add(`members.removed.${member}`, "Member removed (no longer a voter; may be bound as a former holder)", "present", "absent", "widened");
  }

  for (const index of [0, 1] as const) {
    const at = `assets[${index}]`;
    const x = a.assets[index];
    const y = b.assets[index];
    higherWidens(`${at}.maxAction`, `Largest single action for asset ${index}`, x.maxAction, y.maxAction);
    higherWidens(`${at}.maxPeriodSpend`, `Spend limit per period for asset ${index}`, x.maxPeriodSpend, y.maxPeriodSpend);
    higherWidens(`${at}.agentBudget`, `Agent lifetime budget for asset ${index}`, x.agentBudget, y.agentBudget);
    lowerWidens(`${at}.minLiquidBps`, `Cash kept liquid for asset ${index}`, x.minLiquidBps, y.minLiquidBps);
    higherWidens(`${at}.expenseMaxOp`, `Expense limit per operation for asset ${index}`, x.expenseMaxOp, y.expenseMaxOp);
    higherWidens(`${at}.expenseMaxPeriod`, `Expense limit per period for asset ${index}`, x.expenseMaxPeriod, y.expenseMaxPeriod);
  }

  const poolKey = (p: { pool: string; asset: number }): string => `${p.pool}/${p.asset}`;
  const oldPools = new Map(a.pools.map((p) => [poolKey(p), p]));
  const newPools = new Map(b.pools.map((p) => [poolKey(p), p]));
  for (const [key, pool] of newPools) {
    const before = oldPools.get(key);
    const path = `pools.${key}`;
    if (!before) {
      add(path, `Allowed pool/asset target added (${pool.pool}, asset ${pool.asset})`, "absent", "present", "widened");
      continue;
    }
    if (before.wasmHash !== pool.wasmHash) {
      add(`${path}.wasmHash`, `Pinned code hash for (${pool.pool}, asset ${pool.asset})`, before.wasmHash, pool.wasmHash, "widened");
    }
    higherWidens(`${path}.maxExposureBps`, `Maximum exposure for (${pool.pool}, asset ${pool.asset})`,
      before.maxExposureBps, pool.maxExposureBps);
  }
  for (const [key, pool] of oldPools) {
    if (!newPools.has(key)) {
      add(`pools.${key}`, `Allowed pool/asset target removed (${pool.pool}, asset ${pool.asset})`, "present", "absent", "narrowed");
    }
  }

  if (a.expensePayee.length === 0 && b.expensePayee.length === 1) {
    add("expensePayee.added", "Expense ability granted to a fixed payee", "none", b.expensePayee[0], "widened");
  } else if (a.expensePayee.length === 1 && b.expensePayee.length === 0) {
    add("expensePayee.removed", "Expense payee removed (no expense action)", a.expensePayee[0], "none", "narrowed");
  } else if (a.expensePayee.length === 1 && b.expensePayee.length === 1 && a.expensePayee[0] !== b.expensePayee[0]) {
    add("expensePayee", "Expense payee changed (new recipient of group expenses)", a.expensePayee[0], b.expensePayee[0], "widened");
  }

  if (a.price.length === 0 && b.price.length === 1) {
    add("price.added", "Price terms added (a price may be read for priced one-asset deposits)", "none", "present", "widened");
  } else if (a.price.length === 1 && b.price.length === 0) {
    add("price.removed", "Price terms removed", "present", "none", "narrowed");
  } else if (a.price.length === 1 && b.price.length === 1) {
    const x = a.price[0]!;
    const y = b.price[0]!;
    if (x.pricedDeposit !== y.pricedDeposit) {
      add("price.pricedDeposit", "Priced one-asset deposit switch", x.pricedDeposit, y.pricedDeposit, y.pricedDeposit ? "widened" : "narrowed");
    }
    higherWidens("price.reflectorMaxAge", "Reflector maximum price age", x.reflectorMaxAge, y.reflectorMaxAge);
    higherWidens("price.xlmMaxAge", "Chainlink XLM maximum price age", x.xlmMaxAge, y.xlmMaxAge);
    higherWidens("price.usdcMaxAge", "Chainlink USDC maximum price age", x.usdcMaxAge, y.usdcMaxAge);
    higherWidens("price.maxDivergenceBps", "Maximum disagreement between price sources", x.maxDivergenceBps, y.maxDivergenceBps);
    lowerWidens("price.haircutBps", "Haircut around the price band", x.haircutBps, y.haircutBps);
    lowerWidens("price.minRate", "Lowest accepted XLM price", x.minRate, y.minRate);
    higherWidens("price.maxRate", "Highest accepted XLM price", x.maxRate, y.maxRate);
    for (const cap of ["op", "member", "period"] as const) {
      higherWidens(`price.${cap}.bps`, `Price cap share (${cap})`, x[cap].bps, y[cap].bps);
      higherWidens(`price.${cap}.amount`, `Price cap amount (${cap})`, x[cap].amount, y[cap].amount);
    }
    higherWidens("price.lifeBps", "Price cap over the vault's whole life", x.lifeBps, y.lifeBps);
    lowerWidens("price.xlmMinBps", "Lowest XLM share allowed after a priced deposit", x.xlmMinBps, y.xlmMinBps);
    higherWidens("price.xlmMaxBps", "Highest XLM share allowed after a priced deposit", x.xlmMaxBps, y.xlmMaxBps);
  }

  const widenedChanges = changes.filter((change) => change.widened);
  const ordered = [...widenedChanges, ...changes.filter((change) => !change.widened)];
  const lines = ordered.map((change) => {
    const tag = change.power === "widened" ? "[WIDENED POWER]" : change.power === "narrowed" ? "[narrowed]" : change.power === "neutral" ? "[neutral]" : "[changed]";
    return `${tag} ${change.path}: ${change.before} -> ${change.after} — ${change.label}`;
  });
  const header = `Changes: ${changes.length}; widened power: ${widenedChanges.length > 0 ? "YES" : "no"}${bindingChanged ? "; binding changed (not comparable as a narrowing version)" : ""}`;
  return {
    previousHash: previous.hash, nextHash: next.hash, changed: changes.length > 0, bindingChanged,
    widened: widenedChanges.length > 0, changes, widenedChanges, text: [header, ...lines].join("\n"),
  };
}

export function describeAssetDiff(diff: AssetParamsDiff): string {
  return diff.text;
}
