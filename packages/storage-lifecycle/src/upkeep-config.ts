/** Operator settings for the scheduled storage upkeep job. Off and dry-run by default; testnet only. */
import { StrKey } from "@stellar/stellar-sdk";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";

export interface ContractRef {
  readonly name: string;
  readonly address: string;
  readonly priority: number;
}

export interface CodeRef {
  readonly label: string;
  readonly wasmHash: string;
  readonly priority: number;
}

export interface UpkeepConfig {
  readonly enabled: boolean;
  readonly send: boolean;
  readonly networkPassphrase: string;
  readonly rpcUrl: string;
  readonly source: string;
  readonly forbiddenSources: readonly string[];
  readonly contracts: readonly ContractRef[];
  readonly extraContracts: readonly ContractRef[];
  readonly sharedCode: readonly CodeRef[];
  readonly extendBelowDays: number;
  readonly extendToDays: number;
  readonly dailyCeilingStroops: bigint;
  readonly monthlyCeilingStroops: bigint;
  readonly minReserveStroops: bigint;
  readonly minIntervalHours: number;
  readonly retryMinutes: number;
  readonly lockSeconds: number;
  readonly maxGroups: number;
  readonly maxReceivers: number;
  readonly maxAccounts: number;
  readonly maxTransactionsPerRun: number;
  readonly includeGroups: boolean;
  readonly includeReceivers: boolean;
  readonly includeAccounts: boolean;
  readonly confirmAttempts: number;
  readonly nativeSac: string;
  /** The USDC contract whose balance a member's account holds. */
  readonly usdcSac: string;
  /** The EURC contract: a euro group's members hold their balance here. */
  readonly eurcSac: string;
  /** Also keep alive the persistent entries that hold or release money, not only instances and code. */
  readonly includeMoney: boolean;
  /** More coin group vaults, besides those in the database. */
  readonly assetVaults: readonly string[];
}

