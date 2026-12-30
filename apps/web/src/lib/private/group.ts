/**
 * Putting money into an XLM-only group through a one-time address, and bringing it back. The ledger and the group's rules
 * say which step is next, so a reload simply looks again.
 */
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { Address, authorizeEntry, Keypair, xdr } from "@stellar/stellar-sdk";
import { privateMemberMessage, type AssetPoolFacts, type PrivateCall, type PrivateCallRequest } from "@sync-stellar/schemas";
import { actionProblems, callProblems, expectedCall, Refused, type Action, type GroupContracts, type Leg } from "../asset-groups-check.ts";
import { atLeast } from "../asset-groups.ts";
import { actionOf, contractsOf, type Intent } from "../asset-groups-operation.ts";
import { checkApproval, proposedTerms, verifyRulesAgent, sha256Hex } from "../asset-groups-terms.ts";
import type { AssetParams } from "../asset-groups-params.ts";
import { rememberedGroupContracts } from "../asset-groups-known.ts";
import { TESTNET_NETWORK_ID, TESTNET_PASSPHRASE } from "../network.ts";
import { decodeEntry } from "../signing.ts";
import type { Core } from "./core.ts";
import { codeOf, fail } from "./errors.ts";
import { fund, hexOf, oneTimeAddress, openAddress, returnHome, seedOf, signatureLedgers } from "./one-time.ts";
import type { ActionRecord, LeaveChoice, LeaveOptions } from "./types.ts";

/** How far past what was asked a queued withdrawal's deadline may read. */
const QUEUE_MARGIN_SECONDS = 600;

/** The number of this group's address: the one kept, the one the group already knows, or the next never used. */
async function choose(core: Core, record: ActionRecord): Promise<void> {
  if (record.address) return;
  const groupId = record.groupId!;
  let number = core.addresses[groupId];
  if (number === undefined) {
    const { members } = await core.deps.api("getGroup", { params: { id: groupId } });
    const known = members.find((m) => m.userId === core.deps.userId)?.smartAccount;
    for (let n = 0; n < 20 && number === undefined; n++) if (oneTimeAddress(core.secrets.oneTimeSeed(n)) === known) number = n;
    if (number !== undefined) core.addresses[groupId] = number;
  }
  if (number === undefined) {
    const taken = new Set(Object.values(core.addresses));
    for (const other of Object.values(core.actions)) if (other.number !== undefined && other.groupId !== groupId) taken.add(other.number);
    number = 0;
    while (taken.has(number) || (await core.deps.chain.account(oneTimeAddress(core.secrets.oneTimeSeed(number)))).exists) number++;
  }
  await core.record(record, { number, address: oneTimeAddress(core.secrets.oneTimeSeed(number)) });
}

/** After the passkey confirmation: the new key proves itself and the group learns the address. */
export async function setMember(core: Core, record: ActionRecord): Promise<void> {
  const groupId = record.groupId!;
  const address = record.address!;
  await core.deps.signer.confirm({ action: "PRIVATE_MEMBER", target: `${groupId}:${address}` });
  await core.lock(async () => {
    const message = privateMemberMessage({ networkId: TESTNET_NETWORK_ID, groupId, userId: core.deps.userId, address });
    const digest = sha256(new TextEncoder().encode(`Stellar Signed Message:\n${message}`));
    const signature = hexOf(ed25519.sign(digest, seedOf(core, record)));
    try {
      await core.deps.api("setPrivateMember", { params: { id: groupId }, body: { address, signature } });
    } catch (error) {
      const { code, field } = error as { code?: string; field?: string | null };
      if (code === "REQUEST_INVALID" && (field === "InActiveRules" || field === "InOpenProposal" || field === "FounderAddressFixed" || field === "HoldsShares")) return fail("GROUP_ADDRESS_FIXED");
      if (code === "SCHEDULE_REFUSED" || field === "PrivateMemberXlmOnly") return fail("GROUP_UNSUPPORTED");
      throw error;
    }
    core.addresses[groupId] = record.number!;
    await core.record(record, { step: "PREPARING" });
  });
}

