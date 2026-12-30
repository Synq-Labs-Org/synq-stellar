/**
 * The persistent entries that hold or release members' money, ranked so that whatever an exit needs comes first.
 *
 * Marks of used things (nonces, operation ids, deposit keys, spent intents, router receipts) are left out on
 * purpose. No exit reads them, a lapsed one is restored with its value before any call that names it
 * (contracts/tests/tests/archival_marks.rs), and keeping every one alive would cost rent that only ever grows.
 */
import { createHash } from "node:crypto";
import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import { codeTargets, instanceOf, readEntries, valueOf, type Observed, type ReadPort } from "./entries.ts";
import { addr, balance, bytes32, instance, persistent, u32, u64, variant, type Target } from "./keys.ts";
import { scanVault, type Hints, type Problem } from "./scan.ts";
import { DEFAULT_EURC_SAC } from "./upkeep-config.ts";

/** Needed by an exit, or holds a member's money. */
export const EXIT = 1;
/** Needed to change terms, approve or let the agent work. A lapse delays these, never an exit. */
export const MANAGE = 2;

export interface MoneyEntries {
  readonly latestLedger: number;
  readonly entries: readonly Observed[];
  readonly problems: readonly Problem[];
}

/** The variant name of a `#[contracttype]` enum storage key, or null for an instance or code entry. */
function keyName(o: Observed): string | null {
  if (o.key.type !== "contractData") return null;
  const k = o.key.contractData.key;
  if (k.type === "scvSymbol") return String(scValToNative(k));
  return k.type === "scvVec" && k.vec?.[0]?.type === "scvSymbol" ? String(scValToNative(k.vec[0])) : null;
}

const USDC_EXIT = new Set(["Idle", "TotalShares", "TotalLocked", "Earmarked", "NextRequest", "Pools", "List", "Shares",
  "Locked", "Request", "Active", "Position", "Positions", "ResList", "ResConfig", "ResData", "Balance", "Intent"]);
const USDC_MANAGE = new Set(["Period", "Root", "Lease", "Proposal", "ProposalSeq", "LastVersion", "HashSeq", "Approval"]);

/** One USDC group vault: what `scanVault` finds, without marks and without the leases of earlier epochs. */
export async function usdcVaultEntries(server: ReadPort, vault: string, hints: Hints): Promise<MoneyEntries> {
  const report = await scanVault(server, vault, hints);
  const roots = report.entries.filter((e) => keyName(e) === "Root" && e.data);
  const epochOf = (e: Observed): number => Number(scValToNative((e.key as xdr.LedgerKey & { contractData: { key: xdr.ScVal } }).contractData.key)[1]);
  const root = roots.sort((a, b) => epochOf(b) - epochOf(a))[0];
  const lease = root ? String(valueOf(root)) : null;
  const authorityId = root?.contract ?? null;
  const entries = report.entries.flatMap((e): Observed[] => {
    if (e.state === "absent") return [];
    const name = keyName(e);
    if (e.role === "instance" || e.role === "code") {
      return [{ ...e, priority: /(^authority)/.test(e.label) ? MANAGE : EXIT }];
    }
    if (name === null) return [];
    if (name === "Root") return e.id === root?.id ? [{ ...e, priority: MANAGE }] : [];
    if (name === "Lease") {
      const id = String((scValToNative((e.key as unknown as { contractData: { key: xdr.ScVal } }).contractData.key) as unknown[])[1]);
      return e.contract === authorityId && id === lease ? [{ ...e, priority: MANAGE }] : [];
    }
    if (USDC_EXIT.has(name)) return [{ ...e, priority: EXIT }];
    return USDC_MANAGE.has(name) ? [{ ...e, priority: MANAGE }] : [];
  });
  return { latestLedger: report.latestLedger, entries, problems: report.problems };
}

/** A request's id is the member's own operation id, which the chain cannot list. */
export interface AssetHints {
  readonly members?: readonly string[];
  readonly requests?: readonly { readonly member: string; readonly id: string }[];
  readonly intentIds?: readonly string[];
}

const USDC = 0;
const XLM = 1;

