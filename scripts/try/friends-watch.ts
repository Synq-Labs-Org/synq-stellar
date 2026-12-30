/**
 * Part two: the friends answer the owner a few seconds after they act. Only the owner is answered; each thing is done
 * once; money is bounded by friends-rules.ts and the XLM ceiling. Replies are fixed lines.
 */
import { createPool } from "../../packages/ledger/src/index.ts";
import { USDC, XLM } from "../../packages/registry/src/index.ts";
import { BLEND_POOL } from "../../plugins/blend/src/pins.ts";
import { Actor, idFor, type Body } from "./friends-client.ts";
import { databaseUrl, loadState, MAIN, NAMES, PEOPLE, saveState, SCALE, type Name } from "./friends-env.ts";
import { atoms, giftDue, MOST_OWNER_GROUPS, paidToday, payDecision, refusal, SMALL_DEPOSIT, units, type Coin } from "./friends-rules.ts";
import { balanceOf, bankGives, deposit, findOwner, paymentsOpen } from "./friends-setup.ts";

const HELLO: Record<Name, string> = {
  maya: "Hi! I'm Maya, a test friend on testnet. I'll invite you to our Goa trip group now.",
  arjun: "Hey! Arjun here, a test friend. Send me a request for up to 5 test USDC or XLM and I'll pay it.",
  lina: "Hi, Lina here, a test friend. Make a group and invite us, and we'll join.",
};
const SLOW_MS = 15_000;
const APP_STARTS_MS = 90_000;

export interface Watcher { tick: () => Promise<void>; close: () => Promise<void> }

