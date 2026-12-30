/** The private wallet of one signed-in member: what a screen reads, and what it may ask for. */
import { balance } from "@sync-stellar/private-wallet/state";
import { newRecoveryCode, parseRecoveryCode } from "@sync-stellar/private-wallet/secrets";
import { receivingKeyMessage } from "@sync-stellar/private-wallet/receiving";
import { ownReceivingKey } from "@sync-stellar/private-wallet/spend";
import { KIND } from "@sync-stellar/private-wallet/sealed";
import { askPaymentId } from "@sync-stellar/private-wallet/requests";
import { sha256 } from "@noble/hashes/sha2";
import { TESTNET_PASSPHRASE } from "../network.ts";
import { runExit, runPay, runSwap, runTakeOut, quoteSwapStep } from "./actions.ts";
import { checkedContactKey } from "./contact.ts";
import { Core } from "./core.ts";
import { codeOf, fail, type PrivateError } from "./errors.ts";
import { approveRules, chooseLeave, prepareMemberCall, runGroupCall, runGroupIn, runGroupOut, setMember, signMemberCall, type MemberAsk, type MemberChecked } from "./group.ts";
import { lendingAddress, runLendIn, runLendOut } from "./lending.ts";
import { ARTIFACTS, ASSETS, POOL_WASM_SHA256, type AssetId } from "./pins.ts";
import type { BillDto } from "@sync-stellar/schemas";
import type { PaymentProof } from "@sync-stellar/private-wallet/proof";
import { exportHistory, makeProof, openingOf, type Between } from "./proofs.ts";
import { askPrivately, findArrivals, openPart, type Arrivals, type Asked, type PrivateAsk } from "./requests.ts";
import { preparePutIn, settlePutIn, signPutIn, type Prepared } from "./put-in.ts";
import { EMPTY_SNAPSHOT, isOver, needOf, type ActionKind, type ActionRecord, type ClientDeps, type HistoryEntry, type Lending, type LeaveChoice, type Snapshot } from "./types.ts";

const bytesOf = (hex: string) => Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** Steps that wait for the person, so looking again changes nothing. */
const PERSONS: ReadonlySet<ActionRecord["step"]> = new Set(["NEEDS_PASSKEY", "NEEDS_CONFIRM", "NEEDS_MEMBER_PASSKEY", "NEEDS_RULES_APPROVAL", "NEEDS_LEAVE_DECISION"]);
/** Whether looking again can move it. Rules may be approved on the group's own screens as well as here, so that step is
 * looked at again; it goes on only as far as the ledger says, and signs nothing by itself. */
const still = (record: ActionRecord) => PERSONS.has(record.step) && !(record.step === "NEEDS_RULES_APPROVAL" && !record.error);

/** Atoms of a coin, as typed amounts are turned into by lib/amount. */
export interface Money { asset: AssetId; amount: bigint }

