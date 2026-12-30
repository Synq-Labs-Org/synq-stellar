/**
 * Checks a prepared operation for the older group vault before it can be signed. The signed authorization entry bytes
 * are decoded here and compared against an allow-list rebuilt from what is on screen (contract, function, every
 * argument, exact nested calls, no deeper nesting). Actions that put money in or grant authority also verify the
 * group's contract code hashes and mutual wiring directly from the node, plus the pinned agent key; exits and stops
 * stay purely local and never depend on the node or the agent pin.
 */
import { addressListXdr, mandateParamsXdr, receiptsXdr, vaultIntentXdr, type DepositIntent, type Invocation, type Mandate, type PreparedOperation } from "@sync-stellar/schemas";
import { api } from "./api.ts";
import { rememberedGroupContracts, rememberGroupContracts, type KnownContracts } from "./asset-groups-known.ts";
import { contractFacts, NoAnswer } from "./chain-read.ts";
import { TESTNET_NETWORK_ID, TESTNET_PASSPHRASE } from "./network.ts";
import { agentPublicKey, GROUP_WASM_PINS, NO_AGENT_PIN_MESSAGE, TOKENS } from "./pins.ts";
import { authDigest, decodeEntry, reader, toBase64Url, type Call, type Entry, type Value } from "./signing.ts";

export type Expected =
  | { kind: "MANDATE_APPROVAL" | "MANDATE_PROPOSE"; groupId: string; mandate: Mandate; contracts?: KnownContracts; member?: string }
  | { kind: "DEPOSIT" | "REGISTER_INTENT"; groupId: string; intent: DepositIntent; contracts?: KnownContracts; member?: string; agent?: string }
  | { kind: "CANCEL_INTENT"; groupId: string; intent: DepositIntent; contracts?: KnownContracts; member?: string }
  | { kind: "REPAY"; groupId: string; pool: string; amountAtoms: string; fromWallet: boolean; contracts?: KnownContracts; member?: string }
  | { kind: "PAUSE" | "AGENT_REVOKE"; groupId: string; contracts?: KnownContracts; member?: string }
  | { kind: "REDEEM_REQUEST"; groupId: string; shares: string; minOutAtoms: string; deadlineSeconds?: number; contracts?: KnownContracts; member?: string }
  | { kind: "REDEEM_CANCEL"; groupId: string; requestId: string; contracts?: KnownContracts; member?: string }
  /** `from`: the lending pool or venue shown. `sale`: it sells a token the group holds. */
  | { kind: "REDEEM_UNWIND"; groupId: string; requestId: string; from?: string | null; sale?: boolean; contracts?: KnownContracts; member?: string }
  | {
    kind: "REDEEM_IN_KIND"; groupId: string; vault: string; member: string; shares: string; minBaseAtoms: string;
    receipts: readonly { receipt: string; minAtoms: string; symbol: string; decimals: number }[];
    forfeit: readonly { receipt: string; symbol: string; decimals: number; amountAtoms: string | null }[];
    contracts?: KnownContracts;
  };

const MAX_REDEEM_SECS = 30 * 86_400;
const CONTRACT = /^C[A-Z2-7]{55}$/;
const HEX32 = /^[0-9a-f]{64}$/;
const POSITIVE = /^[1-9][0-9]*$/;
const NON_NEGATIVE = /^(0|[1-9][0-9]*)$/;
const isContract = (v: string | undefined | null): v is string => typeof v === "string" && CONTRACT.test(v);

/** Only operations that put money in or grant authority ask the node; exits and stops never do. */
export const needsNodeCheck = (kind: Expected["kind"]): boolean =>
  kind === "DEPOSIT" || kind === "REGISTER_INTENT" || kind === "MANDATE_APPROVAL" || kind === "MANDATE_PROPOSE";

export class ApprovalRefused extends Error {
  readonly problems: string[];
  readonly retryable: boolean;
  constructor(problems: string[], retryable = false) {
    super(`APPROVAL_REFUSED: ${problems.join(" ")}`);
    this.problems = problems;
    this.retryable = retryable;
  }
}

