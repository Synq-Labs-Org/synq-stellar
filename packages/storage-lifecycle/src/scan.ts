import { instanceOf, readEntries, valueOf, type Observed, type ReadPort } from "./entries.ts";
import { addr, balance, bytes32, code, instance, persistent, sym, u32, u64, variant, type Target } from "./keys.ts";

/**
 * What the chain cannot list. RPC has no key enumeration, so these come from our own records and events.
 * Member shares and locks are cross-checked against the vault's totals; nonces and keys cannot be.
 */
export interface Hints {
  /** Everyone who was ever a member, including removed ones who may still hold shares. */
  readonly members?: readonly string[];
  readonly nonces?: readonly { readonly agent: string; readonly nonce: string }[];
  readonly depositKeys?: readonly { readonly member: string; readonly key: string }[];
  readonly intentIds?: readonly string[];
  readonly receivers?: readonly string[];
}

export interface Problem {
  readonly code: "MISSING" | "UNKNOWN_LIFETIME" | "UNACCOUNTED" | "SHORT_BALANCE" | "TRUNCATED";
  readonly detail: string;
}

export interface Report {
  readonly vault: string;
  readonly latestLedger: number;
  readonly entries: readonly Observed[];
  /** Any problem means the view of member funds is incomplete or inconsistent. */
  readonly problems: readonly Problem[];
}

/** Upper bound on ids enumerated from a counter. */
const MAX_IDS = 5_000n;

