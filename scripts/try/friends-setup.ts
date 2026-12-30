/**
 * Part one: the three friends, their accounts and money, the group "Goa trip" with its rules, deposits, chat and
 * payments between them, and their contact requests to the owner. Safe to run again: what is done is read from the
 * state file, the server and the ledger, and a sent transaction is looked up by its hash, never repeated.
 */
import { Address, Asset, nativeToScVal, Operation, Transaction, TransactionBuilder, xdr } from "../../packages/identity/test/sdk.ts";
import { createPool } from "../../packages/ledger/src/index.ts";
import { availableBudget, creditBudget } from "../../packages/payments/src/index.ts";
import { USDC, XLM } from "../../packages/registry/src/index.ts";
import { readBalances } from "../../packages/chain-stellar/src/index.ts";
import { Actor, ApiError, idFor, type Body } from "./friends-client.ts";
import {
  client, databaseUrl, DB_NAME, funded, journalOf, loadState, NAMES, OWNER, ownKey, PEOPLE, saveState, SCALE, server, underCeiling, xlmUsed, type Name, type State,
} from "./friends-env.ts";
import { atoms, units } from "./friends-rules.ts";

const USDC_ASSET = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
export const DEPOSITS: Record<Name, number> = { maya: 60, arjun: 45, lina: 35 };
/** USDC and XLM each friend's account is given: the deposit, what is paid between them, and some to spare. */
const START: Record<Name, { usdc: number; xlm: number }> = { maya: { usdc: 90, xlm: 25 }, arjun: { usdc: 63, xlm: 15 }, lina: { usdc: 57, xlm: 15 } };

export const balanceOf = async (token: string, holder: string): Promise<bigint> => (await readBalances(client, [{ token, holder }]))[0]!.atoms;

/**
 * Whether the database allows fees for payments at all. An operator grants that (\`allow-payments\`); without it the
 * server refuses every payment before anything is signed. Only read here.
 */
export async function paymentsOpen(): Promise<boolean> {
  const pool = createPool(databaseUrl());
  try {
    return await availableBudget(pool, client.network.networkId) >= atoms(1);
  } finally {
    await pool.end();
  }
}
/** The operator's step, run only when a person decides to: lets the servers on this database spend this much on payment fees. */
export async function allowPayments(xlm: number): Promise<void> {
  if (!(xlm > 0 && xlm <= 100)) throw new Error("between 0 and 100 test XLM");
  const pool = createPool(databaseUrl());
  try {
    await creditBudget(pool, client.network.networkId, atoms(xlm), "try-friends-fees");
    console.log(`payments may now spend ${units(await availableBudget(pool, client.network.networkId))} test XLM of fees in ${DB_NAME}`);
  } finally {
    await pool.end();
  }
}

/** One transaction of the bank's, sent once per label. */
async function bankTx(state: State, label: string, operation: () => Promise<xdr.Operation>, contract: boolean): Promise<string> {
  if (state.txs[label]?.status === "FAILED") delete state.txs[label];
  if (!state.txs[label]) await underCeiling();
  const bank = ownKey("bank");
  const rpcServer = await server();
  const facts = await journalOf(state).journal(label, async () => {
    const built = new TransactionBuilder(await rpcServer.getAccount(bank.publicKey()), { fee: "1000000", networkPassphrase: client.network.passphrase })
      .addOperation(await operation()).setTimeout(90).build();
    const tx = contract ? await rpcServer.prepareTransaction(built) as Transaction : built;
    tx.sign(bank);
    return tx;
  });
  if (facts.status !== "SUCCESS") throw new Error(`${label} ${facts.hash}: ${facts.status} ${facts.contractErrors}`);
  return facts.hash;
}

/** Test USDC bought on the testnet exchange until the bank holds this much. */
async function bankHolds(state: State, label: string, amount: bigint): Promise<void> {
  const bank = ownKey("bank");
  await funded(bank);
  await bankTx(state, "bank:trustline", async () => Operation.changeTrust({ asset: USDC_ASSET }), false);
  const need = amount - await balanceOf(USDC.contract, bank.publicKey());
  if (need <= 0n) return;
  await bankTx(state, label, async () => {
    const found = await (await fetch(`https://horizon-testnet.stellar.org/paths/strict-receive?source_assets=native&destination_asset_type=credit_alphanum4&destination_asset_code=USDC&destination_asset_issuer=${USDC_ASSET.getIssuer()}&destination_amount=${units(need)}`)).json() as
      { _embedded: { records: { source_amount: string; path: { asset_type: string; asset_code?: string; asset_issuer?: string }[] }[] } };
    const best = found._embedded.records.sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
    if (!best) throw new Error("no path from testnet XLM to test USDC just now");
    if (Number(best.source_amount) > Number(units(need))) throw new Error(`test USDC costs ${best.source_amount} XLM for ${units(need)}: not a sane price`);
    return Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(), sendMax: (Number(best.source_amount) * 1.05).toFixed(7), destination: bank.publicKey(), destAsset: USDC_ASSET,
      destAmount: units(need), path: best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code!, p.asset_issuer!))),
    });
  }, false);
}