export function deadlineOf(operation: PreparedOperation, expected: Expected): number {
  const own = Date.parse(operation.expiresAt);
  if (expected.kind === "MANDATE_APPROVAL" || expected.kind === "MANDATE_PROPOSE") return Math.min(own, Number(expected.mandate.params.approvalDeadline) * 1000);
  return expected.kind === "DEPOSIT" || expected.kind === "REGISTER_INTENT" ? Math.min(own, Date.parse(expected.intent.expiresAt)) : own;
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const written = (v: Value): string => (v.t === "vec" ? `[${v.v.map(written).join(", ")}]` : v.t === "map" ? "map" : v.t === "void" ? "none" : v.v);
const addressVal = (v: string): Value => ({ t: "address", v });
const bytesVal = (v: string): Value => ({ t: "bytes", v });
const i128Val = (v: string): Value => ({ t: "i128", v });
const u64Val = (v: string): Value => ({ t: "u64", v });
const boolVal = (v: boolean): Value => ({ t: "bool", v: String(v) });

function decodeScVal(base64: string): Value {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const xdr = reader(bytes);
  const value = xdr.any();
  if (!xdr.done()) throw new Error("trailing bytes");
  return value;
}

/** `NavQuote` is the only argument whose value comes from the chain read; every field and type is checked strictly. */
function isValidQuote(value: Value): boolean {
  if (value.t !== "map" || value.v.length !== 3) return false;
  const [[k0, v0], [k1, v1], [k2, v2]] = value.v as [[Value, Value], [Value, Value], [Value, Value]];
  if (k0.t !== "symbol" || k0.v !== "ledger" || v0.t !== "u32" || !POSITIVE.test(v0.v)) return false;
  if (k1.t !== "symbol" || k1.v !== "liabilities" || v1.t !== "i128" || !NON_NEGATIVE.test(v1.v)) return false;
  return k2.t === "symbol" && k2.v === "total_shares" && v2.t === "i128" && NON_NEGATIVE.test(v2.v);
}

type ArgRule = { label: string; value: Value } | { label: string; check: (v: Value) => boolean; problem: string };
interface WantCall {
  role: "vault" | "mandate";
  contract: string | null;
  fn: string;
  args: ArgRule[];
  sub: Call[];
}

function unixSeconds(iso: string): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms % 1000 !== 0) return null;
  return String(ms / 1000);
}

function transferSub(from: string, to: string, amount: string): Call {
  return { contract: TOKENS.USDC, fn: "transfer", args: [addressVal(from), addressVal(to), i128Val(amount)], sub: [] };
}

/** Compares the server's readable `invocation` against the decoded signed call so the two can never disagree. */
function shownMatchesRoot(shown: Invocation, root: Call): boolean {
  const nodeMatches = (node: Omit<Invocation, "subInvocations">, call: Call): boolean => {
    if (node.contract !== call.contract || node.function !== call.fn || node.args.length !== call.args.length) return false;
    return node.args.every((arg, i) => {
      const signed = call.args[i]!;
      if (arg.type === "scval") {
        try { return sameValue(decodeScVal(arg.value), signed); } catch { return false; }
      }
      const wantType = arg.type === "bytes32" ? "bytes" : arg.type;
      return signed.t === wantType && signed.v === arg.value;
    });
  };
  if (!nodeMatches(shown, root) || shown.subInvocations.length !== root.sub.length) return false;
  return shown.subInvocations.every((sub, i) => root.sub[i]!.sub.length === 0 && nodeMatches(sub, root.sub[i]!));
}

function agentProblems(agent: string | null | undefined): string[] {
  const pinned = agentPublicKey();
  if (!pinned) return [NO_AGENT_PIN_MESSAGE];
  return agent === pinned ? [] : ["The rules name another agent than this app trusts."];
}