export function createPrivateClient(deps: ClientDeps) {
  const core = new Core(deps);
  const prepared: Prepared = new Map();
  const running = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  let status: Snapshot["status"] = "LOADING";
  let error: PrivateError | null = null;
  let receivingKey: Snapshot["receivingKey"] = null;
  let keyProgress: number | null = null;
  let pendingCode: string | null = null;
  let snapshot: Snapshot = EMPTY_SNAPSHOT;
  let lending: Lending | null = null;
  /** For naming who a received note says it is from: owner to contact, and what was already asked, for this session. */
  const claimedBy = new Map<string, string>();
  const askedSenders = new Set<string>();
  const askedContacts = new Set<string>();
  let sessions = 0;

  /** Whoever paid writes the sender into the note: it is what they say, never proof. */
  const named = (personId: string | undefined) => personId ? { personId, claimed: true as const } : { personId };

  /** Looks for contacts whose published key is the one a received note names. Never waited for; a failure names nobody. */
  async function nameSenders(): Promise<void> {
    if (!core.on || core.syncedAt === null) return;
    const known = new Set([...Object.values(core.contacts).map((c) => c.owner), ...claimedBy.keys()]);
    const unknown = core.state.notes.filter((n) => n.kind === KIND.payment && !known.has(n.sender) && !askedSenders.has(n.sender));
    if (!unknown.length) return;
    for (const n of unknown) askedSenders.add(n.sender);
    const mine = sessions;
    const { contacts } = await deps.api("people");
    for (const { userId } of contacts) {
      if (askedContacts.has(userId) || !core.on) continue;
      askedContacts.add(userId);
      const found = await checkedContactKey(core, userId).catch(() => null);
      if (!found || !core.on || mine !== sessions) continue;
      claimedBy.set(found.found.owner, userId);
      publish();
    }
  }
  const forgetSenders = () => { sessions++; claimedBy.clear(); askedSenders.clear(); askedContacts.clear(); };

  function history(): HistoryEntry[] {
    const people = new Map(Object.entries(core.contacts).map(([id, c]) => [c.owner, id]));
    const types = { [KIND.payIn]: "PUT_IN", [KIND.payment]: "RECEIVED", [KIND.swap]: "SWAP_IN" } as Record<number, HistoryEntry["type"] | undefined>;
    const found: HistoryEntry[] = core.state.notes.flatMap((n) => types[n.kind] ? [{
      id: `note:${n.position}`, type: types[n.kind]!, asset: n.asset as AssetId, amount: n.amount, at: null,
      ...(n.kind === KIND.payment ? { ...named(people.get(n.sender) ?? claimedBy.get(n.sender)), memo: n.memo ? new TextDecoder().decode(bytesOf(n.memo)) : undefined } : {}),
    }] : []);
    // The opening stays out of what a screen holds: it is handed out only when a proof or an export is asked for.
    const sent = core.sent.map((s): HistoryEntry => {
      const entry = { ...s };
      delete entry.paid;
      return { ...entry, amount: BigInt(s.amount), at: Math.floor(s.at / 1000) };
    });
    // Money back from a group or from lending lands as a payment into the pool. It is one event, so it is listed once.
    for (const back of sent.filter((s) => s.type === "GROUP_OUT" || s.type === "LENT_BACK")) {
      const twin = found.findIndex((n) => n.type === "PUT_IN" && n.asset === back.asset && n.amount === back.amount);
      if (twin >= 0) found.splice(twin, 1);
    }
    return [...sent.reverse(), ...found.reverse()];
  }

  function publish(): void {
    const known = core.on && core.syncedAt !== null;
    snapshot = {
      status, error, syncing: core.syncing, syncedAt: core.syncedAt, receivingKey, keyProgress, lending: core.on ? lending : null,
      balances: core.config ? ASSETS.map((a) => {
        const at = known ? balance(core.state, a.id) : null;
        return { asset: a.id, symbol: a.symbol, available: at?.available ?? null, pending: at?.pending ?? null };
      }) : [],
      history: core.on ? history() : [],
      notes: known ? core.state.notes.filter((n) => !n.spent).map((n) => ({ position: n.position, asset: n.asset as AssetId, amount: n.amount })) : [],
      actions: Object.fromEntries(Object.values(core.actions).map((r) => [r.slot, {
        id: r.id, kind: r.kind, step: r.step, need: needOf(r.step), error: r.error, asset: r.asset, amount: BigInt(r.amount),
        getAsset: r.getAsset, getAmount: r.getAmount === undefined ? undefined : BigInt(r.getAmount), quoteDeadline: r.quoteDeadline,
        personId: r.personId, to: r.to, groupId: r.groupId, address: r.address, rulesHash: r.rulesHash, replacesRules: r.replacesRules, leave: r.leave, call: r.call,
      }])),
      config: core.config ? { assets: core.config.assets, swap: core.config.swap, payInOn: core.config.payInOn, oneTimeAddressesOn: core.config.oneTimeAddressesOn, facts: core.config.facts } : null,
    };
    for (const listener of listeners) listener();
  }
  core.changed = publish;

  async function init(): Promise<void> {
    error = null;
    status = "LOADING";
    publish();
    try {
      let config;
      try {
        config = await deps.api("privateConfig");
      } catch (e) {
        const { status: http, code } = e as { status?: number; code?: string };
        if (http === 404 || code === "ROUTE_NOT_FOUND") { status = "ABSENT"; return publish(); }
        throw e;
      }
      if (config.wasmHash !== POOL_WASM_SHA256 || config.verifyingKeyHash !== ARTIFACTS.verifyingKey.sha256
        || config.assets.length !== ASSETS.length || config.assets.some((a, i) => a.id !== ASSETS[i]!.id || a.contract !== ASSETS[i]!.contract)) return fail("WRONG_POOL");
      const verifyingKey = await deps.verifyingKey();
      await deps.chain.checkPool(config.pool, verifyingKey);
      core.config = config;
      core.verifyingKey = verifyingKey;
      await core.open();
      status = core.on ? "ON" : "OFF";
      for (const record of Object.values(core.actions)) resumed(record);
      publish();
    } catch (e) {
      status = "ERROR";
      error = codeOf(e);
      publish();
    }
  }

  /** After a reload: what was prepared and never sent is given up; anything sent is looked into. */
  function resumed(record: ActionRecord): void {
    const lost = record.step === "NEEDS_PASSKEY"
      || (["pay", "takeOut", "swap"].includes(record.kind) && (!record.flight || record.flight.merge) && record.step !== "NEEDS_CONFIRM" && !isOver(record.step))
      || (record.kind === "exitNote" && record.step === "PREPARING")
      || (record.kind === "groupCall" && record.send?.what !== "member" && !isOver(record.step));
    if (lost) Object.assign(record, { step: "FAILED", error: { code: "INTERRUPTED" } });
    // A merge already sent is still settled by the next reading of the ledger.
  }

  const RUN: Record<ActionKind, (record: ActionRecord) => Promise<void>> = {
    putIn: async (r) => r.step === "PREPARING" ? preparePutIn(core, r, prepared) : settlePutIn(core, r),
    pay: (r) => runPay(core, r),
    takeOut: (r) => runTakeOut(core, r),
    swap: (r) => r.quoteId === undefined ? quoteSwapStep(core, r) : runSwap(core, r),
    exitNote: (r) => runExit(core, r),
    groupIn: (r) => runGroupIn(core, r),
    groupOut: (r) => runGroupOut(core, r),
    lendIn: (r) => runLendIn(core, r),
    lendOut: (r) => runLendOut(core, r),
    groupCall: (r) => runGroupCall(core, r),
  };

  /** Moves one action as far as it goes now. A second call while it moves gets the same promise. */
  function run(slot: string): Promise<void> {
    const already = running.get(slot);
    if (already) return already;
    const work = core.lock(async () => {
      const record = core.actions[slot];
      if (!record || isOver(record.step) || still(record)) return;
      try {
        // An earlier trouble stays said until this look is over, or the screen would swap back and forth every time.
        await RUN[record.kind](record);
        record.error = null;
      } catch (e) {
        const found = codeOf(e);
        // Something that may have been sent is never given up for a passing trouble.
        const open = record.send !== undefined || record.signed !== undefined || (record.flight !== undefined && record.flight.tries > 0);
        const passing = ["OFFLINE", "LEDGER_UNREADABLE", "SERVER_ANSWER_WRONG", "STORAGE_FAILED", "UNKNOWN", "LIMIT_REACHED"].includes(found.code);
        // A group's journey is read off the ledger, so looking again is always safe.
        if (passing && (open || ["groupIn", "groupOut", "lendIn", "lendOut"].includes(record.kind) || record.step === "EXPORTED")) record.error = found;
        else Object.assign(record, { step: "FAILED", error: found });
        await core.save().catch(() => {});
      }
      publish();
    }).finally(() => { running.delete(slot); });
    running.set(slot, work);
    return work;
  }

  async function start(slot: string, kind: ActionKind, fields: Partial<ActionRecord> & { asset: AssetId; amount: string }): Promise<void> {
    if (!core.on) return;
    const current = core.actions[slot];
    // One at a time: asking again while it is under way does nothing.
    if (current && !isOver(current.step)) return running.get(slot);
    core.actions[slot] = { slot, kind, id: crypto.randomUUID(), step: "PREPARING", error: null, startedAt: core.now(), ...fields };
    publish();
    await core.lock(() => core.save());
    return run(slot);
  }
  const money = ({ asset, amount }: Money) => ({ asset, amount: (amount > 0n && amount < 1n << 64n ? amount : 0n).toString() });
  const positive = (slot: string, kind: ActionKind, fields: Partial<ActionRecord> & { asset: AssetId; amount: string }) => {
    const current = core.actions[slot];
    if (!core.on || fields.amount !== "0" || (current && !isOver(current.step))) return start(slot, kind, fields);
    core.actions[slot] = { slot, kind, id: crypto.randomUUID(), step: "FAILED", error: { code: "AMOUNT_BAD" }, startedAt: core.now(), ...fields };
    publish();
    return Promise.resolve();
  };

  const under = (slot: string) => !!core.actions[slot] && !isOver(core.actions[slot]!.step);

  /** What the person does in a step that waits for them. */
  async function act(slot: string, step: ActionRecord["step"], does: (record: ActionRecord) => Promise<void>): Promise<void> {
    const record = core.actions[slot];
    // A late or second click on a step already left does nothing.
    if (!record || record.step !== step) return;
    record.error = null;
    try {
      await does(record);
    } catch (e) {
      const found = codeOf(e);
      // A cancelled prompt leaves the step where it was, to be asked again.
      record.error = found;
      if (found.code !== "SIGN_CANCELLED" && found.code !== "OFFLINE") record.step = "FAILED";
      await core.save().catch(() => {});
      publish();
      return;
    }
    return run(slot);
  }
  const once = new Map<string, Promise<void>>();
  const single = (key: string, work: () => Promise<void>) => {
    const found = once.get(key) ?? work().finally(() => { once.delete(key); });
    once.set(key, found);
    return found;
  };

  async function refreshKey(): Promise<void> {
    const { key } = await deps.api("myPrivateReceivingKey");
    const mine = await ownReceivingKey(core.wallet());
    receivingKey = !key ? "NOT_PUBLISHED" : key.owner === mine.owner && key.viewPublic === hexOf(mine.viewPublic) ? "PUBLISHED" : "DIFFERENT";
  }

  /** Signs the receiving key with the member's passkey, or their wallet, and hands it to the server for contacts. */
  async function publishKey(): Promise<void> {
    const mine = await ownReceivingKey(core.wallet());
    const viewPublic = hexOf(mine.viewPublic);
    const account = await core.account();
    let proof;
    if (account) {
      const { passkeys } = await deps.api("account");
      const active = passkeys.filter((p) => p.active);
      const digest = sha256(receivingKeyMessage(TESTNET_PASSPHRASE, account, mine));
      const signed = await deps.signer.passkey(new Uint8Array(digest), deps.host, active.length === 1 ? active[0]!.credentialId : undefined);
      proof = { kind: "PASSKEY" as const, ...signed };
    } else {
      const signed = await deps.signer.wallet((address) => btoa(String.fromCharCode(...receivingKeyMessage(TESTNET_PASSPHRASE, address, mine))));
      proof = { kind: "WALLET" as const, address: signed.address, signature: signed.signature };
    }
    await deps.api("putPrivateReceivingKey", { body: { owner: mine.owner, viewPublic, proof } });
    receivingKey = "PUBLISHED";
  }

  /** For the calls that are not actions: answers with the code, or null. */
  async function attempt(work: () => Promise<void>): Promise<PrivateError | null> {
    try {
      await work();
      error = null;
      publish();
      return null;
    } catch (e) {
      error = codeOf(e);
      publish();
      return error;
    }
  }

  /** A private member's call waiting for its press. Kept in memory only: after a reload it is prepared anew. */
  const calls = new Map<string, { ask: MemberAsk; checked: MemberChecked }>();
  async function prepareGroupCall(groupId: string, ask: MemberAsk): Promise<MemberChecked> {
    const slot = `groupCall:${groupId}`;
    return core.lock(async () => {
      if (!core.on) return fail("NOT_TURNED_ON");
      const current = core.actions[slot];
      if (current && !isOver(current.step) && current.send?.what === "member") return fail("CALL_UNDER_WAY");
      const record: ActionRecord = { slot, kind: "groupCall", id: crypto.randomUUID(), step: "PREPARING", error: null, startedAt: core.now(), asset: 1, amount: "0", groupId };
      core.actions[slot] = record;
      try {
        const checked = await prepareMemberCall(core, record, ask);
        calls.set(slot, { ask, checked });
        await core.record(record, { id: checked.call.operationId, step: "NEEDS_CONFIRM" });
        publish();
        return checked;
      } catch (e) {
        delete core.actions[slot];
        await core.save().catch(() => {});
        publish();
        throw e;
      }
    });
  }
  /** Signs and keeps the call, then sends it. It throws only while nothing has been kept to be sent. */
  async function sendGroupCall(groupId: string, operationId: string): Promise<void> {
    const slot = `groupCall:${groupId}`;
    await core.lock(async () => {
      const record = core.actions[slot];
      const held = calls.get(slot);
      if (!record || record.step !== "NEEDS_CONFIRM" || held?.checked.call.operationId !== operationId) return;
      await signMemberCall(core, record, held.ask, held.checked.call);
      calls.delete(slot);
      publish();
    });
    void run(slot);
  }

  /** For the calls that answer with something: null and the error said, where they could not. */
  async function answer<T>(work: () => Promise<T>): Promise<T | null> {
    let found: T | null = null;
    await attempt(async () => {
      if (!core.on) return fail("NOT_TURNED_ON");
      found = await work();
    });
    return found;
  }

  return {
    /** Sealed for each person; only who is asked, and when, is known to the server. Both sides need private payments on. */
    askPrivately: (input: PrivateAsk, key?: string): Promise<BillDto | null> => answer(() => core.lock(async () => {
      if (receivingKey !== "PUBLISHED") await refreshKey();
      // Without their own key published the others could not open what they are sent.
      if (receivingKey !== "PUBLISHED") return fail("NO_RECEIVING_KEY");
      return askPrivately(core, input, key);
    })),
    /** What one private part asks for. Null with no error: it cannot be read on this device. */
    openRequest: (bill: BillDto, partId: string): Promise<Asked | null> => answer(() => openPart(core, bill, partId)),
    /** Pays a private request, in the "pay" slot. The amount comes from the sealed words and from nothing else. */
    async payRequest(input: { billId: string; partId: string; notice?: boolean }): Promise<void> {
      const found = await answer(async () => {
        const bill = await deps.api("bill", { params: { id: input.billId } });
        if (bill.parts.find((p) => p.id === input.partId)?.personId !== deps.userId) return fail("REQUEST_CLOSED");
        const asked = await openPart(core, bill, input.partId) ?? fail("REQUEST_UNREADABLE");
        return { asked, to: bill.creatorId };
      });
      if (!found) return;
      return positive("pay", "pay", {
        ...money(found.asked), personId: found.to, partId: input.partId, memo: "", notice: input.notice ?? false,
      });
    },
    /** For the one who asked: finds the money in this wallet and says so. Reads the ledger first. */
    findArrivals: (bills: readonly BillDto[]): Promise<Arrivals | null> => answer(() => core.lock(async () => {
      await core.sync();
      return findArrivals(core, bills);
    })),
    /** The history line of a private request's money on this device: the payer's own payment, or the note that arrived. */
    async proofEntryFor(partId: string): Promise<string | null> {
      if (!core.on) return null;
      if (core.sent.some((s) => s.id === partId && s.paid)) return partId;
      const mark = hexOf(askPaymentId(partId));
      const note = core.state.notes.find((n) => n.kind === KIND.payment && n.paymentId === mark);
      return note ? `note:${note.position}` : null;
    },
    /** Whether this history line can be proven from this device. */
    canProve: async (entryId: string): Promise<boolean> => core.on && await openingOf(core, entryId) !== null,
    proveOne: (input: { entryId: string; reader: string; other?: string | null }): Promise<PaymentProof | null> =>
      answer(() => core.lock(async () => { await core.sync(); return makeProof(core, input); })),
    /** The history as files, made here. It cannot show that no line is missing, and says so inside. */
    exportHistory: (nameOf: (personId: string) => string | undefined, span: Between = {}): Promise<{ json: string; csv: string } | null> =>
      answer(() => core.lock(() => exportHistory(core, history(), nameOf, core.now(), span))),
    prepareGroupCall,
    sendGroupCall,
    init,
    subscribe(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: (): Snapshot => snapshot,
    progress(part: number | null): void { keyProgress = part; publish(); },

    /**
     * A new 12-word code, held in memory until `keepCode`. The words are returned to be shown once and are never part of
     * the snapshot: keep them out of state, logs and attributes.
     */
    newCode(): string[] { return (pendingCode = newRecoveryCode()).split(" "); },
    keepCode: () => attempt(async () => {
      if (!pendingCode) return fail("NOT_TURNED_ON");
      forgetSenders();
      await core.adopt(pendingCode);
      pendingCode = null;
      status = "ON";
    }),
    /** From 12 words. A refusal names a wrong word by its place only. */
    restore: (words: string) => attempt(async () => {
      const { code } = parseRecoveryCode(words);
      forgetSenders();
      await core.adopt(code);
      status = "ON";
      await core.lock(() => core.sync());
      void nameSenders().catch(() => {});
    }),
    /** The words again, for the person to write down. */
    async revealCode(): Promise<string[] | null> { return core.on ? (await core.vault.code())?.split(" ") ?? null : null; },
    publishKey: () => single("key", async () => { await attempt(publishKey); }),
    async forget(): Promise<void> {
      await core.lock(async () => {
        await core.vault.forget();
        core.clear();
        forgetSenders();
        prepared.clear();
        receivingKey = null;
        pendingCode = null;
        lending = null;
        status = "OFF";
        publish();
      });
    },

    sync: () => single("sync", async () => {
      if (!core.on) return;
      await attempt(() => core.lock(() => core.sync()));
      void nameSenders().catch(() => {});
      await refreshKey().then(publish, () => {});
    }),
    /** Looks again at everything that is waiting on the network or the group. Call it every few seconds while `waiting`. */
    async tick(): Promise<void> {
      for (const record of Object.values(core.actions)) if (!isOver(record.step) && !still(record)) await run(record.slot);
    },
    waiting: () => Object.values(core.actions).some((r) => !isOver(r.step) && !still(r)),
    /** Puts a finished or unwanted action away. One that may still be on its way stays. */
    async dismiss(slot: string): Promise<void> {
      await core.lock(async () => {
        const record = core.actions[slot];
        if (!record) return;
        const sent = record.send !== undefined || (record.flight && record.flight.tries > 0) || record.signed !== undefined;
        if (!isOver(record.step) && sent && record.step !== "EXPORTED") return;
        // Letting go of an exported exit frees its note here; the call itself still works for whoever holds it.
        if (record.step === "EXPORTED") core.state = { ...core.state, pending: core.state.pending.filter((p) => p.paymentId !== record.id) };
        delete core.actions[slot];
        prepared.delete(record.id);
        await core.save();
      });
    },

    putIn: (input: Money) => positive("putIn", "putIn", money(input)),
    signPutIn: () => single("signPutIn", () => act("putIn", "NEEDS_PASSKEY", (r) => signPutIn(core, r, prepared))),
    pay: (input: Money & { personId: string; memo?: string; notice?: boolean }) =>
      positive("pay", "pay", { ...money(input), personId: input.personId, memo: (input.memo ?? "").slice(0, 32), notice: input.notice ?? false }),
    /** After CONTACT_KEY_CHANGED, once the person has made sure of it: the new key is remembered at the next payment. */
    async acceptNewKey(personId: string): Promise<void> {
      await core.lock(async () => { delete core.contacts[personId]; await core.save(); });
    },
    async takeOut(input: Money & { to?: string }): Promise<void> {
      const to = input.to ?? await core.account().catch(() => null) ?? "";
      return positive("takeOut", "takeOut", { ...money(input), to });
    },
    swap: (input: Money) => positive("swap", "swap", money(input)),
    confirmSwap: () => single("confirmSwap", () => act("swap", "NEEDS_CONFIRM", (r) => core.lock(() => core.record(r, { step: "PROVING" })))),
    /** The way out with no proof. `mine`: hand the finished call to the person to send without Sync. */
    exitNote(input: { position: number; to: string; mine?: boolean }): Promise<void> {
      const note = core.state.notes.find((n) => n.position === input.position);
      return start("exitNote", "exitNote", {
        asset: (note?.asset ?? 1) as AssetId, amount: String(note?.amount ?? 0n), position: input.position, to: input.to,
        ...(input.mine ? { call: { contract: "", fn: "", args: [] } } : {}),
      });
    },
    groupIn: (input: { groupId: string; amount: bigint }) =>
      positive(`groupIn:${input.groupId}`, "groupIn", { ...money({ asset: 1, amount: input.amount }), groupId: input.groupId }),
    confirmMember: (groupId: string) => single(`member:${groupId}`, () => act(`groupIn:${groupId}`, "NEEDS_MEMBER_PASSKEY", (r) => setMember(core, r))),
    approveRules: (groupId: string, hash: string) => single(`rules:${groupId}`, () => act(`groupIn:${groupId}`, "NEEDS_RULES_APPROVAL", (r) => core.lock(() => approveRules(core, r, hash)))),
    groupOut: (groupId: string) => start(`groupOut:${groupId}`, "groupOut", { asset: 1, amount: "0", groupId }),
    /** The person's decision in NEEDS_LEAVE_DECISION, or while waiting in the queue. */
    chooseLeave: (groupId: string, choice: LeaveChoice) => single(`leave:${groupId}`, async () => {
      const slot = `groupOut:${groupId}`;
      const step = core.actions[slot]?.step;
      if (step === "NEEDS_LEAVE_DECISION" || step === "WAITING_IN_QUEUE") await act(slot, step, (r) => core.lock(() => chooseLeave(core, r, choice)));
    }),

    /** XLM from the private balance into the Blend test pool, from the wallet's lending address. */
    lend: async (amount: bigint) => {
      // One address does both, so one at a time.
      if (under("lendOut")) return;
      return positive("lendIn", "lendIn", money({ asset: 1, amount }));
    },
    /** All that is lent comes back to the private balance, and the address is closed. */
    lendBack: async () => {
      if (under("lendIn")) return;
      return start("lendOut", "lendOut", { asset: 1, amount: "0" });
    },
    /** Reads what is lent now. An unread value is null, never zero. */
    async readLending(): Promise<void> {
      if (!core.on) return;
      const address = lendingAddress(core);
      const [found, at] = await Promise.all([
        deps.chain.lending(address, ASSETS[0].contract).catch(() => null), deps.chain.account(address).catch(() => null),
      ]);
      if (!core.on) return;
      lending = { address, worth: found?.worth ?? null, rate: null, idle: at?.xlmAtoms ?? null };
      publish();
    },
  };
}
export type PrivateClient = ReturnType<typeof createPrivateClient>;