export async function watcher(log: (line: string) => void = console.log): Promise<Watcher> {
  const state = loadState();
  // Without a shared group (`meet`) the friends only answer: they give nothing, and join the groups they are invited to.
  if (NAMES.some((n) => !state.friends[n]?.account)) throw new Error("run setup or meet first");
  const actors = Object.fromEntries(NAMES.map((n) => [n, new Actor(state.friends[n]!, state)])) as Record<Name, Actor>;
  const { maya } = actors;
  const owner = (await findOwner(maya)).userId;
  const app = await import(`${MAIN}/scripts/try/common.ts`) as typeof import("./common.ts");
  const safe = { agent: app.key("agent").publicKey(), pool: BLEND_POOL.address };
  // Only ever read: whether the owner has an account yet.
  const pool = createPool(databaseUrl());
  pool.on("error", () => {});
  const ownerAccount = async () => (await pool.query<{ a: string | null }>("SELECT smart_account AS a FROM users WHERE id = $1", [owner])).rows[0]?.a ?? null;
  const once = (label: string) => !state.done[label];
  const did = (label: string, value = new Date().toISOString()) => {
    state.done[label] = value;
    saveState(state);
    log(`done: ${label}`);
  };
  const failures = new Map<string, number>();
  const allSigned = new Map<string, number>();
  /** One thing failing neither stops the others nor is retried at once. */
  async function attempt(label: string, run: () => Promise<unknown>): Promise<void> {
    if ((failures.get(label) ?? 0) > Date.now()) return;
    try {
      await run();
      failures.delete(label);
    } catch (error) {
      failures.set(label, Date.now() + 30_000);
      log(`${label}: ${(error as Error).message}`);
    }
  }

  async function people(name: Name): Promise<void> {
    const actor = actors[name];
    const seen = await actor.get("/v1/people");
    for (const r of seen.incoming as Body[]) {
      if (r.person.userId === owner) await actor.post(`/v1/people/requests/${r.requestId}/accept`);
    }
    const chat = (seen.chats as Body[]).find((c) => c.person.userId === owner && c.open);
    const isContact = (seen.contacts as Body[]).some((p) => p.userId === owner);
    if (chat && isContact) await actor.say(`/v1/chats/${chat.chatId}/messages`, `hello:${name}`, name === "maya" && !state.groupId ? "Hi! I'm Maya, a test friend on testnet. Make a group, invite me, and I'll join." : HELLO[name]);
    for (const i of seen.invitations as Body[]) {
      if (i.person.userId !== owner) continue;
      await actor.post(`/v1/group-invitations/${i.invitationId}/accept`);
      did(`joined:${name}:${i.groupId}`);
      await actor.say(`/v1/groups/${i.groupId}/messages`, `joined:${i.groupId}`, `${PEOPLE[name].display.split(" ")[0]} here, I'm in.`);
    }
    if (name !== "maya" || !isContact || !state.groupId) return;
    const goa = `/v1/groups/${state.groupId}`;
    const members = (await maya.get(goa)).members as Body[];
    if (!members.some((m) => m.userId === owner) && once("invited-owner") && !(seen.sentInvitations as Body[]).some((i) => i.person.userId === owner && i.groupId === state.groupId)) {
      await maya.post(`${goa}/invitations`, { personId: owner }, idFor(`invite-owner/${state.groupId}`));
      did("invited-owner");
    }
    const account = await ownerAccount();
    if (chat && account && giftDue({ hasAccount: true, isContact }, !!state.done["gift:complete"])) {
      const [usdc, xlm] = [atoms(20 * SCALE), atoms(10 * SCALE)];
      const said = `${units(usdc)} test USDC and ${units(xlm)} test XLM so you can put money in`;
      // Once a part has gone one way it is finished that way, whatever changes in between.
      const viaBank = !!(state.txs["gift:usdc"] ?? state.pending["gift:usdc"]) || (!state.done["gift:usdc"] && !await paymentsOpen());
      if (viaBank) {
        await bankGives(state, "gift:usdc", "USDC", account, usdc);
        await bankGives(state, "gift:xlm", "XLM", account, xlm);
        await maya.say(`/v1/chats/${chat.chatId}/messages`, "gift", `I had our test wallet send you ${said}.`);
      } else {
        await maya.pay("gift:usdc", owner, "USDC", usdc);
        await maya.pay("gift:xlm", owner, "XLM", xlm);
        await maya.say(`/v1/chats/${chat.chatId}/messages`, "gift", `Sent you ${said} and pay people.`);
      }
      did("gift:complete");
    }
    if (chat && state.done["gift:complete"] && once("request:owner-ferry") && await paymentsOpen()) {
      const made = await maya.post(`/v1/people/contacts/${owner}/payment-requests`,
        { assetId: USDC.id, amountAtoms: String(atoms(3 * SCALE)), note: "Ferry tickets (try paying this)" }, idFor("request/owner-ferry"));
      did("request:owner-ferry", made.id);
    }
  }

  /** A friend whose own money is too little for a small deposit is topped up by the bank first. */
  async function topUp(name: Name, label: string, asset: Coin, need: bigint): Promise<void> {
    const account = state.friends[name]!.account;
    const held = await balanceOf(asset === "USDC" ? USDC.contract : XLM.contract, account);
    if (held < need || state.pending[label]) await bankGives(state, label, asset, account, need);
  }

  async function group(id: string, goa: boolean, members: Body[]): Promise<void> {
    const path = `/v1/groups/${id}`;
    const base = `${path}/asset-vault`;
    const friends = NAMES.filter((n) => members.some((m) => m.userId === state.friends[n]!.userId));
    const first = actors[friends[0]!];
    const view = await first.get(base);
    if (view.status !== "READY") return;
    let terms = await first.get(`${base}/terms`);
    const active = terms.active;

    // Someone invited later is not a founder: new rules add them, once the first are in force.
    if (goa && active && await ownerAccount() && !active.members.some((m: Body) => m.userId === owner)
      && !terms.proposal?.members.some((m: Body) => m.userId === owner) && once(`add-owner:${active.version}`)) {
      await maya.signed(`add-owner-call:${active.version}`, `${base}/terms`, {
        memberIds: [...active.members.map((m: Body) => m.userId as string), owner],
        // Only the coins the group holds may be named.
        limits: Object.fromEntries((view.assets as Body[]).map((a) => [a.asset, active.limits[a.asset as Coin]])),
        pools: active.pools.map((p: Body) => ({ pool: p.pool, asset: p.asset, maxExposureBps: p.maxExposureBps })),
        periodSeconds: active.periodSeconds, approvalDays: 14, expiresDays: 365,
      });
      did(`add-owner:${active.version}`);
      await maya.say(`${path}/messages`, `add-owner:${active.version}`, "I've proposed new rules that add you. Open Decisions and sign them, then you can put money in.");
      terms = await first.get(`${base}/terms`);
    }

    const proposal = terms.proposal;
    if (proposal && Date.parse(proposal.approvalDeadline) > Date.now()) {
      let declined: string | null = null;
      for (const name of friends) {
        const account = state.friends[name]!.account;
        const mine = proposal.members.find((m: Body) => m.address === account);
        if (mine?.approved) continue;
        const why = refusal(proposal, account, { ...safe, now: Date.now() });
        if (why) declined ??= why;
        else await actors[name].signed(`approve:${proposal.hash}:${name}`, `${base}/terms/${proposal.hash}/approval`);
      }
      if (declined) await first.say(`${path}/messages`, `declined:${proposal.hash}`, `I'm not signing version ${proposal.version} of the rules: ${declined}.`);
      else {
        const now = (await first.get(`${base}/terms`)).proposal;
        const signed = now?.hash === proposal.hash && now.members.every((m: Body) => m.approved);
        // In a group of your own, the app of whoever signed last starts the rules; a friend does it only if nothing has.
        const since = goa || !signed ? 0 : allSigned.get(proposal.hash) ?? allSigned.set(proposal.hash, Date.now()).get(proposal.hash)!;
        if (signed && Date.now() - since >= APP_STARTS_MS && once(`activated:${proposal.hash}`)) {
          const activation = await first.post(`${base}/terms/${proposal.hash}/activation`);
          if (activation.transaction.finality !== "CONFIRMED") throw new Error(`activation is ${activation.transaction.finality}`);
          did(`activated:${proposal.hash}`, activation.transaction.txHash);
          await first.say(`${path}/messages`, `activated:${proposal.hash}`, `Version ${proposal.version} of the rules is in effect.`);
        }
      }
    }

    if (goa || !active || active.paused) return;
    const counted = new Set(Object.keys(state.done).filter((k) => k.startsWith("deposit:own:")).map((k) => k.split(":")[2]));
    if (!counted.has(id) && counted.size >= MOST_OWNER_GROUPS) return;
    const small = SMALL_DEPOSIT[view.mode as keyof typeof SMALL_DEPOSIT];
    for (const name of friends) {
      const label = `deposit:own:${id}:${name}`;
      const account = state.friends[name]!.account;
      if (!once(label) || !active.members.some((m: Body) => m.address === account) || refusal(active, account, { ...safe, now: Date.now() })) continue;
      if (small.usdc) await topUp(name, `topup:${id}:${name}:usdc`, "USDC", small.usdc);
      if (small.xlm) await topUp(name, `topup:${id}:${name}:xlm`, "XLM", small.xlm);
      await deposit(actors[name], label, base, small);
      await actors[name].say(`${path}/messages`, `deposit:${id}`, "I've put a bit in.");
    }
  }

  async function groups(): Promise<void> {
    const found = new Map<string, Actor>();
    for (const name of NAMES) for (const g of (await actors[name].get("/v1/groups")).groups as Body[]) found.set(g.id, actors[name]);
    for (const [id, actor] of found) {
      const members = (await actor.get(`/v1/groups/${id}`)).members as Body[];
      const goa = id === state.groupId;
      // The shared group once the owner is in it, or one the owner made and invited friends to. Nothing else is touched,
      // and until then the ledger is not read at all.
      if (!members.some((m) => m.userId === owner && (goa || m.role === "CREATOR"))) continue;
      await attempt(`group ${id}`, () => group(id, goa, members));
    }
  }

  async function requests(name: Name): Promise<void> {
    const actor = actors[name];
    const list = (await actor.get("/v1/payment-requests")).requests as Body[];
    for (const r of list) {
      if (r.direction !== "INCOMING" || r.personId !== owner) continue;
      const key = `paid-request:${r.id}`;
      const started = state.done[`paying:${r.id}`];
      if (state.done[key]) continue;
      const asset: Coin | null = r.assetId === USDC.id ? "USDC" : r.assetId === XLM.id ? "XLM" : null;
      const chat = ((await actor.get("/v1/people")).chats as Body[]).find((c) => c.person.userId === owner);
      const reply = (text: string, part = "answer") => (chat?.open ? actor.say(`/v1/chats/${chat.chatId}/messages`, `request:${r.id}:${part}`, text) : Promise.resolve());
      let intentId: string | undefined = started;
      if (!intentId && r.state === "open" && !await paymentsOpen()) {
        await reply("I can't pay yet: payments aren't switched on for this app.", "waiting");
        continue;
      }
      if (!intentId) {
        const decision = payDecision({ asset, amountAtoms: r.amountAtoms, fromOwner: true, open: r.state === "open", seen: false }, state.paid, Date.now());
        if (decision === "IGNORE") continue;
        if (decision !== "PAY") {
          await reply(decision === "TOO_MUCH" ? "That's more than I can send. I pay up to 5 test USDC or XLM a request."
            : decision === "DAY_FULL" ? "We've reached what we can send today. Ask again tomorrow." : "I can only send test USDC or XLM.");
          did(key, decision);
          continue;
        }
        const fee = atoms(5);
        await topUp(name, `topup:request:${r.id}:xlm`, "XLM", asset === "XLM" ? BigInt(r.amountAtoms) + fee : fee);
        if (asset === "USDC") await topUp(name, `topup:request:${r.id}:usdc`, "USDC", BigInt(r.amountAtoms));
        // Counted before it is sent, so a payment without an answer is never counted as room.
        const paid = paidToday(state.paid, Date.now());
        paid[asset!] = String(BigInt(paid[asset!]) + BigInt(r.amountAtoms));
        state.paid = paid;
        intentId = r.intentId ?? (await actor.post(`/v1/payment-requests/${r.id}/pay`,
          { source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: "40000000" }, idFor(`pay-request/${r.id}`))).intentId as string;
        state.done[`paying:${r.id}`] = intentId!;
        saveState(state);
      }
      const end = await actor.finishPayment(intentId!);
      if (end.state === "CONFIRMED") {
        did(key, end.txHash ?? "paid");
        await reply("Paid. 👍");
      } else if (end.closed) did(key, end.state);
    }
  }

  let slowAt = 0;
  return {
    async tick() {
      for (const name of NAMES) {
        await attempt(`people ${name}`, () => people(name));
        await attempt(`requests ${name}`, () => requests(name));
      }
      // Rules are read from the ledger, so groups are looked at less often.
      if (Date.now() >= slowAt) {
        slowAt = Date.now() + SLOW_MS;
        await attempt("groups", groups);
      }
    },
    close: () => pool.end(),
  };
}

export async function watch(): Promise<void> {
  const w = await watcher((line) => console.log(`${new Date().toISOString()} ${line}`));
  console.log("watching");
  for (;;) {
    await w.tick();
    await new Promise((r) => setTimeout(r, 5000));
  }
}