function buildWant(expected: Expected, entry: Entry, known: KnownContracts | null, now: number): { want: WantCall | null; problems: string[] } {
  const found: string[] = [];
  const member = entry.address;
  const vault = known?.vault ?? null;
  const mandateContract = known?.mandate ?? null;
  const arg = (label: string, value: Value): ArgRule => ({ label, value });

  switch (expected.kind) {
    case "MANDATE_APPROVAL": {
      const { mandate } = expected;
      if (!mandateContract) found.push("This group's contracts are not known.");
      if (!HEX32.test(mandate.id)) found.push("The mandate hash cannot be read.");
      if (mandate.params.networkId !== TESTNET_NETWORK_ID) found.push("The mandate names another network.");
      if (mandate.params.asset !== TOKENS.USDC) found.push("The mandate names another asset than USDC.");
      if (known && (mandate.params.vault !== known.vault || mandate.params.authority !== known.authority)) {
        found.push("The mandate names different group contracts.");
      }
      found.push(...agentProblems(mandate.params.agent));
      return {
        want: { role: "mandate", contract: mandateContract, fn: "approve", args: [arg("member", addressVal(member)), arg("hash", bytesVal(mandate.id))], sub: [] },
        problems: found,
      };
    }
    case "MANDATE_PROPOSE": {
      const { mandate } = expected;
      if (!mandateContract) found.push("This group's contracts are not known.");
      if (mandate.params.networkId !== TESTNET_NETWORK_ID) found.push("The mandate names another network.");
      if (mandate.params.asset !== TOKENS.USDC) found.push("The mandate names another asset than USDC.");
      if (known && (mandate.params.vault !== known.vault || mandate.params.authority !== known.authority)) {
        found.push("The mandate names different group contracts.");
      }
      found.push(...agentProblems(mandate.params.agent));
      let paramsVal: Value;
      try { paramsVal = decodeScVal(mandateParamsXdr(mandate.params)); } catch {
        return { want: null, problems: [...found, "The terms being proposed cannot be read."] };
      }
      return {
        want: { role: "mandate", contract: mandateContract, fn: "propose", args: [arg("proposer", addressVal(member)), arg("params", paramsVal)], sub: [] },
        problems: found,
      };
    }
    case "DEPOSIT": {
      const i = expected.intent;
      if (i.route !== "NATIVE") found.push("Only a direct deposit can be signed this way.");
      if (!vault) found.push("This group's vault contract is not known.");
      else if (i.receiver !== vault) found.push("The deposit receiver is not this group's vault.");
      if (i.member !== member) found.push("The deposit is for another account than yours.");
      if (!POSITIVE.test(i.expectedAtoms) || !POSITIVE.test(i.minSharesAtoms)) found.push("The deposit amount or minimum shares is invalid.");
      if (!HEX32.test(i.intentId) || !HEX32.test(i.mandateHash)) found.push("The deposit reference cannot be read.");
      const deadline = unixSeconds(i.expiresAt);
      if (!deadline) found.push("The deposit deadline cannot be read.");
      if (expected.agent !== undefined) found.push(...agentProblems(expected.agent));
      const target = vault ?? i.receiver;
      return {
        want: {
          role: "vault", contract: vault, fn: "deposit",
          args: [
            arg("member", addressVal(i.member)),
            arg("amount", i128Val(i.expectedAtoms)),
            arg("min_shares", i128Val(i.minSharesAtoms)),
            arg("key", bytesVal(i.intentId)),
            arg("mandate_hash", bytesVal(i.mandateHash)),
            arg("deadline", u64Val(deadline ?? "")),
            { label: "quote", check: isValidQuote, problem: "The deposit quote cannot be read." },
          ],
          sub: [transferSub(i.member, target, i.expectedAtoms)],
        },
        problems: found,
      };
    }
    case "REGISTER_INTENT": {
      const i = expected.intent;
      if (i.route === "NATIVE") found.push("A direct deposit does not register an intent.");
      if (!vault) found.push("This group's vault contract is not known.");
      else if (i.receiver === vault) found.push("The deposit receiver cannot be the vault itself.");
      if (i.member !== member) found.push("The deposit is for another account than yours.");
      if (!POSITIVE.test(i.expectedAtoms) || !POSITIVE.test(i.minSharesAtoms)) found.push("The deposit amount or minimum shares is invalid.");
      if (!HEX32.test(i.intentId) || !HEX32.test(i.mandateHash)) found.push("The deposit reference cannot be read.");
      const deadline = unixSeconds(i.expiresAt);
      if (!deadline) return { want: null, problems: [...found, "The deposit deadline cannot be read."] };
      if (expected.agent !== undefined) found.push(...agentProblems(expected.agent));
      let intentVal: Value;
      try {
        intentVal = decodeScVal(vaultIntentXdr({
          id: i.intentId, member: i.member, receiver: i.receiver, maxAmount: i.expectedAtoms, minShares: i.minSharesAtoms,
          mandateHash: i.mandateHash, expiresAt: deadline,
        }));
      } catch {
        return { want: null, problems: [...found, "The deposit being registered cannot be read."] };
      }
      return {
        want: { role: "vault", contract: vault, fn: "register_intent", args: [arg("intent", intentVal)], sub: [] },
        problems: found,
      };
    }
    case "CANCEL_INTENT": {
      const i = expected.intent;
      if (i.member !== member) found.push("The deposit is for another account than yours.");
      if (!HEX32.test(i.intentId)) found.push("The deposit reference cannot be read.");
      return {
        want: { role: "vault", contract: vault, fn: "cancel_intent", args: [arg("member", addressVal(i.member)), arg("id", bytesVal(i.intentId))], sub: [] },
        problems: found,
      };
    }
    case "REPAY": {
      if (!isContract(expected.pool)) found.push("The pool address cannot be read.");
      if (!POSITIVE.test(expected.amountAtoms)) found.push("The repayment amount is invalid.");
      const target = vault ?? entry.root.contract;
      return {
        want: {
          role: "vault", contract: vault, fn: "repay_debt",
          args: [
            arg("member", addressVal(member)),
            arg("pool", addressVal(expected.pool)),
            arg("asset", addressVal(TOKENS.USDC)),
            arg("amount", i128Val(expected.amountAtoms)),
            arg("from_wallet", boolVal(expected.fromWallet)),
          ],
          sub: expected.fromWallet ? [transferSub(member, target, expected.amountAtoms)] : [],
        },
        problems: found,
      };
    }
    case "PAUSE":
      return { want: { role: "mandate", contract: mandateContract, fn: "pause", args: [arg("member", addressVal(member))], sub: [] }, problems: found };
    case "AGENT_REVOKE":
      return { want: { role: "mandate", contract: mandateContract, fn: "revoke_agent", args: [arg("member", addressVal(member))], sub: [] }, problems: found };
    case "REDEEM_REQUEST": {
      if (!POSITIVE.test(expected.shares) || !NON_NEGATIVE.test(expected.minOutAtoms)) found.push("The withdrawal amounts are invalid.");
      const secondsNow = Math.floor(now / 1000);
      return {
        want: {
          role: "vault", contract: vault, fn: "request_redeem",
          args: [
            arg("member", addressVal(member)),
            arg("shares", i128Val(expected.shares)),
            arg("min_out", i128Val(expected.minOutAtoms)),
            {
              label: "deadline",
              check: (v) => {
                if (v.t !== "u64" || !POSITIVE.test(v.v)) return false;
                const d = Number(v.v);
                if (!Number.isSafeInteger(d) || d <= secondsNow || d - secondsNow > MAX_REDEEM_SECS) return false;
                return expected.deadlineSeconds === undefined || Math.abs(d - secondsNow - expected.deadlineSeconds) <= 900;
              },
              problem: "The withdrawal deadline differs from what you chose.",
            },
          ],
          sub: [],
        },
        problems: found,
      };
    }
    case "REDEEM_CANCEL":
      if (!POSITIVE.test(expected.requestId)) found.push("The withdrawal reference cannot be read.");
      return {
        want: { role: "vault", contract: vault, fn: "cancel_redeem", args: [arg("member", addressVal(member)), arg("id", u64Val(expected.requestId))], sub: [] },
        problems: found,
      };
    case "REDEEM_UNWIND":
      if (!POSITIVE.test(expected.requestId)) found.push("The withdrawal reference cannot be read.");
      if (!isContract(expected.from)) found.push("The lending pool or venue shown is missing.");
      return {
        want: {
          role: "vault", contract: vault, fn: "unwind_for_exit",
          args: [arg("member", addressVal(member)), arg("id", u64Val(expected.requestId)), arg("pool", addressVal(expected.from ?? ""))],
          sub: [],
        },
        problems: found,
      };
    case "REDEEM_IN_KIND": {
      const target = vault ?? expected.vault;
      if (vault && expected.vault !== vault) found.push("The vault differs from the one you used before for this group.");
      if (expected.member !== member) found.push("The exit is for another account than yours.");
      if (!POSITIVE.test(expected.shares) || !NON_NEGATIVE.test(expected.minBaseAtoms)) found.push("The exit amounts are invalid.");
      let receiptsVal: Value, forfeitVal: Value;
      try {
        receiptsVal = decodeScVal(receiptsXdr(expected.receipts));
        forfeitVal = decodeScVal(addressListXdr(expected.forfeit.map((f) => f.receipt)));
      } catch {
        return { want: null, problems: [...found, "This is not the exit in kind you were shown."] };
      }
      return {
        want: {
          role: "vault", contract: target, fn: "redeem_in_kind",
          args: [
            arg("member", addressVal(expected.member)),
            arg("shares", i128Val(expected.shares)),
            arg("min_base", i128Val(expected.minBaseAtoms)),
            arg("receipts", receiptsVal),
            arg("forfeit", forfeitVal),
          ],
          sub: [],
        },
        problems: found,
      };
    }
    default:
      return { want: null, problems: ["This kind of operation is not allowed."] };
  }
}