/** What may be signed for a private member: the one call asked for, by this address, for no longer than it takes. */
async function signCall(core: Core, record: ActionRecord, call: PrivateCall, action: Action, contracts: GroupContracts): Promise<string> {
  const address = record.address!;
  if (call.address !== address || call.groupId !== record.groupId || call.networkId !== TESTNET_NETWORK_ID || call.relayer !== core.config.relayer.address) return fail("SIGN_REFUSED");
  const entry = decodeEntry(call.entry);
  if (entry.address !== address || actionProblems(action, core.now()).length || callProblems(entry.root, action.fn, expectedCall(action, contracts, address)).length) return fail("SIGN_REFUSED");
  // The server's entry comes unsigned and without an end; how long the signature lasts is chosen here.
  const until = await core.deps.chain.ledger() + await signatureLedgers(core.deps.chain);
  const signed = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXdr(call.entry, "base64"), Keypair.fromRawEd25519Seed(seedOf(core, record)), until, TESTNET_PASSPHRASE);
  return signed.toXdr("base64");
}

const contracts = async (core: Core, record: ActionRecord, adding: boolean) =>
  contractsOf(await core.deps.api("assetGroup", { params: { id: record.groupId! } }), adding);

async function call(core: Core, record: ActionRecord, request: PrivateCallRequest): Promise<PrivateCall> {
  return core.deps.api("preparePrivateCall", { params: { id: record.groupId! }, body: request, key: crypto.randomUUID() });
}

/** Sends the signed call that is kept, or asks again. True once it is confirmed. */
async function relayed(core: Core, record: ActionRecord): Promise<boolean> {
  const body = record.send!.body as { operationId: string; entry: string };
  let answer;
  try {
    answer = await core.deps.api("relayPrivateCall", { params: { id: record.groupId! }, body, key: body.operationId });
  } catch (error) {
    // Expired unsent: nothing happened. Anything else leaves it open.
    if ((error as { code?: string }).code !== "PAYMENT_EXPIRED") throw error;
    await core.record(record, { send: undefined });
    return fail("EXPIRED");
  }
  if (answer.state === "PENDING") return false;
  await core.record(record, { send: undefined });
  if (answer.state === "UNKNOWN") return fail("OUTCOME_UNKNOWN");
  if (answer.state !== "CONFIRMED") return fail("FAILED_ON_LEDGER");
  return true;
}

/** The person has read the proposed rules on screen and agrees. */
export async function approveRules(core: Core, record: ActionRecord, hash: string): Promise<void> {
  if (record.step !== "NEEDS_RULES_APPROVAL" || record.rulesHash !== hash) return fail("GROUP_REFUSED");
  const { proposal } = await core.deps.api("assetTerms", { params: { id: record.groupId! } });
  if (!proposal || proposal.hash !== hash) return fail("GROUP_REFUSED");
  const group = await contracts(core, record, true);
  await core.deps.chain.checkGroup(group);
  await checkApproval(proposal.paramsXdr, hash, proposal, proposal.mode, group, core.now());
  const prepared = await call(core, record, { action: "approve", hash });
  const entry = await signCall(core, record, prepared, { fn: "approve", hash }, group);
  await core.record(record, { step: "SENDING", send: { what: "approve", body: { operationId: prepared.operationId, entry } } });
}