export async function scanVault(server: ReadPort, vault: string, hints: Hints = {}): Promise<Report> {
  const seen = new Map<string, Observed>();
  const problems: Problem[] = [];
  let latestLedger = 0;

  const read = async (targets: readonly Target[]): Promise<(t: Target) => Observed> => {
    const fresh = targets.filter((t) => !seen.has(t.id));
    if (fresh.length > 0) {
      const answer = await readEntries(server, fresh);
      latestLedger = Math.max(latestLedger, answer.latestLedger);
      for (const e of answer.entries) seen.set(e.id, e);
    }
    return (t) => seen.get(t.id)!;
  };

  const ids = (next: unknown, what: string): bigint[] => {
    if (next === undefined) return [];
    const end = BigInt(next as bigint);
    // Past the bound the newest are read: an old request or lease is long past its deadline.
    let first = 1n;
    if (end > MAX_IDS + 1n) {
      problems.push({ code: "TRUNCATED", detail: `${what}: only the newest ${MAX_IDS} of ${end - 1n} read` });
      first = end - MAX_IDS;
    }
    return Array.from({ length: Number(end - first) }, (_, i) => first + BigInt(i));
  };

  const vaultInstance = instance(vault, "vault", { required: true });
  let at = await read([vaultInstance]);
  const vaultInfo = instanceOf(at(vaultInstance));
  const cfg = vaultInfo?.storage.get("Config") as { mandate: string; authority: string; asset: string } | undefined;
  // A wrong address or a reset network: nothing else can be derived, and nothing may be assumed empty.
  if (!cfg) return { vault, latestLedger, entries: [...seen.values()], problems: [{ code: "MISSING", detail: "vault instance and its wiring" }] };

  const { mandate, authority, asset } = cfg;
  const mandateInstance = instance(mandate, "mandate", { required: true });
  const authorityInstance = instance(authority, "authority", { required: true });
  const assetInstance = instance(asset, "asset", { shared: true, required: true });
  const m = (name: string, role: "accounting" | "record" = "record") => persistent(mandate, variant(name), `mandate ${name}`, role);
  const v = (name: string) => persistent(vault, variant(name), `vault ${name}`, "accounting");
  const active = m("Active", "accounting");
  const proposal = m("Proposal");
  const proposalSeq = m("ProposalSeq");
  const counters = [v("Idle"), v("TotalShares"), v("TotalLocked"), v("Earmarked"), v("NextRequest"), v("Pools")];
  const venueList = persistent(vault, variant("List"), "vault venue list", "accounting");
  const period = persistent(authority, variant("Period"), "authority Period", "accounting");
  const vaultCash = balance(asset, vault, "vault base balance", { required: false });
  at = await read([mandateInstance, authorityInstance, assetInstance, active, proposal, m("LastVersion"), proposalSeq,
    ...counters, venueList, period, vaultCash]);

  const [idle, totalShares, totalLocked, earmarked, nextRequest, pools] = counters.map((t) => valueOf(at(t))) as
    [bigint?, bigint?, bigint?, bigint?, bigint?, string[]?];
  const venues = (valueOf(at(venueList)) as string[] | undefined) ?? [];
  const activeValue = valueOf(at(active)) as ActiveValue | undefined;
  const proposalValue = valueOf(at(proposal)) as { hash: Uint8Array; params: ActiveValue["params"] } | undefined;
  const founders = (instanceOf(at(mandateInstance))?.storage.get("Config") as { founders?: string[] } | undefined)?.founders ?? [];
  const members = [...new Set([...founders, ...(activeValue?.params.members ?? []), ...(proposalValue?.params.members ?? []), ...(hints.members ?? [])])];

  const perMember = members.map((a) => ({
    shares: persistent(vault, variant("Shares", addr(a)), `shares of ${a}`, "accounting"),
    locked: persistent(vault, variant("Locked", addr(a)), `locked shares of ${a}`, "accounting"),
  }));
  const requests = ids(nextRequest, "redemption requests").map((id) => persistent(vault, variant("Request", u64(id)), `redemption request ${id}`, "accounting"));

  const leases = ids(instanceOf(at(authorityInstance))?.storage.get("NextId"), "leases");
  const leaseTargets = leases.flatMap((id) => [
    persistent(authority, variant("Lease", u64(id)), `lease ${id}`, "guard"),
    persistent(authority, variant("Closed", u64(id)), `lease ${id} settled flag`, "guard"),
    persistent(authority, variant("OpenChildren", u64(id)), `lease ${id} child count`, "record"),
  ]);
  const roots = Array.from({ length: Math.min(activeValue?.epoch ?? 0, Number(MAX_IDS)) }, (_, i) =>
    persistent(authority, variant("Root", u32(i + 1)), `root lease of epoch ${i + 1}`, "guard"));

  const seq = valueOf(at(proposalSeq)) as number | undefined;
  const approvals = seq === undefined ? [] : members.map((a) => persistent(mandate, variant("Approval", u32(seq), addr(a)), `approval ${seq} of ${a}`, "record"));
  const hashes = [activeValue, proposalValue].flatMap((x) => x?.hash
    ? [persistent(mandate, variant("HashSeq", bytes32(Buffer.from(x.hash).toString("hex"))), "proposal hash index", "record")] : []);

  const guards = [
    ...(hints.nonces ?? []).map((n) => persistent(authority, variant("Nonce", addr(n.agent), bytes32(n.nonce)), `used nonce ${n.nonce.slice(0, 8)}`, "guard")),
    ...(hints.depositKeys ?? []).map((k) => persistent(vault, variant("UsedDeposit", addr(k.member), bytes32(k.key)), `used deposit key ${k.key.slice(0, 8)}`, "guard")),
  ];
  const intents = (hints.intentIds ?? []).map((id) => ({
    intent: persistent(vault, variant("Intent", bytes32(id)), `intent ${id.slice(0, 8)}`, "record"),
    used: persistent(vault, variant("IntentUsed", bytes32(id)), `intent ${id.slice(0, 8)} used`, "guard"),
  }));

  const poolIds = [...new Set([...(pools ?? []), ...(activeValue?.params.pools.map((p) => p.pool) ?? [])])]
    .filter((p) => !venues.includes(p));
  const poolTargets = poolIds.flatMap((pool) => [
    instance(pool, `pool ${pool}`, { shared: true, required: true }),
    persistent(pool, variant("Positions", addr(vault)), `vault positions in ${pool}`, "position"),
    persistent(pool, sym("ResList"), `reserve list of ${pool}`, "record", { shared: true }),
    persistent(pool, variant("ResConfig", addr(asset)), `reserve config of ${pool}`, "record", { shared: true }),
    persistent(pool, variant("ResData", addr(asset)), `reserve data of ${pool}`, "record", { shared: true }),
  ]);
  const venueInstances = venues.map((venue) => instance(venue, `venue ${venue}`, { required: true }));
  const venuePositions = venues.map((venue) => persistent(vault, variant("Position", addr(venue)), `venue position ${venue}`, "position", { required: true }));
  const debtAsset = activeValue?.params.debt?.asset;
  const debtTargets = debtAsset && debtAsset !== asset
    ? [instance(debtAsset, "debt asset", { shared: true, required: true }), balance(debtAsset, vault, "vault debt asset balance")] : [];

  at = await read([...perMember.flatMap((x) => [x.shares, x.locked]), ...requests, ...leaseTargets, ...roots, ...approvals, ...hashes,
    ...guards, ...intents.flatMap((x) => [x.intent, x.used]), ...poolTargets, ...venueInstances, ...venuePositions, ...debtTargets]);

  const receipts = venuePositions.flatMap((t) => {
    const p = valueOf(at(t)) as { receipt: string } | undefined;
    return p ? [instance(p.receipt, "venue receipt token", { shared: true, required: true }), balance(p.receipt, vault, `vault receipt balance ${p.receipt}`)] : [];
  });
  const receivers = [...new Set([...(hints.receivers ?? []), ...intents.flatMap((x) => {
    const i = valueOf(at(x.intent)) as { receiver: string } | undefined;
    return i?.receiver.startsWith("C") ? [i.receiver] : [];
  })])];
  const receiverInstances = receivers.map((r) => instance(r, `receiver ${r}`, { required: true }));
  const receiverTargets = receivers.flatMap((r) => [
    persistent(r, variant("Finalized"), `receiver ${r} finalized flag`, "guard"),
    balance(asset, r, `receiver ${r} balance`),
  ]);
  // Passkey members are contracts: without their instance and code they cannot sign an exit.
  const wallets = members.filter((a) => a.startsWith("C")).map((a) => instance(a, `member wallet ${a}`, { required: true }));
  at = await read([...receipts, ...receiverInstances, ...receiverTargets, ...wallets]);

  // Every contract found above runs code that has its own lifetime.
  const codes = [...seen.values()].flatMap((e) => {
    const info = e.role === "instance" ? instanceOf(e) : null;
    return info?.wasmHash ? [code(info.wasmHash, e.label.replace(/ instance$/, ""), { shared: e.shared, required: true })] : [];
  });
  await read(codes);

  for (const e of seen.values()) {
    if (e.state === "absent" && e.required) problems.push({ code: "MISSING", detail: e.label });
    if (e.state === "unknown") problems.push({ code: "UNKNOWN_LIFETIME", detail: e.label });
  }

  const sum = (targets: readonly Target[], pick: (x: unknown) => bigint) =>
    targets.reduce((total, t) => { const x = valueOf(at(t)); return x === undefined ? total : total + pick(x); }, 0n);
  const same = (what: string, parts: bigint, total: bigint | undefined) => {
    if (parts !== (total ?? 0n)) problems.push({ code: "UNACCOUNTED", detail: `${what}: entries sum to ${parts}, vault total is ${total ?? "absent"}` });
  };
  const whole = (x: unknown) => x as bigint;
  same("shares", sum(perMember.map((x) => x.shares), whole), totalShares);
  same("locked shares", sum(perMember.map((x) => x.locked), whole), totalLocked);
  same("locked shares in requests", sum(requests, (x) => (x as { shares: bigint }).shares), totalLocked);
  same("earmarked cash", sum(requests, (x) => (x as { earmarked: bigint }).earmarked), earmarked);
  const cash = (valueOf(at(vaultCash)) as { amount: bigint } | undefined)?.amount ?? 0n;
  // Only meaningful for a contract holder of a Stellar Asset Contract, whose balance is this entry.
  if (instanceOf(at(assetInstance))?.wasmHash === null && cash < (idle ?? 0n)) {
    problems.push({ code: "SHORT_BALANCE", detail: `tracked cash ${idle} exceeds the token balance ${cash}` });
  }

  return { vault, latestLedger, entries: [...seen.values()], problems };
}

interface ActiveValue {
  readonly hash: Uint8Array;
  readonly epoch: number;
  readonly params: {
    readonly members: string[];
    readonly pools: { readonly pool: string }[];
    readonly debt?: { readonly asset: string } | null;
  };
}