function reader(server: ReadPort) {
  const seen = new Map<string, Observed>();
  let latestLedger = 0;
  const read = async (targets: readonly Target[]): Promise<void> => {
    const fresh = targets.filter((t) => !seen.has(t.id));
    if (fresh.length === 0) return;
    const answer = await readEntries(server, fresh);
    latestLedger = Math.max(latestLedger, answer.latestLedger);
    for (const e of answer.entries) seen.set(e.id, e);
  };
  return { seen, read, at: (t: Target) => seen.get(t.id)!, latest: () => latestLedger };
}

/** Code entries of every instance read, then the verdict on what is missing or unreadable. */
async function finish(r: ReturnType<typeof reader>, problems: Problem[]): Promise<MoneyEntries> {
  await r.read(await codeTargets([...r.seen.values()].filter((e) => e.role === "instance"), r.read, (t) => r.seen.get(t.id),
    (e) => ({ required: true, priority: e.priority ?? EXIT })));
  const entries = [...r.seen.values()];
  for (const e of entries) {
    if (e.state === "absent" && e.required) problems.push({ code: "MISSING", detail: e.label });
    if (e.state === "unknown") problems.push({ code: "UNKNOWN_LIFETIME", detail: e.label });
  }
  return { latestLedger: r.latest(), entries: entries.filter((e) => e.state !== "absent"), problems };
}

/** One two-asset group vault (contracts/asset-vault, asset-mandate, asset-authority). */
export async function assetVaultEntries(server: ReadPort, vault: string, hints: AssetHints = {}): Promise<MoneyEntries> {
  const r = reader(server);
  const problems: Problem[] = [];
  const vaultInstance = instance(vault, "vault", { required: true, priority: EXIT });
  await r.read([vaultInstance]);
  const cfg = instanceOf(r.at(vaultInstance))?.storage.get("Config") as
    { mandate: string; authority: string; usdc: string; xlm: string } | undefined;
  if (!cfg) return { latestLedger: r.latest(), entries: [], problems: [{ code: "MISSING", detail: "vault instance and its wiring" }] };
  const { mandate, authority, usdc, xlm } = cfg;
  // A euro group's vault was built with EURC in the slot its wiring calls `usdc`.
  const coin = usdc === DEFAULT_EURC_SAC ? "EURC" : "USDC";
  const exit = { priority: EXIT };
  const manage = { priority: MANAGE };
  const held = (name: string) => persistent(vault, variant(name), `vault ${name}`, "accounting", exit);
  const terms = (name: string, o = manage) => persistent(mandate, variant(name), `mandate ${name}`, "record", o);
  const active = terms("Active", exit);
  const holders = held("Holders");
  const pools = held("Pools");
  await r.read([
    instance(mandate, "mandate", { required: true, ...exit }), instance(authority, "authority", { required: true, ...manage }),
    instance(usdc, coin, { required: true, shared: true, ...exit }), instance(xlm, "XLM", { required: true, shared: true, ...exit }),
    balance(usdc, vault, `vault ${coin} balance`, exit), balance(xlm, vault, "vault XLM balance", exit),
    held("Book"), pools, holders, held("Priced"),
    ...[USDC, XLM].map((a) => persistent(vault, variant("ExpenseWindow", u32(a)), `vault expense window ${a}`, "accounting", manage)),
    active, terms("Proposal"), terms("ProposalSeq"), terms("LastVersion"),
    ...[USDC, XLM].map((a) => persistent(authority, variant("Period", u32(a)), `authority period ${a}`, "guard", manage)),
  ]);

  const version = valueOf(r.at(active)) as
    { seq: number; active: { epoch: number; hash: Uint8Array; params: { members: string[] } } } | undefined;
  const members = [...new Set([...((valueOf(r.at(holders)) as string[] | undefined) ?? []),
    ...(version?.active.params.members ?? []), ...(hints.members ?? [])])];
  const poolList = (valueOf(r.at(pools)) as { pool: string; asset: number }[] | undefined) ?? [];
  const roots = version ? [USDC, XLM].map((a) =>
    persistent(authority, variant("Root", u32(version.active.epoch), u32(a)), `authority root ${a}`, "guard", manage)) : [];

  await r.read([
    ...members.flatMap((m) => [
      persistent(vault, variant("Shares", addr(m)), `shares of ${m}`, "accounting", exit),
      persistent(vault, variant("Locked", addr(m)), `locked shares of ${m}`, "accounting", exit),
      ...(version ? [persistent(mandate, variant("Approval", u32(version.seq), addr(m)), `approval of ${m}`, "record", manage)] : []),
      ...(m.startsWith("C") ? [instance(m, `member wallet ${m}`, { required: true, ...exit })] : []),
    ]),
    ...(hints.requests ?? []).map((q) =>
      persistent(vault, variant("Request", addr(q.member), bytes32(q.id)), `withdrawal request ${q.id.slice(0, 8)}`, "accounting", exit)),
    ...(hints.intentIds ?? []).flatMap((id) => ["Intent", "IntentMin"].map((name) =>
      persistent(vault, variant(name, bytes32(id)), `intent ${id.slice(0, 8)} ${name}`, "record", exit))),
    ...(version ? [persistent(mandate, variant("HashSeq", bytes32(Buffer.from(version.active.hash).toString("hex"))), "mandate hash index", "record", manage)] : []),
    ...roots,
    ...poolList.flatMap(({ pool, asset }) => {
      const token = asset === USDC ? usdc : xlm;
      return [
        instance(pool, `pool ${pool}`, { required: true, shared: true, ...exit }),
        persistent(pool, variant("Positions", addr(vault)), `vault positions in ${pool}`, "position", exit),
        persistent(pool, variant("ResList"), `reserve list of ${pool}`, "record", { shared: true, ...exit }),
        persistent(pool, variant("ResConfig", addr(token)), `reserve config of ${pool}`, "record", { shared: true, ...exit }),
        persistent(pool, variant("ResData", addr(token)), `reserve data of ${pool}`, "record", { shared: true, ...exit }),
      ];
    }),
  ]);
  await r.read(roots.flatMap((t) => {
    const id = valueOf(r.at(t)) as bigint | undefined;
    return id === undefined ? [] : [persistent(authority, variant("Lease", u64(id)), `root lease ${id}`, "guard", manage)];
  }));
  return finish(r, problems);
}