async function deposit(core: Core, record: ActionRecord, rules: { hash: string; paramsXdr: string }): Promise<boolean> {
  if (record.send?.what !== "deposit") {
    await core.record(record, { step: "DEPOSITING" });
    const amount = BigInt(record.amount);
    const group = await contracts(core, record, true);
    await core.deps.chain.checkGroup(group);
    await verifyRulesAgent(rules.paramsXdr, rules.hash);
    const preview = await core.deps.api("assetDepositPreview", { params: { id: record.groupId! }, query: { asset: "XLM", amountAtoms: record.amount } });
    const minShares = atLeast(BigInt(preview.sharesAtoms));
    const prepared = await call(core, record, {
      action: "deposit", input: { kind: "ONE", asset: "XLM", amountAtoms: record.amount, minSharesAtoms: minShares.toString(), allowPriced: false },
    });
    const action: Action = {
      fn: "deposit", coin: "XLM", amount, minShares, mandateHash: rules.hash, deadline: Math.floor(Date.parse(prepared.consent.deadline ?? "") / 1000),
      opId: prepared.consent.operationId ?? "", allowPriced: false,
    };
    const entry = await signCall(core, record, prepared, action, group);
    await core.record(record, { send: { what: "deposit", body: { operationId: prepared.operationId, entry } } });
  }
  return relayed(core, record);
}

export async function runGroupIn(core: Core, record: ActionRecord): Promise<void> {
  const groupId = record.groupId!;
  if (record.send?.what === "approve") {
    if (!await relayed(core, record)) return core.record(record, { step: "CONFIRMING" });
  }
  if (record.send?.what === "deposit") {
    if (!await relayed(core, record)) return core.record(record, { step: "CONFIRMING" });
    return joined(core, record);
  }
  if (record.address === undefined) {
    const { mode } = await core.deps.api("assetGroup", { params: { id: groupId } });
    if (mode !== null && mode !== "XLM_ONLY") return fail("GROUP_UNSUPPORTED");
  }
  await choose(core, record);
  if (!await openAddress(core, record)) return core.record(record, { step: "OPENING_ADDRESS" });
  if (core.addresses[groupId] !== record.number) {
    // Asked before the person confirms, so that they can be told what the switch costs them.
    const { status } = await core.deps.api("assetGroup", { params: { id: groupId } });
    const terms = status === "READY" ? await core.deps.api("assetTerms", { params: { id: groupId } }) : null;
    const replacesRules = !!terms?.active?.members.some((m) => m.userId === core.deps.userId && m.address !== record.address);
    return core.record(record, { step: "NEEDS_MEMBER_PASSKEY", replacesRules });
  }

  // A member who is private from the start sets the address before the group's contracts are made: no rules yet.
  const { active, proposal } = await core.deps.api("assetTerms", { params: { id: groupId } }).catch((error: unknown) => {
    if ((error as { code?: string }).code === "NOT_DEPLOYED") return { active: null, proposal: null };
    throw error;
  });
  const mine = (terms: { members: { address: string; approved: boolean }[] } | null) => terms?.members.find((m) => m.address === record.address);
  if (!mine(active)) {
    const asked = mine(proposal);
    if (!proposal || !asked) return core.record(record, { step: "WAITING_FOR_RULES", rulesHash: undefined });
    if (!asked.approved) return core.record(record, { step: "NEEDS_RULES_APPROVAL", rulesHash: proposal.hash });
    return core.record(record, { step: proposal.members.every((m) => m.approved) ? "WAITING_FOR_ACTIVATION" : "WAITING_FOR_APPROVALS", rulesHash: proposal.hash });
  }

  if (!await fund(core, record)) return;
  if (!await deposit(core, record, active!)) return core.record(record, { step: "DEPOSITING" });
  await joined(core, record);
}

async function joined(core: Core, record: ActionRecord): Promise<void> {
  core.log({ type: "GROUP_IN", asset: 1, amount: record.amount, at: core.now(), id: record.id, groupId: record.groupId });
  await core.record(record, { step: "DONE" });
}

/**
 * Whether the group's cash covers these shares' whole part when a pool cannot pay, as the vault plans an exit: the free
 * cash against the shares' slice of the cash and every pool together.
 */