/** Current testnet pins. Operator settings can replace or extend them; an address is never taken from user input. */
export const DEFAULT_TESTNET_CONTRACTS: readonly ContractRef[] = [
  { name: "router", address: "CDVUC5SFCTQHSW5JDP5UN654254X4PRBALKXG67NPQ77TZ44LU6RRE6G", priority: 3 },
  { name: "factory", address: "CAE7XZX4IBNVPJMWSL3HTUCN6HS4HF72CUQX6PMOTVIAFWUAZYD7VLYE", priority: 3 },
  { name: "asset swap", address: "CDHBFDHLJOSQ74ZWM6FM7UVNJG3RTIL44WZVGZOLB54FOQYQW37AXF2E", priority: 3 },
  { name: "passkey verifier", address: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F", priority: 1 },
];

export const DEFAULT_TESTNET_SHARED_CODE: readonly CodeRef[] = [
  { label: "group vault code", wasmHash: "2a61566d83b45f449fa01ac349ae0fd9bbf2d4fa12819423be9d9dc5de23484d", priority: 1 },
  { label: "group mandate code", wasmHash: "fedb4b1e9c741d5fc2e4bd22f44a98f21e63cb057e4b068e64c4fa26b6bfb537", priority: 1 },
  { label: "group authority code", wasmHash: "1598aa8a59657d47ff31c56c3bff93b7013a3691a60a3070db07c33f28833245", priority: 2 },
  // Groups that hold USDC, XLM or both. Every new one is created from these three.
  { label: "coin group vault code", wasmHash: "b3f966bf73fb386a7dc6656497fc8efc0b8ecaf3698851155451cf7e82d39366", priority: 1 },
  { label: "coin group mandate code", wasmHash: "903dfc8c51d7e03bed603211ae5f9d257603ba2b9830a66a0f2473e758ff2260", priority: 1 },
  { label: "coin group authority code", wasmHash: "0919ad7a8311d6f936fcc24caf932a215a89b67cc00298aedb21d220b1281c8b", priority: 2 },
  { label: "deposit receiver code", wasmHash: "babfcdd4ff21b052bb7502c3538b6b69ba92881c46cb83560b299cd8212f04bf", priority: 2 },
  // Every receiver of a transfer from another chain runs this one. Its constructor extends it when under 30 days, at the
  // cost of whoever creates that receiver, and the server stops quoting then.
  { label: "arrival receiver code", wasmHash: "09d0fb43f8586f69ad43379b8063cfd1d1ac0ca97e5bd2ae70fdb470f553c30f", priority: 2 },
  { label: "passkey account code", wasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1", priority: 1 },
];

export const DEFAULT_XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const DEFAULT_USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

export const DEFAULT_EURC_SAC = "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ";

/** One XLM is 10,000,000 stroops. */
export const XLM = 10_000_000n;

export const DEFAULT_UPKEEP_CONFIG: UpkeepConfig = {
  enabled: false,
  send: false,
  networkPassphrase: TESTNET_PASSPHRASE,
  rpcUrl: "https://soroban-testnet.stellar.org",
  source: "",
  forbiddenSources: ["GBIDZI2RCWWGADVOGPXOYDX4ADDX7EHGMTJZWGB5225APBSDG6SU2OTH"],
  contracts: DEFAULT_TESTNET_CONTRACTS,
  extraContracts: [],
  sharedCode: DEFAULT_TESTNET_SHARED_CODE,
  // A member's sponsored call starts paying its own rent below 30 days. Extend well above that.
  extendBelowDays: 45,
  extendToDays: 120,
  dailyCeilingStroops: 100n * XLM,
  monthlyCeilingStroops: 500n * XLM,
  minReserveStroops: 2n * XLM,
  minIntervalHours: 24,
  retryMinutes: 30,
  lockSeconds: 300,
  maxGroups: 5_000,
  maxReceivers: 1_000,
  maxAccounts: 5_000,
  maxTransactionsPerRun: 20,
  includeGroups: true,
  includeReceivers: true,
  includeAccounts: true,
  confirmAttempts: 10,
  nativeSac: DEFAULT_XLM_SAC,
  usdcSac: DEFAULT_USDC_SAC,
  eurcSac: DEFAULT_EURC_SAC,
  includeMoney: true,
  assetVaults: [],
};

const bool = (text: string) => text === "true" || text === "1" || text === "yes";
const whole = (text: string, what: string, min = 0): number => {
  if (!/^[0-9]{1,9}$/.test(text) || Number(text) < min) throw new Refusal("ENV_INVALID", { invalid: what });
  return Number(text);
};
const atoms = (text: string, what: string): bigint => {
  if (!/^[0-9]{1,24}$/.test(text)) throw new Refusal("ENV_INVALID", { invalid: what });
  return BigInt(text);
};
const contract = (text: string, what: string): string => {
  if (!StrKey.isValidContract(text)) throw new Refusal("ENV_INVALID", { invalid: what });
  return text;
};
const hash = (text: string, what: string): string => {
  if (!/^[0-9a-f]{64}$/.test(text)) throw new Refusal("ENV_INVALID", { invalid: what });
  return text;
};
const account = (text: string, what: string): string => {
  if (!StrKey.isValidEd25519PublicKey(text)) throw new Refusal("ENV_INVALID", { invalid: what });
  return text;
};

function list(text: string | undefined, what: string): string[] {
  if (!text) return [];
  // A forbidden payer is normally an account (the sponsor, the relayer); a contract is accepted too.
  return text.split(",").map((s) => s.trim()).filter(Boolean)
    .map((s) => (StrKey.isValidContract(s) ? s : account(s, what)));
}

function contractList(text: string | undefined, what: string): ContractRef[] {
  if (!text) return [];
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { throw new Refusal("ENV_INVALID", { invalid: what }); }
    if (!Array.isArray(parsed)) throw new Refusal("ENV_INVALID", { invalid: what });
    return parsed.map((item) => {
      const o = item as { name?: unknown; address?: unknown; priority?: unknown };
      if (typeof o.name !== "string" || o.name.length === 0 || o.name.length > 80 || typeof o.address !== "string") {
        throw new Refusal("ENV_INVALID", { invalid: what });
      }
      const priority = typeof o.priority === "number" && Number.isInteger(o.priority) && o.priority >= 0 ? o.priority : 4;
      return { name: o.name, address: contract(o.address, what), priority };
    });
  }
  return trimmed.split(",").map((s) => s.trim()).filter(Boolean).map((part) => {
    const at = part.indexOf("=");
    if (at <= 0 || at === part.length - 1) throw new Refusal("ENV_INVALID", { invalid: what });
    const name = part.slice(0, at).trim();
    if (name.length > 80) throw new Refusal("ENV_INVALID", { invalid: what });
    return { name, address: contract(part.slice(at + 1).trim(), what), priority: 4 };
  });
}

function codeList(text: string | undefined, what: string): CodeRef[] {
  if (!text) return [];
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { throw new Refusal("ENV_INVALID", { invalid: what }); }
    if (!Array.isArray(parsed)) throw new Refusal("ENV_INVALID", { invalid: what });
    return parsed.map((item) => {
      const o = item as { label?: unknown; wasmHash?: unknown; priority?: unknown };
      if (typeof o.label !== "string" || o.label.length === 0 || o.label.length > 80 || typeof o.wasmHash !== "string") {
        throw new Refusal("ENV_INVALID", { invalid: what });
      }
      const priority = typeof o.priority === "number" && Number.isInteger(o.priority) && o.priority >= 0 ? o.priority : 2;
      return { label: o.label, wasmHash: hash(o.wasmHash, what), priority };
    });
  }
  return trimmed.split(",").map((s) => s.trim()).filter(Boolean).map((part) => {
    const at = part.indexOf("=");
    if (at <= 0 || at === part.length - 1) throw new Refusal("ENV_INVALID", { invalid: what });
    const label = part.slice(0, at).trim();
    if (label.length > 80) throw new Refusal("ENV_INVALID", { invalid: what });
    return { label, wasmHash: hash(part.slice(at + 1).trim(), what), priority: 2 };
  });
}