export async function bankGives(state: State, label: string, asset: "USDC" | "XLM", to: string, amount: bigint): Promise<string> {
  if (state.txs[label]?.status === "SUCCESS") return state.txs[label].hash;
  if (asset === "USDC") await bankHolds(state, `${label}:buy`, amount);
  return bankTx(state, label, async () => Operation.invokeContractFunction({
    contract: asset === "USDC" ? USDC.contract : XLM.contract, function: "transfer",
    args: [Address.fromString(ownKey("bank").publicKey()).toScVal(), Address.fromString(to).toScVal(), nativeToScVal(amount, { type: "i128" })],
  }), true);
}

export async function contact(from: Actor, to: Actor): Promise<void> {
  const { person } = await from.post("/v1/people/requests", { personId: to.friend.userId });
  if (person.relation === "REQUESTED") await to.post(`/v1/people/requests/${person.requestId}/accept`);
}

export async function friends(state: State): Promise<Record<Name, Actor>> {
  const actors = {} as Record<Name, Actor>;
  for (const name of NAMES) {
    let friend = state.friends[name];
    if (!friend) {
      friend = state.friends[name] = await Actor.register(PEOPLE[name].display);
      saveState(state);
    }
    const actor = actors[name] = new Actor(friend, state);
    if (!friend.username) {
      const me = await actor.get("/v1/me");
      if (me.username) friend.username = me.username;
      else {
        for (const username of PEOPLE[name].usernames) {
          if ((await actor.get(`/v1/usernames/${username}`)).status !== "AVAILABLE") continue;
          friend.username = (await actor.post("/v1/me/username", { username })).username;
          break;
        }
        if (!friend.username) throw new Error(`no username free for ${name}`);
      }
      saveState(state);
    }
    if (!friend.account) {
      friend.account = await actor.account();
      saveState(state);
    }
    console.log(`${PEOPLE[name].display} @${friend.username} ${friend.account}`);
  }
  return actors;
}

/** The group's asset contracts, the rules signed by everyone listed, and in effect. */
export async function setUpVault(actor: Actor, base: string, founderIds: string[]): Promise<Body> {
  let view = await actor.get(base);
  for (let i = 0; i < 20 && view.status !== "READY"; i++) {
    view = await actor.post(base, { mode: "USDC_ONLY", founderIds });
    if (view.status !== "READY") await new Promise((r) => setTimeout(r, 3000));
  }
  if (view.status !== "READY") throw new Error(`the group's contracts are ${view.status}; run again`);
  return view;
}

export async function deposit(actor: Actor, label: string, base: string, amounts: { usdc: bigint; xlm: bigint }): Promise<void> {
  if (amounts.usdc > 0n && amounts.xlm > 0n) {
    const query = { maxUsdcAtoms: String(amounts.usdc), maxXlmAtoms: String(amounts.xlm) };
    if (actor.pending(label)) return void await actor.signed(label, `${base}/deposits`);
    const preview = await actor.get(`${base}/deposit-preview?${new URLSearchParams(query)}`);
    await actor.signed(label, `${base}/deposits`, { kind: "BOTH", ...query, minSharesAtoms: preview.sharesAtoms });
    return;
  }
  const [asset, amount] = amounts.usdc > 0n ? ["USDC", amounts.usdc] as const : ["XLM", amounts.xlm] as const;
  if (actor.pending(label)) return void await actor.signed(label, `${base}/deposits`);
  const preview = await actor.get(`${base}/deposit-preview?asset=${asset}&amountAtoms=${amount}`);
  await actor.signed(label, `${base}/deposits`, { kind: "ONE", asset, amountAtoms: String(amount), minSharesAtoms: preview.sharesAtoms, allowPriced: false });
}

const CHAT: [Name, string][] = [
  ["maya", "Goa trip group is up! I'm a test friend on testnet, like Arjun and Lina, so none of this is real money."],
  ["arjun", "Finally. 14th to 18th still good for everyone?"],
  ["lina", "Good for me. I'd rather not take the red-eye though."],
  ["maya", "Morning flight it is. I found a place in Assagao, three rooms and a small pool."],
  ["arjun", "How much for the four nights?"],
  ["maya", "Around 120 in test USDC. Let's all put money in the group first and settle from there."],
  ["lina", "Signed the rules. Putting mine in now."],
  ["arjun", "Mine's in too."],
  ["maya", "Great. I put in the most since I'm booking the house."],
  ["lina", "Can we do one day of just beach and nothing else?"],
  ["arjun", "Yes, as long as there's a seafood place nearby."],
  ["maya", "Deal. If anyone else joins, I'll propose new rules so they can put money in too."],
];