function cashCovers(facts: AssetPoolFacts, shares: bigint): boolean {
  const cash = facts.coins.find((c) => c.asset === "XLM");
  if (!cash || BigInt(facts.totalShares) <= 0n || facts.pools.some((p) => p.positionAtoms === null)) return false;
  const free = BigInt(cash.cashAtoms) - BigInt(cash.reservedExitAtoms);
  const all = facts.pools.reduce((sum, p) => sum + BigInt(p.positionAtoms!), BigInt(cash.cashAtoms));
  return all * shares / BigInt(facts.totalShares) <= (free > 0n ? free : 0n);
}

const poolFacts = (core: Core, record: ActionRecord, shares: bigint) =>
  core.deps.api("assetPoolFacts", { params: { id: record.groupId! }, query: { sharesAtoms: shares.toString() } });

/** What leaving now without these pools would pay and lose. The contract gives them up whole: they are never paid later. */
function without(facts: AssetPoolFacts, shares: bigint, pools: string[]): NonNullable<LeaveOptions["giveUp"]> {
  const cash = facts.coins.find((c) => c.asset === "XLM");
  const sum = (list: AssetPoolFacts["pools"]) => list.some((p) => p.partAtoms === null) ? null : list.reduce((n, p) => n + BigInt(p.partAtoms!), 0n);
  const rest = sum(facts.pools.filter((p) => !pools.includes(p.pool)));
  const receive = cash && rest !== null && BigInt(facts.totalShares) > 0n ? rest + BigInt(cash.cashAtoms) * shares / BigInt(facts.totalShares) : null;
  return { pools, receive: receive?.toString() ?? null, lose: sum(facts.pools.filter((p) => pools.includes(p.pool)))?.toString() ?? null };
}

/** Signs one call of the way out and keeps it, ready to send. */
async function leaveCall(core: Core, record: ActionRecord, request: PrivateCallRequest, action: (prepared: PrivateCall) => Action): Promise<void> {
  const group = await contracts(core, record, false);
  const prepared = await call(core, record, request);
  const entry = await signCall(core, record, prepared, action(prepared), group);
  await core.record(record, { send: { what: "exit", body: { operationId: prepared.operationId, entry } } });
}

export async function chooseLeave(core: Core, record: ActionRecord, choice: LeaveChoice): Promise<void> {
  const options = record.leave;
  if (!options) return fail("GROUP_REFUSED");
  const allowed = choice.how === "CANCEL_QUEUED" || choice.how === "KEEP_QUEUED" ? options.queued !== null
    : choice.how === "UNWIND" ? options.unwind.includes(choice.pool)
      : choice.how === "QUEUE" ? options.canQueue && Number.isInteger(choice.days) && choice.days >= 1 && choice.days <= 30 : options.giveUp !== null;
  if (!allowed) return fail("GROUP_REFUSED");
  await core.record(record, { step: "LEAVING", choice, waits: choice.how === "KEEP_QUEUED" || choice.how === "UNWIND" });
}

/** Stops for the person: what they may do is written down, and nothing happens until they say. */
const ask = (core: Core, record: ActionRecord, leave: LeaveOptions) => core.record(record, { step: "NEEDS_LEAVE_DECISION", leave, choice: undefined, waits: false });