export function configFromEnv(env: Readonly<Record<string, string | undefined>>): UpkeepConfig {
  const rpcUrl = env.STORAGE_UPKEEP_RPC_URL ?? env.STELLAR_RPC_URL ?? DEFAULT_UPKEEP_CONFIG.rpcUrl;
  const contracts = env.STORAGE_UPKEEP_CONTRACTS ? contractList(env.STORAGE_UPKEEP_CONTRACTS, "STORAGE_UPKEEP_CONTRACTS") : DEFAULT_TESTNET_CONTRACTS;
  const extraContracts = contractList(env.STORAGE_UPKEEP_EXTRA_CONTRACTS, "STORAGE_UPKEEP_EXTRA_CONTRACTS");
  const sharedCode = env.STORAGE_UPKEEP_SHARED_CODE ? codeList(env.STORAGE_UPKEEP_SHARED_CODE, "STORAGE_UPKEEP_SHARED_CODE") : DEFAULT_TESTNET_SHARED_CODE;
  const forbidden = [
    ...list(env.STORAGE_UPKEEP_FORBIDDEN, "STORAGE_UPKEEP_FORBIDDEN"),
    ...list(env.SPONSOR_PUBLIC_KEY, "SPONSOR_PUBLIC_KEY"),
    ...list(env.SPONSOR_ADDRESS, "SPONSOR_ADDRESS"),
    ...list(env.RELAYER_PUBLIC_KEY, "RELAYER_PUBLIC_KEY"),
  ];
  return {
    ...DEFAULT_UPKEEP_CONFIG,
    enabled: env.STORAGE_UPKEEP_ENABLED ? bool(env.STORAGE_UPKEEP_ENABLED) : false,
    send: env.STORAGE_UPKEEP_SEND ? bool(env.STORAGE_UPKEEP_SEND) : false,
    rpcUrl,
    source: env.STORAGE_UPKEEP_SOURCE ? account(env.STORAGE_UPKEEP_SOURCE, "STORAGE_UPKEEP_SOURCE") : "",
    forbiddenSources: [...new Set([...DEFAULT_UPKEEP_CONFIG.forbiddenSources, ...forbidden])],
    contracts,
    extraContracts,
    sharedCode,
    assetVaults: (env.STORAGE_UPKEEP_ASSET_VAULTS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
      .map((s) => contract(s, "STORAGE_UPKEEP_ASSET_VAULTS")),
    ...(env.STORAGE_UPKEEP_INCLUDE_MONEY ? { includeMoney: bool(env.STORAGE_UPKEEP_INCLUDE_MONEY) } : {}),
    ...(env.STORAGE_UPKEEP_EXTEND_BELOW_DAYS ? { extendBelowDays: whole(env.STORAGE_UPKEEP_EXTEND_BELOW_DAYS, "STORAGE_UPKEEP_EXTEND_BELOW_DAYS") } : {}),
    ...(env.STORAGE_UPKEEP_EXTEND_TO_DAYS ? { extendToDays: whole(env.STORAGE_UPKEEP_EXTEND_TO_DAYS, "STORAGE_UPKEEP_EXTEND_TO_DAYS") } : {}),
    ...(env.STORAGE_UPKEEP_DAILY_STROOPS ? { dailyCeilingStroops: atoms(env.STORAGE_UPKEEP_DAILY_STROOPS, "STORAGE_UPKEEP_DAILY_STROOPS") } : {}),
    ...(env.STORAGE_UPKEEP_MONTHLY_STROOPS ? { monthlyCeilingStroops: atoms(env.STORAGE_UPKEEP_MONTHLY_STROOPS, "STORAGE_UPKEEP_MONTHLY_STROOPS") } : {}),
    ...(env.STORAGE_UPKEEP_MIN_RESERVE_STROOPS ? { minReserveStroops: atoms(env.STORAGE_UPKEEP_MIN_RESERVE_STROOPS, "STORAGE_UPKEEP_MIN_RESERVE_STROOPS") } : {}),
    ...(env.STORAGE_UPKEEP_INTERVAL_HOURS ? { minIntervalHours: whole(env.STORAGE_UPKEEP_INTERVAL_HOURS, "STORAGE_UPKEEP_INTERVAL_HOURS", 1) } : {}),
    ...(env.STORAGE_UPKEEP_RETRY_MINUTES ? { retryMinutes: whole(env.STORAGE_UPKEEP_RETRY_MINUTES, "STORAGE_UPKEEP_RETRY_MINUTES", 1) } : {}),
    ...(env.STORAGE_UPKEEP_LOCK_SECONDS ? { lockSeconds: whole(env.STORAGE_UPKEEP_LOCK_SECONDS, "STORAGE_UPKEEP_LOCK_SECONDS", 30) } : {}),
    ...(env.STORAGE_UPKEEP_MAX_GROUPS ? { maxGroups: whole(env.STORAGE_UPKEEP_MAX_GROUPS, "STORAGE_UPKEEP_MAX_GROUPS", 1) } : {}),
    ...(env.STORAGE_UPKEEP_MAX_RECEIVERS ? { maxReceivers: whole(env.STORAGE_UPKEEP_MAX_RECEIVERS, "STORAGE_UPKEEP_MAX_RECEIVERS", 1) } : {}),
    ...(env.STORAGE_UPKEEP_MAX_ACCOUNTS ? { maxAccounts: whole(env.STORAGE_UPKEEP_MAX_ACCOUNTS, "STORAGE_UPKEEP_MAX_ACCOUNTS", 1) } : {}),
    ...(env.STORAGE_UPKEEP_MAX_TRANSACTIONS ? { maxTransactionsPerRun: whole(env.STORAGE_UPKEEP_MAX_TRANSACTIONS, "STORAGE_UPKEEP_MAX_TRANSACTIONS", 1) } : {}),
    ...(env.STORAGE_UPKEEP_INCLUDE_GROUPS ? { includeGroups: bool(env.STORAGE_UPKEEP_INCLUDE_GROUPS) } : {}),
    ...(env.STORAGE_UPKEEP_INCLUDE_RECEIVERS ? { includeReceivers: bool(env.STORAGE_UPKEEP_INCLUDE_RECEIVERS) } : {}),
    ...(env.STORAGE_UPKEEP_INCLUDE_ACCOUNTS ? { includeAccounts: bool(env.STORAGE_UPKEEP_INCLUDE_ACCOUNTS) } : {}),
    ...(env.STORAGE_UPKEEP_CONFIRM_ATTEMPTS ? { confirmAttempts: whole(env.STORAGE_UPKEEP_CONFIRM_ATTEMPTS, "STORAGE_UPKEEP_CONFIRM_ATTEMPTS", 1) } : {}),
  };
}

/** Pure validation; returns a refusal code rather than throwing for operator mistakes. */
export function validateConfig(config: UpkeepConfig): string | null {
  if (config.networkPassphrase !== TESTNET_PASSPHRASE) return "NETWORK_MISMATCH";
  if (!StrKey.isValidEd25519PublicKey(config.source)) return "CONFIG_INVALID";
  if (config.forbiddenSources.includes(config.source)) return "FORBIDDEN_SOURCE";
  if (!(config.extendBelowDays > 30 && config.extendToDays > config.extendBelowDays)) return "CONFIG_INVALID";
  if (config.dailyCeilingStroops <= 0n || config.monthlyCeilingStroops <= 0n) return "CONFIG_INVALID";
  if (config.monthlyCeilingStroops < config.dailyCeilingStroops) return "CONFIG_INVALID";
  if (config.minReserveStroops < 0n) return "CONFIG_INVALID";
  if (config.minIntervalHours < 1 || config.retryMinutes < 1 || config.lockSeconds < 30) return "CONFIG_INVALID";
  if (config.maxGroups < 1 || config.maxReceivers < 1 || config.maxAccounts < 1 || config.maxTransactionsPerRun < 1) return "CONFIG_INVALID";
  if (!StrKey.isValidContract(config.nativeSac)) return "CONFIG_INVALID";
  for (const c of [...config.contracts, ...config.extraContracts]) {
    if (!StrKey.isValidContract(c.address)) return "CONFIG_INVALID";
  }
  for (const c of config.sharedCode) if (!/^[0-9a-f]{64}$/.test(c.wasmHash)) return "CONFIG_INVALID";
  if (config.contracts.length + config.extraContracts.length === 0 && config.sharedCode.length === 0) return "CONFIG_INVALID";
  return null;
}