export async function setup(): Promise<void> {
  const state = loadState();
  for (const name of ["sponsor", "relayer", "bank"] as const) await funded(ownKey(name));
  const actors = await friends(state);
  const { maya, arjun, lina } = actors;
  await contact(maya, arjun);
  await contact(maya, lina);
  await contact(arjun, lina);

  for (const name of NAMES) {
    const account = state.friends[name]!.account;
    if (!state.done[`deposit:goa:${name}`]) await bankGives(state, `start:usdc:${name}`, "USDC", account, atoms(START[name].usdc * SCALE));
    await bankGives(state, `start:xlm:${name}`, "XLM", account, atoms(START[name].xlm));
  }
  // Kept for top-ups and for groups the owner makes.
  if (!state.done["reserve"]) {
    await bankHolds(state, "bank:reserve", atoms(50 * SCALE));
    state.done.reserve = "held";
    saveState(state);
  }

  if (!state.groupId) {
    // A group made by a run that stopped before writing it down is found again by its name.
    const mine = (await maya.get("/v1/groups")).groups.find((g: Body) => g.name === "Goa trip");
    state.groupId = mine?.id ?? (await maya.post("/v1/groups", { name: "Goa trip" }, idFor(`group/${state.friends.maya!.userId}/goa`))).id;
    saveState(state);
  }
  const group = `/v1/groups/${state.groupId}`;
  const base = `${group}/asset-vault`;
  for (const other of [arjun, lina]) {
    const members = (await maya.get(group)).members as Body[];
    if (members.some((m) => m.userId === other.friend.userId)) continue;
    const { invitationId } = await maya.post(`${group}/invitations`, { personId: other.friend.userId });
    await other.post(`/v1/group-invitations/${invitationId}/accept`);
  }
  await maya.say(`${group}/messages`, "goa:0", CHAT[0]![1]);
  await arjun.say(`${group}/messages`, "goa:1", CHAT[1]![1]);
  await lina.say(`${group}/messages`, "goa:2", CHAT[2]![1]);
  await maya.say(`${group}/messages`, "goa:3", CHAT[3]![1]);

  await setUpVault(maya, base, NAMES.map((n) => state.friends[n]!.userId));
  let terms = await maya.get(`${base}/terms`);
  if (!terms.active) {
    if (!terms.proposal) {
      await maya.signed("goa:propose", `${base}/terms`, {
        memberIds: NAMES.map((n) => state.friends[n]!.userId), limits: {}, pools: [], periodSeconds: 86_400, approvalDays: 14, expiresDays: 365,
      });
      terms = await maya.get(`${base}/terms`);
    }
    const hash: string = terms.proposal.hash;
    for (const name of NAMES) {
      const signed = terms.proposal.members.find((m: Body) => m.userId === state.friends[name]!.userId)?.approved;
      if (!signed) await actors[name].signed(`goa:approve:${name}`, `${base}/terms/${hash}/approval`);
    }
    const activation = await maya.post(`${base}/terms/${hash}/activation`);
    console.log(`  goa:activate: ${activation.transaction.finality} ${activation.transaction.txHash}`);
    if (activation.transaction.finality !== "CONFIRMED") throw new Error("activation has no answer yet; run again");
    state.done["goa:activate"] = activation.transaction.txHash;
    saveState(state);
  }
  await arjun.say(`${group}/messages`, "goa:4", CHAT[4]![1]);
  await maya.say(`${group}/messages`, "goa:5", CHAT[5]![1]);
  await lina.say(`${group}/messages`, "goa:6", CHAT[6]![1]);
  for (const name of NAMES) {
    if (state.done[`deposit:goa:${name}`]) continue;
    await deposit(actors[name], `deposit:goa:${name}`, base, { usdc: atoms(DEPOSITS[name] * SCALE), xlm: 0n });
  }
  await arjun.say(`${group}/messages`, "goa:7", CHAT[7]![1]);

  // A payment between friends, then a request that is paid, then one left open. Their receipts are in their own chats.
  const request = async (from: Actor, to: Actor, label: string, amount: number, note: string) => {
    if (!state.done[label]) {
      const made = await from.post(`/v1/people/contacts/${to.friend.userId}/payment-requests`,
        { assetId: USDC.id, amountAtoms: String(atoms(amount * SCALE)), note }, idFor(`request/${from.friend.userId}/${label}`));
      state.done[label] = made.id;
      saveState(state);
    }
    return state.done[label]!;
  };
  const scooter = await request(maya, lina, "request:scooter", 4, "Scooter rental deposit");
  await request(lina, arjun, "request:sunscreen", 2, "Sunscreen and snacks");
  if (await paymentsOpen()) {
    await arjun.pay("arjun-pays-maya-cab", state.friends.maya!.userId, "USDC", atoms(8 * SCALE));
    const chatId = ((await arjun.get("/v1/people")).chats as Body[]).find((c) => c.person.userId === maya.friend.userId)!.chatId as string;
    await arjun.say(`/v1/chats/${chatId}/messages`, "cab", "That was the airport cab. 🚕");
    await arjun.say(`${group}/messages`, "cab-sent", "Maya, sent you the airport cab separately.");
    if (!state.done["lina-pays-scooter"]) {
      const current = await lina.get(`/v1/payment-requests/${scooter}`);
      const intentId = current.intentId ?? (await lina.post(`/v1/payment-requests/${scooter}/pay`,
        { source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: "40000000" }, idFor("request/lina-pays-scooter"))).intentId;
      const end = await lina.finishPayment(intentId);
      console.log(`  lina-pays-scooter: ${end.state} ${end.txHash}`);
      if (end.state !== "CONFIRMED") throw new Error(`the request's payment is ${end.state}`);
      state.done["lina-pays-scooter"] = end.txHash;
      saveState(state);
    }
  } else console.log("payments are not switched on for this database: no payment between friends (see allow-payments)");

  await maya.say(`${group}/messages`, "goa:8", CHAT[8]![1]);
  await lina.say(`${group}/messages`, "goa:9", CHAT[9]![1]);
  await arjun.say(`${group}/messages`, "goa:10", CHAT[10]![1]);
  await maya.say(`${group}/messages`, "goa:11", CHAT[11]![1]);

  for (const actor of [maya, arjun, lina]) {
    const owner = await findOwner(actor);
    if (owner.relation !== "NONE" || state.done[`asked:${actor.friend.userId}`]) continue;
    await actor.post("/v1/people/requests", { personId: owner.userId }, idFor(`ask-owner/${actor.friend.userId}`));
    state.done[`asked:${actor.friend.userId}`] = new Date().toISOString();
    saveState(state);
  }
  console.log(`set up. test XLM used so far: ${(await xlmUsed()).toFixed(1)}`);
  await report(state);
}