/** Rule ids are never reused; the pinned account code is refused above this by the identity checks too. */
const MAX_RULES = 150;

/** A passkey account: what its owner needs to sign, to remove a passkey, and the money it holds. */
export async function accountEntries(server: ReadPort, account: string, tokens: readonly string[]): Promise<MoneyEntries> {
  const r = reader(server);
  const problems: Problem[] = [];
  const exit = { priority: EXIT };
  const own = instance(account, `member account ${account}`, { required: true, ...exit });
  await r.read([own]);
  const storage = instanceOf(r.at(own))?.storage;
  if (!storage) return finish(r, problems);
  const next = Number(storage.get("NextId") ?? 0);
  if (next > MAX_RULES) problems.push({ code: "TRUNCATED", detail: `account ${account}: ${next} rule ids, ${MAX_RULES} read` });
  const entry = (name: string, key: xdr.ScVal, label: string) =>
    persistent(account, variant(name, key), `member account ${account} ${label}`, "record", exit);
  const rules = Array.from({ length: Math.min(next, MAX_RULES) }, (_, i) => entry("ContextRuleData", u32(i), `rule ${i}`));
  await r.read([...rules, ...tokens.map((t) => balance(t, account, `member account ${account} balance of ${t}`, exit))]);
  const ids = (pick: "signer_ids" | "policy_ids") => [...new Set(rules.flatMap((t) =>
    ((valueOf(r.at(t)) as Record<string, number[]> | undefined)?.[pick] ?? [])))];
  const signers = ids("signer_ids").map((id) => entry("SignerData", u32(id), `signer ${id}`));
  const policies = ids("policy_ids").map((id) => entry("PolicyData", u32(id), `policy ${id}`));
  await r.read([...signers, ...policies]);
  await r.read([
    ...signers.flatMap((t) => {
      const data = r.at(t).data;
      const signer = data?.type === "contractData" && data.contractData.val.type === "scvMap"
        ? data.contractData.val.map?.find((e) => String(scValToNative(e.key)) === "signer")?.val : undefined;
      return signer ? [entry("SignerLookup", bytes32(createHash("sha256").update(signer.toXdr()).digest("hex")), `signer lookup ${t.label.split(" ").at(-1)}`)] : [];
    }),
    ...policies.flatMap((t) => {
      const policy = (valueOf(r.at(t)) as { policy?: string } | undefined)?.policy;
      return policy ? [entry("PolicyLookup", addr(policy), `policy lookup ${policy}`)] : [];
    }),
  ]);
  return finish(r, problems);
}