export function problems(operation: PreparedOperation, expected: Expected, now: number): string[] {
  const found: string[] = [];
  if (operation.kind !== expected.kind) found.push("The server prepared a different kind of operation.");
  if (operation.groupId !== expected.groupId) found.push("The operation belongs to another group.");
  if (operation.networkId !== TESTNET_NETWORK_ID) found.push("The operation is not for Stellar testnet.");
  if (!(deadlineOf(operation, expected) > now)) found.push("This request has expired.");
  if (expected.kind === "MANDATE_APPROVAL" || expected.kind === "MANDATE_PROPOSE") {
    if (!operation.summary.includes(expected.mandate.id)) found.push("The server summary does not name this mandate.");
  }

  const { authorization, rpId, allowCredentials } = operation;
  if (!authorization || !rpId || !allowCredentials?.length) {
    found.push("The server sent nothing to verify what would be signed.");
    return found;
  }
  if (authorization.networkPassphrase !== TESTNET_PASSPHRASE) found.push("The operation is not for Stellar testnet.");

  let entry: Entry;
  try {
    entry = decodeEntry(authorization.unsignedEntry);
  } catch {
    found.push("What the server sent cannot be read, so nothing is signed.");
    return found;
  }
  if (authorization.contextRuleIds.length !== entry.contexts || authorization.contextRuleIds.some((id) => !Number.isInteger(id) || id < 0)) {
    found.push("The passkey rules differ from the calls.");
  }
  if (expected.member !== undefined && entry.address !== expected.member) {
    found.push("The approval is for another account than yours.");
  }
  if (!shownMatchesRoot(operation.invocation, entry.root)) {
    found.push("What is shown does not match the bytes that would be signed.");
  }

  const known = expected.contracts ?? rememberedGroupContracts(expected.groupId);
  const built = buildWant(expected, entry, known, now);
  found.push(...built.problems);
  const want = built.want;
  if (!want) return [...new Set(found)];

  if (want.contract !== null) {
    if (entry.root.contract !== want.contract) found.push("The contract called is not this group's.");
  } else if (!isContract(entry.root.contract)) {
    found.push("The contract called is not valid.");
  }
  if (entry.root.fn !== want.fn) found.push(`The contract function is not "${want.fn}".`);
  if (entry.root.args.length !== want.args.length) {
    found.push("The number of values to be signed differs.");
  } else {
    want.args.forEach((rule, i) => {
      const actual = entry.root.args[i]!;
      if ("value" in rule) {
        if (!sameValue(actual, rule.value)) found.push(`The ${rule.label} differs from what is shown.`);
      } else if (!rule.check(actual)) {
        found.push(rule.problem);
      }
    });
  }
  if (entry.root.sub.length !== want.sub.length || want.sub.some((sub, i) => !sameValue(entry.root.sub[i], sub))) {
    found.push(want.sub.length
      ? "The transfer being authorised is not exactly this operation."
      : "It would also make another contract call, which this action does not.");
  }
  return [...new Set(found)];
}