/** Some shares wait in the queue. Signs what the person chose, or asks, or waits with them. */
async function queued(core: Core, record: ActionRecord, locked: bigint): Promise<void> {
  const { withdrawals } = await core.deps.api("assetWithdrawals", { params: { id: record.groupId! } });
  const mine = withdrawals.find((w) => w.mine && w.state === "OPEN" && w.member === record.address);
  // Locked shares with no request to name: nothing can be offered yet, so it is looked at again.
  if (!mine) return core.record(record, { step: "WAITING_IN_QUEUE", leave: undefined });
  const { requestId } = mine;
  const choice = record.choice;
  if (choice?.how === "CANCEL_QUEUED" || choice?.how === "UNWIND") {
    await core.record(record, { choice: undefined });
    if (choice.how === "CANCEL_QUEUED") return leaveCall(core, record, { action: "cancel", requestId }, () => ({ fn: "cancel_redeem", requestId }));
    const { pool } = choice;
    return leaveCall(core, record, { action: "unwind", requestId, input: { pool, asset: "XLM" } }, () => ({ fn: "unwind_for_exit", requestId, pool, coin: "XLM" }));
  }
  const facts = mine.reason === "MEMBER_UNWIND_NEEDED" ? await poolFacts(core, record, locked) : null;
  const leave: LeaveOptions = {
    queued: { requestId, shares: mine.sharesAtoms, reason: mine.reason, deadline: mine.deadline },
    unwind: facts?.pools.filter((p) => p.state === "CAN").map((p) => p.pool) ?? [], giveUp: null, canQueue: false,
  };
  if (!record.waits) return ask(core, record, leave);
  await core.record(record, { step: "WAITING_IN_QUEUE", leave, choice: undefined });
}

/** Takes the free shares out, or queues them, as far as it can without deciding anything for the person. False while it waits. */
async function takeOut(core: Core, record: ActionRecord, shares: bigint): Promise<boolean> {
  const facts = await poolFacts(core, record, shares);
  const covered = cashCovers(facts, shares);
  const stuck = covered ? [] : facts.pools.filter((p) => p.state !== "CAN").map((p) => p.pool);
  const options = (): LeaveOptions => ({ queued: null, unwind: [], giveUp: stuck.length ? without(facts, shares, stuck) : null, canQueue: true });
  const preview = async () => atLeast(BigInt((await core.deps.api("assetExitPreview", { params: { id: record.groupId! }, query: { sharesAtoms: shares.toString() } })).claim.xlmAtoms));
  const choice = record.choice;

  if (choice?.how === "QUEUE") {
    const min = await preview();
    const seconds = choice.days * 86_400;
    const now = await core.deps.chain.time();
    await leaveCall(core, record, { action: "withdraw", input: { sharesAtoms: shares.toString(), minUsdcAtoms: "0", minXlmAtoms: min.toString(), deadlineSeconds: seconds } }, (prepared) => {
      const until = Math.floor(Date.parse(prepared.consent.deadline ?? "") / 1000);
      if (!(until > now && until <= now + seconds + QUEUE_MARGIN_SECONDS)) return fail("SIGN_REFUSED");
      return { fn: "request_redeem", shares, min: [0n, min], deadline: until, opId: prepared.consent.operationId ?? "" };
    });
    await core.record(record, { choice: undefined, waits: true });
    return relayed(core, record);
  }

  let pools: string[] = [];
  let min: bigint;
  if (choice?.how === "NOW_GIVING_UP") {
    const agreed = record.leave!.giveUp!;
    // Only what the person was shown, and only while it is still stuck: otherwise they are asked again.
    if (agreed.pools.join() !== stuck.join()) { await ask(core, record, options()); return false; }
    pools = agreed.pools;
    min = agreed.receive === null ? 0n : atLeast(BigInt(agreed.receive));
  } else {
    if (!covered && facts.pools.some((p) => p.state === "CANNOT")) { await ask(core, record, options()); return false; }
    min = await preview();
  }
  const forfeit: Leg[] = pools.map((pool) => ({ kind: "Pool", pool, coin: "XLM" }));
  try {
    await leaveCall(core, record, {
      action: "exit",
      input: { sharesAtoms: shares.toString(), minUsdcAtoms: "0", minXlmAtoms: min.toString(), forfeit: pools.map((pool) => ({ leg: "POOL" as const, pool, asset: "XLM" as const })) },
    }, (prepared) => ({ fn: "redeem_in_kind", shares, min: [0n, min], forfeit, opId: prepared.consent.operationId ?? "" }));
  } catch (error) {
    // Refused while a pool could not be read as able to pay: the choices a member with an account has.
    if (!facts.pools.length || codeOf(error).code !== "SERVER_REFUSED") throw error;
    await ask(core, record, options());
    return false;
  }
  await core.record(record, { choice: undefined });
  return relayed(core, record);
}