/** The friends without a group or test dollars of their own: they ask to be your contacts, and the watcher does the rest. */
export async function meet(): Promise<void> {
  const state = loadState();
  for (const name of ["sponsor", "relayer", "bank"] as const) await funded(ownKey(name));
  const actors = await friends(state);
  for (const actor of [actors.maya, actors.arjun, actors.lina]) {
    const owner = await findOwner(actor);
    if (owner.relation !== "NONE" || state.done[`asked:${actor.friend.userId}`]) continue;
    await actor.post("/v1/people/requests", { personId: owner.userId }, idFor(`ask-owner/${actor.friend.userId}`));
    state.done[`asked:${actor.friend.userId}`] = new Date().toISOString();
    saveState(state);
  }
}

export async function findOwner(actor: Actor): Promise<{ userId: string; relation: string; chatId: string | null; requestId: string | null }> {
  try {
    return (await actor.get(`/v1/people/find?username=${encodeURIComponent(OWNER)}`)).person;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw new Error(`there is no member @${OWNER}`);
    throw error;
  }
}

/** What the ledger says now. */
export async function report(state: State = loadState()): Promise<void> {
  const pool = createPool(databaseUrl());
  try {
    const vault = (await pool.query<{ mandate: string; authority: string; vault: string }>(
      "SELECT mandate, authority, vault FROM asset_groups WHERE group_id = $1", [state.groupId])).rows[0];
    console.log(`group "Goa trip" ${state.groupId}`);
    if (vault) {
      console.log(`  mandate   ${vault.mandate}\n  authority ${vault.authority}\n  vault     ${vault.vault}`);
      console.log(`  vault holds ${units(await balanceOf(USDC.contract, vault.vault))} USDC and ${units(await balanceOf(XLM.contract, vault.vault))} XLM`);
    }
    for (const name of NAMES) {
      const f = state.friends[name];
      if (!f?.account) continue;
      console.log(`  @${f.username} ${f.account}: ${units(await balanceOf(USDC.contract, f.account))} USDC, ${units(await balanceOf(XLM.contract, f.account))} XLM outside the group`);
    }
    const bank = ownKey("bank").publicKey();
    console.log(`  bank ${bank}: ${units(await balanceOf(USDC.contract, bank).catch(() => 0n))} USDC`);
    console.log(`  test XLM used: ${(await xlmUsed()).toFixed(1)}`);
    for (const [label, hash] of Object.entries(state.done)) if (/^[0-9a-f]{64}$/.test(hash)) console.log(`  ${label} ${hash}`);
    for (const t of Object.values(state.txs)) console.log(`  ${t.label} ${t.status} ${t.hash}`);
  } finally {
    await pool.end();
  }
}