/** Reads the older group's three contracts directly from the node and requires the reviewed hashes and mutual links. */
export async function verifyLegacyContractsOnChain(contracts: KnownContracts): Promise<void> {
  const { vault, mandate, authority } = contracts;
  if (!isContract(vault) || !isContract(mandate) || !isContract(authority) || new Set([vault, mandate, authority]).size !== 3) {
    throw new ApprovalRefused(["This group's contracts are not all valid."]);
  }
  let facts: Awaited<ReturnType<typeof contractFacts>>;
  try {
    facts = await contractFacts([vault, mandate, authority]);
  } catch (error) {
    if (error instanceof NoAnswer) throw new ApprovalRefused([error.message], true);
    throw new ApprovalRefused([new NoAnswer().message], true);
  }
  const v = facts.get(vault)!;
  const m = facts.get(mandate)!;
  const a = facts.get(authority)!;
  if (v.code !== GROUP_WASM_PINS.vault || m.code !== GROUP_WASM_PINS.mandate || a.code !== GROUP_WASM_PINS.authority) {
    throw new ApprovalRefused(["This group's contracts are not the reviewed ones this app knows."]);
  }
  const wired = v.links.get("mandate") === mandate && v.links.get("authority") === authority && v.links.get("asset") === TOKENS.USDC
    && m.links.get("vault") === vault && m.links.get("authority") === authority && m.links.get("asset") === TOKENS.USDC
    && a.links.get("Mandate") === mandate && a.links.get("Vault") === vault;
  if (!wired) throw new ApprovalRefused(["This group's contracts do not name each other as expected."]);
}