/** `record.amount` grows to what has come back to the private balance. */
export async function runGroupOut(core: Core, record: ActionRecord): Promise<void> {
  const groupId = record.groupId!;
  if (record.send?.what === "exit") {
    if (!await relayed(core, record)) return core.record(record, { step: "LEAVING" });
  }
  if (record.number === undefined) {
    await choose(core, record);
    if (core.addresses[groupId] === undefined) return fail("GROUP_REFUSED");
  }
  if (!record.send || record.send.what === "address") {
    const { me } = await core.deps.api("assetBalances", { params: { id: groupId } });
    const locked = BigInt(me.lockedSharesAtoms);
    const free = BigInt(me.sharesAtoms) - locked;
    if (locked > 0n || free > 0n) {
      // Its calls, and whatever the queue pays, need the account to be there.
      if (!await openAddress(core, record)) return core.record(record, { step: "OPENING_ADDRESS" });
      if (locked > 0n) {
        await queued(core, record, locked);
        // A call signed just now is sent, and once it is in the ledger the shares are looked at again.
        if ((record.send as ActionRecord["send"])?.what !== "exit" || !await relayed(core, record)) return;
      } else {
        if (record.choice?.how !== "QUEUE" && record.choice?.how !== "NOW_GIVING_UP") await core.record(record, { step: "LEAVING", choice: undefined });
        if (!await takeOut(core, record, free)) return;
        await core.record(record, { leave: undefined });
      }
      return runGroupOut(core, record);
    }
  }
  if (!await returnHome(core, record)) return;
  if (BigInt(record.amount) === 0n) return fail("NOT_ENOUGH");
  core.log({ type: "GROUP_OUT", asset: 1, amount: record.amount, at: core.now(), id: record.id, groupId });
  await core.record(record, { step: "DONE", leave: undefined });
}

/* ---- what else a private member does in a group: rules, safety, a former member's share, a queued request ---- */

/** The call as the server takes it, and what the screen shows, which the call must be. */
export interface MemberAsk { request: PrivateCallRequest; intent: Intent }
export interface MemberChecked {
  call: PrivateCall; exact: [string, string][]; terms?: AssetParams;
  /** For a proposal: the hash the ledger will list these rules under. */
  proposes?: string;
}

/** The address the group knows this member by, which these words must hold. */
async function ownAddress(core: Core, record: ActionRecord): Promise<void> {
  const groupId = record.groupId!;
  const { members } = await core.deps.api("getGroup", { params: { id: groupId } });
  const known = members.find((m) => m.userId === core.deps.userId)?.smartAccount;
  const kept = core.addresses[groupId];
  for (const number of [...(kept === undefined ? [] : [kept]), ...Array.from({ length: 20 }, (_, n) => n)]) {
    const address = oneTimeAddress(core.secrets.oneTimeSeed(number));
    if (address !== known) continue;
    core.addresses[groupId] = number;
    return core.record(record, { number, address });
  }
  return fail("WRONG_WORDS");
}

/** Rebuilt and checked as `signCall` does, with the rules checked as the passkey's way checks them. Signs nothing. */
export async function checkMemberCall(core: Core, record: ActionRecord, ask: MemberAsk, prepared: PrivateCall): Promise<MemberChecked> {
  const address = record.address!;
  const { intent } = ask;
  if (prepared.address !== address || prepared.groupId !== record.groupId || prepared.networkId !== TESTNET_NETWORK_ID || prepared.relayer !== core.config.relayer.address) return fail("SIGN_REFUSED");
  const entry = decodeEntry(prepared.entry);
  if (entry.address !== address) return fail("SIGN_REFUSED");
  const dto = await core.deps.api("assetGroup", { params: { id: record.groupId! } });
  const group = contractsOf(dto, intent.kind === "APPROVE" || intent.kind === "PROPOSE");
  await core.deps.chain.checkGroup(group);
  if (intent.kind === "PROPOSE") {
    const root = xdr.SorobanAuthorizationEntry.fromXdr(prepared.entry, "base64").rootInvocation;
    const fn = root.function;
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn" || root.subInvocations.length) return fail("SIGN_REFUSED");
    const { contractAddress, functionName, args } = fn.contractFn;
    if (Address.fromScAddress(contractAddress).toString() !== group.mandate || String(functionName) !== "propose" || args.length !== 2
      || args[0]!.toXdr("base64") !== Address.fromString(address).toScVal().toXdr("base64")) return fail("SIGN_REFUSED");
    const bytes = new Uint8Array(args[1]!.toXdr());
    const terms = await proposedTerms(bytes, intent.terms, group, core.now());
    return { call: prepared, exact: [], terms, proposes: await sha256Hex(bytes) };
  }
  if (intent.kind === "DEPOSIT_ONE" || intent.kind === "DEPOSIT_BOTH" || intent.kind === "EXIT" || intent.kind === "WITHDRAW") return fail("SIGN_REFUSED");
  // Pausing and stopping the agent must be of the contract this device has used for the group before.
  const known = rememberedGroupContracts(record.groupId!);
  if (known && (intent.kind === "PAUSE" || intent.kind === "REVOKE" ? group.mandate !== known.mandate : intent.kind !== "APPROVE" && group.vault !== known.vault)) return fail("SIGN_REFUSED");
  const terms = intent.kind === "APPROVE" ? await checkApproval(intent.encoded, intent.hash, intent.told, dto.mode!, group, core.now()) : undefined;
  const action = actionOf(prepared, intent, core.now());
  const problems = [...actionProblems(action, core.now()), ...callProblems(entry.root, action.fn, expectedCall(action, group, address))];
  if (problems.length) throw new Refused(problems);
  return {
    call: prepared, ...(terms ? { terms } : {}),
    exact: [["Contract", entry.root.contract], ["Function", action.fn], ["Signed by", address]],
  };
}

/**
 * Up to the signature: the address the group knows the person by, opened again if leaving had closed it, and the one call
 * asked for, checked.
 */
export async function prepareMemberCall(core: Core, record: ActionRecord, ask: MemberAsk): Promise<MemberChecked> {
  await ownAddress(core, record);
  for (let tries = 0; !await openAddress(core, record); tries++) {
    if (tries >= 10) return fail("LEDGER_UNREADABLE");
    await new Promise((done) => setTimeout(done, core.deps.noteLagMs ?? 2_500));
  }
  await core.record(record, { send: undefined, step: "PREPARING" });
  return checkMemberCall(core, record, ask, await call(core, record, ask.request));
}

/** Checked again at the moment of signing, then kept before anything is sent. */
export async function signMemberCall(core: Core, record: ActionRecord, ask: MemberAsk, prepared: PrivateCall): Promise<void> {
  await checkMemberCall(core, record, ask, prepared);
  const until = await core.deps.chain.ledger() + await signatureLedgers(core.deps.chain);
  const signed = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXdr(prepared.entry, "base64"), Keypair.fromRawEd25519Seed(seedOf(core, record)), until, TESTNET_PASSPHRASE);
  await core.record(record, { step: "SENDING", send: { what: "member", body: { operationId: prepared.operationId, entry: signed.toXdr("base64") } } });
}

export async function runGroupCall(core: Core, record: ActionRecord): Promise<void> {
  if (record.send?.what !== "member") return;
  await core.record(record, { step: await relayed(core, record) ? "DONE" : "CONFIRMING" });
}