export interface CheckedApproval {
  digest: Uint8Array<ArrayBuffer>;
  rpId: string;
  credentialId?: string;
  expected: Expected;
  entry: Entry;
  exact: [string, string][];
}

function exactFacts(entry: Entry): [string, string][] {
  const call = entry.root;
  return [
    ["Your account", entry.address],
    ["Contract", call.contract],
    ["Function", call.fn],
    ...call.args.map((a, i): [string, string] => [`Argument ${i + 1}`, written(a)]),
    ...call.sub.map((s): [string, string] => ["Also authorised", `${s.fn} on ${s.contract} (${s.args.map(written).join(", ")})`]),
    ["Usable until ledger", String(entry.expiryLedger)],
  ];
}

/**
 * Full check before signing: resolves contracts and agent for entry/authority actions only, checks the decoded bytes
 * against the rebuilt allow-list, computes the passkey challenge locally, and checks the node for entry/authority actions.
 */
export async function checkApprovalOperation(
  operation: PreparedOperation,
  expected: Expected,
  now = Date.now(),
  host = globalThis.location?.hostname,
): Promise<CheckedApproval> {
  let contracts = expected.contracts;
  let agent = "agent" in expected ? expected.agent : undefined;

  if (needsNodeCheck(expected.kind)) {
    if (!contracts) {
      let deployment;
      try {
        deployment = await api("groupDeployment", { params: { id: expected.groupId } });
      } catch {
        throw new ApprovalRefused(["This group's contracts could not be read right now. Try again in a moment."], true);
      }
      if (deployment.status !== "READY" || !deployment.vault || !deployment.mandate || !deployment.authority) {
        throw new ApprovalRefused(["This group's contracts are not ready yet."]);
      }
      contracts = { vault: deployment.vault, mandate: deployment.mandate, authority: deployment.authority };
    }
    if (expected.kind === "DEPOSIT" || expected.kind === "REGISTER_INTENT") {
      if (!agentPublicKey()) throw new ApprovalRefused([NO_AGENT_PIN_MESSAGE]);
      if (agent === undefined) {
        let listed;
        try {
          listed = await api("listMandates", { params: { id: expected.groupId } });
        } catch {
          throw new ApprovalRefused(["The group's rules could not be read right now. Try again in a moment."], true);
        }
        const match = listed.mandates.find((m) => m.id === expected.intent.mandateHash);
        if (!match) throw new ApprovalRefused(["The rules for this deposit could not be checked."]);
        agent = match.params.agent;
      }
    }
  }

  const resolved: Expected = contracts
    ? (expected.kind === "DEPOSIT" || expected.kind === "REGISTER_INTENT"
      ? { ...expected, contracts, ...(agent !== undefined ? { agent } : {}) }
      : { ...expected, contracts })
    : expected;

  const found = problems(operation, resolved, now);
  if (found.length) throw new ApprovalRefused(found);

  const auth = operation.authorization!;
  const rpId = operation.rpId!;
  if (!host || (host !== rpId && !host.endsWith(`.${rpId}`))) {
    throw new ApprovalRefused(["The passkey request is for another site."]);
  }
  const entry = decodeEntry(auth.unsignedEntry);
  const digest = await authDigest(entry, auth.contextRuleIds);
  if (toBase64Url(digest) !== operation.signingPayload) {
    throw new ApprovalRefused(["The passkey challenge does not belong to this request."]);
  }

  if (needsNodeCheck(expected.kind)) {
    await verifyLegacyContractsOnChain(contracts!);
    rememberGroupContracts(expected.groupId, contracts!);
  }

  return {
    digest, rpId, entry, expected: resolved, exact: exactFacts(entry),
    ...(operation.credentialId !== undefined ? { credentialId: operation.credentialId } : {}),
  };
}
