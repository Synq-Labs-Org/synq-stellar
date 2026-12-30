/**
 * TESTNET only. The asset group routes of the real server, driven by passkey smart accounts, with one explicit step for
 * each of these rows of docs/TEST_MATRIX.csv:
 *   P24-T01  a group that holds XLM takes XLM and refuses USDC
 *   P24-T02  a group that holds USDC takes USDC, refuses XLM, and two members leave each with only their own signature
 *   P24-T03  what a two-coin deposit is shown to take and mint is what it takes and mints; nothing is swapped
 *   P25-T04  a member whose account holds no XLM and no USDC asks for a payout and receives it, paying no fee
 *   P25-T05  the same member, holding nothing, revokes the agent, pauses and removes a passkey; the revoked agent is refused
 *   P24-T05  a group of the earlier USDC vault kind, made and paid into first, is unchanged after the new groups have run,
 *            is left through its own route, and each kind's calls follow its recorded version and code hash
 * and for what the group's pages offer on top of them:
 *   thrown-away  a member throws away the first rules proposed; the group then agrees on others, and those cannot be
 *   way-out      the agent lends, the pool's state is read, one member leaves without the pool's part, the last with all
 * The contracts alone are shown by asset-group.ts with plain keys. The passkeys are the software authenticator, so they
 * are labelled EMULATOR.
 *
 * Dry run (the default) reads testnet, sends nothing and writes nothing:
 *   node scripts/live/asset-groups-server.ts
 * Sending needs a database of its own, both switches and a ceiling on fees:
 *   set -a; . <main>/.secrets/signed-bytes.env; set +a
 *   SYNC_SEND_TESTNET=1 SYNC_KEY_SOURCE=<main>/.secrets/live LIVE_DATABASE_URL=postgres://../sync_live_asset_routes \
 *     node scripts/live/asset-groups-server.ts --send --max-xlm <n>
 * The funder gives the members 8 USDC and 7 XLM, which end in their own accounts.
 * Rerun the same command after any failure: a transaction without an answer is looked up by its hash first and nothing
 * new is sent until it is settled. State, with the test passkeys, is in .secrets/asset-groups-server/.
 * The sponsor's per-call fee limits are the server's own; SPONSOR_LIMITS raises them, the variable main.ts reads.
 */
import { createHash, createPrivateKey } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Address, Keypair, nativeToScVal, Operation, rpc, TransactionBuilder, xdr } from "../../packages/identity/test/sdk.ts";
import { SoftwareAuthenticator } from "../../packages/identity/test/software-authenticator.ts";
import {
  createChainClient, createPipeline, keypairEnvelopeSigner, readBalances, readContract, readContractIdentity, type ChainClient, type EnvelopeSigner,
} from "../../packages/chain-stellar/src/index.ts";
import { configured, createExecutionStore, createPool, GROUP_WASM_PINS, migrate, prepareSignedBytes, type Pool } from "../../packages/ledger/src/index.ts";
import { USDC, XLM } from "../../packages/registry/src/index.ts";
import { createAssetAgent, rulesPlanner } from "../../packages/asset-agent/src/index.ts";
import { chainReads, createAssetKeeper, findGroup } from "../../packages/asset-groups/src/index.ts";
import { Refusal } from "../../packages/domain/src/index.ts";
import { BLEND_POOL } from "../../plugins/blend/src/pins.ts";
import { STELLAR } from "../../plugins/cctp/src/index.ts";
import { assetGroupOptions } from "../../apps/api/src/asset-groups.ts";
import { composePorts, DEFAULT_LIMITS, type ComposeOptions } from "../../apps/api/src/compose.ts";
import { buildServer } from "../../apps/api/src/server.ts";
import { addPasskey, httpClient, ORIGIN, signInRequest, signUp, type Http } from "../../tests/integration/identity-api/support.ts";
import { joinGroupAsContact } from "../lib/join-group.ts";
import { sendingCeiling } from "./asset-group.ts";
import { createJournal, type JournalState } from "./journal.ts";

const ROOT = new URL("../../", import.meta.url);
const RPC = "https://soroban-testnet.stellar.org";
const UNIT = 10_000_000n;
/** What a member puts into the two-coin group. A first deposit must be at least 1 of each asset. */
const BOTH = { usdc: UNIT, xlm: 2n * UNIT } as const;
const NAMES = ["alice", "bob", "carol"] as const;
type Name = (typeof NAMES)[number];

interface StoredMember { userId: string; passkey: string; privateJwk: Record<string, unknown>; counter?: number; account: string }
export interface LiveState extends JournalState {
  members: Partial<Record<Name, StoredMember>>;
  groups: Record<string, string>;
  /** Hash of each signed step, by label. */
  done: Record<string, string>;
  /** What was seen for each matrix row. */
  rows: Record<string, string[]>;
  /** The second and third passkey of the member who removes one. */
  passkeys: { recovery?: string; replacement?: string };
  /** What the group of the earlier kind looked like before any other group existed. */
  oldBefore?: string;
  /** Fee bids of everything signed so far, in stroops: what the ceiling is held against. */
  committed: string;
}
export const emptyState = (): LiveState => ({ pending: {}, txs: {}, members: {}, groups: {}, done: {}, rows: {}, passkeys: {}, committed: "0" });

/** Signs nothing that would take the fee bids past the ceiling. Counted and saved before the signature exists. */
export function cappedSigner(inner: EnvelopeSigner, state: LiveState, save: () => void, maxStroops: bigint): EnvelopeSigner {
  return {
    publicKey: inner.publicKey,
    async signEnvelope(txXdr, passphrase) {
      const fee = BigInt((TransactionBuilder.fromXdr(txXdr, passphrase) as { fee: string }).fee);
      const next = BigInt(state.committed) + fee;
      if (next > maxStroops) throw new Error(`not signed: a fee of ${fee} would pass the ceiling of ${maxStroops} stroops`);
      state.committed = String(next);
      save();
      return inner.signEnvelope(txXdr, passphrase);
    },
  };
}

export interface ServerDeps {
  pool: Pool;
  client: ChainClient;
  sponsor: EnvelopeSigner;
  agent: string;
  options: NonNullable<ComposeOptions["assetGroups"]>;
  market?: NonNullable<ComposeOptions["groups"]>["market"];
  /** The code recorded for the earlier vault kind; the released code when left out. */
  pins?: NonNullable<ComposeOptions["groups"]>["pins"];
  poll: { attempts: number; intervalMs: number };
}

/** The server as main.ts composes it, on a local port, with software passkeys accepted. */
export async function serve(d: ServerDeps) {
  const { ports, deployment } = composePorts({
    pool: d.pool, client: d.client, publicOrigin: ORIGIN, sponsor: d.sponsor, allowEmulator: true, poll: d.poll, limits: configured("SPONSOR_LIMITS", DEFAULT_LIMITS),
    groups: { agent: d.agent, ...(d.market ? { market: d.market } : {}), ...(d.pins ? { pins: d.pins } : {}) }, assetGroups: d.options,
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: d.pool, logger: false, ports, ...(deployment ? { deployment } : {}),
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  const http = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
  return { http, close: () => { app.server.closeAllConnections(); return app.close(); } };
}

export interface Live {
  http: Http;
  state: LiveState;
  save: () => void;
  /** Gives `to` this much of a token, once per label. */
  fund: (label: string, token: string, to: string, atoms: bigint) => Promise<void>;
  /** What an address holds of a token, on the ledger. */
  balance: (token: string, holder: string) => Promise<bigint>;
  /** Whether the authority would let the agent open its lease now; simulated, nothing is sent. */
  agentAllowed: (authority: string) => Promise<boolean>;
  /** What the agent's own worker says about the group, planning only. */
  agentOutcome: (groupId: string) => Promise<string>;
  /** Lets the agent work until the group has something in the pool. Left out where no contract runs: those steps are then not shown. */
  lend?: (groupId: string) => Promise<void>;
  /** The code hash the ledger shows at a contract. */
  codeHash: (contract: string) => Promise<string | null>;
  /** The same server on the same database, but with another vault code recorded for the earlier kind. Only asked to prepare. */
  misrecorded: () => Promise<{ http: Http; close: () => Promise<unknown> }>;
  /** The server's own code check of an asset group, as if this hash were recorded for its vault. Reads only. */
  checkRecorded: (groupId: string, vaultWasm?: string) => Promise<string | null>;
  /** The lending pool the USDC group's rules name. */
  pool: string;
  /** One pass of the withdrawal worker. */
  tick: () => Promise<void>;
  sleep: (ms: number) => Promise<unknown>;
  log: (line: string) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are read as they come
type Body = any;
interface Session { cookie: string; userId: string; passkey: string; device: SoftwareAuthenticator }
type Keys = Map<string, { key: ReturnType<typeof createPrivateKey>; counter: number }>;
const keysOf = (d: SoftwareAuthenticator) => (d as unknown as { keys: Keys }).keys;

async function send(live: Live, by: Session, method: "GET" | "POST", path: string, body?: unknown): Promise<Body> {
  const reply = await live.http(by.cookie, method, path, body);
  if (reply.status !== 200) throw new Error(`${method} ${path}: ${reply.status} ${JSON.stringify(reply.body)}`);
  return reply.body;
}

/** Signs what a route prepared and submits it. Anything but a confirmed result stops the run. */
async function sign(live: Live, label: string, by: Session, path: string, body: unknown = {}): Promise<Body> {
  const op = await send(live, by, "POST", path, body);
  const result = await send(live, by, "POST", `/v1/operations/${op.operationId}/signature`, by.device.get(by.passkey, op.signingPayload));
  const { finality, txHash: hash } = result.transaction as { finality: string; txHash: string };
  live.log(`  ${label}: ${finality} ${hash}`);
  if (finality !== "CONFIRMED") throw new Error(`${label} ${hash} is ${finality}: rerun later, it is looked up before anything else is sent`);
  live.state.done[label] = hash;
  live.save();
  return op;
}

/** A new passkey member, or the stored one signed in again. */
async function session(live: Live, name: Name): Promise<Session> {
  const stored = live.state.members[name];
  if (!stored) {
    const member = await signUp(live.http, `${name} (EMULATOR)`);
    live.state.members[name] = {
      userId: member.userId, passkey: member.passkey, account: "",
      privateJwk: keysOf(member.device).get(member.passkey)!.key.export({ format: "jwk" }) as Record<string, unknown>,
    };
    live.save();
    return member;
  }
  const device = new SoftwareAuthenticator(ORIGIN);
  // The server wants a signature counter above the last it saw, also from a sign-in a moment ago.
  stored.counter = Math.max(Math.floor(Date.now() / 1000), (stored.counter ?? 0) + 1000);
  live.save();
  keysOf(device).set(stored.passkey, { key: createPrivateKey({ key: stored.privateJwk, format: "jwk" }), counter: stored.counter });
  const verified = await live.http(null, "POST", "/v1/auth/verify", await signInRequest(live.http, device, stored.passkey));
  if (verified.status !== 200) throw new Error(`sign in ${name}: ${verified.status} ${JSON.stringify(verified.body)}`);
  return { cookie: verified.cookie!, userId: stored.userId, passkey: stored.passkey, device };
}

const ensure = (ok: boolean, what: string) => {
  if (!ok) throw new Error(`not as expected: ${what}`);
};
const ASSET_REFUSED = "ASSET_MISMATCH";

/** The whole walk. A step already done, by the state or by what the server reads on the ledger, is not done again. */
export async function walk(live: Live, tokens: { usdc: string; xlm: string }) {
  const { state, save } = live;
  const members = {} as Record<Name, Session>;
  const account = (name: Name) => state.members[name]!.account;
  const held = async (name: Name) => [await live.balance(tokens.usdc, account(name)), await live.balance(tokens.xlm, account(name))] as const;
  /** One line of evidence for a matrix row, kept in the state and printed once per run. */
  const row = (id: string, line: string) => {
    const lines = (state.rows[id] ??= []);
    if (!lines.includes(line)) lines.push(line);
    save();
    live.log(`  ${id}: ${line}`);
  };

  // Passkey accounts come first: nothing below means anything without them.
  for (const name of NAMES) {
    const member = (members[name] = await session(live, name));
    const deployed = await send(live, member, "POST", "/v1/account/deployment");
    if (!deployed.smartAccount) throw new Error(`${name}: account ${deployed.transaction.finality} ${deployed.transaction.txHash}: rerun later`);
    state.members[name]!.account = deployed.smartAccount;
    save();
    live.log(`  account:${name}: ${deployed.smartAccount}`);
  }
  const { alice } = members;
  let { carol } = members;

  async function group(key: "xlm" | "usdc" | "mixed" | "lent", mode: string, who: Name[], terms: object, proposed?: (base: string, hash: string) => Promise<void>): Promise<string> {
    if (!state.groups[key]) {
      const [first, ...others] = who.map((n) => members[n]) as [Session, ...Session[]];
      const groupId: string = (await send(live, first, "POST", "/v1/groups", { name: `Asset check ${key}` })).id;
      for (const other of others) {
        await joinGroupAsContact((by: Session, url: string, body?: unknown) => send(live, by, "POST", url, body), first, { actor: other, userId: other.userId }, groupId);
      }
      state.groups[key] = groupId;
      save();
    }
    const base = `/v1/groups/${state.groups[key]}/asset-vault`;
    // Whoever opens it: the server sets a daily limit on how many groups one person sets up.
    const opener = members[who[0]!];
    let view = await send(live, opener, "POST", base, { mode });
    for (let i = 0; i < 10 && view.status !== "READY"; i++) {
      await live.sleep(3000);
      view = await send(live, opener, "POST", base, { mode });
    }
    if (view.status !== "READY") throw new Error(`${key}: the contracts are ${view.status}: rerun later`);
    for (const c of view.contracts) live.log(`  ${key} ${c.role}: ${c.address} code ${c.wasmHash}`);

    let now = await send(live, alice, "GET", `${base}/terms`);
    if (!now.active) {
      const propose = async () => {
        if (now.proposal) return;
        await sign(live, `${key}:terms:propose`, opener, `${base}/terms`, {
          memberIds: who.map((n) => members[n].userId), limits: {}, pools: [], periodSeconds: 86_400, approvalDays: 8, expiresDays: 30, ...terms,
        });
        now = await send(live, alice, "GET", `${base}/terms`);
      };
      await propose();
      if (proposed) {
        await proposed(base, now.proposal.hash);
        now = await send(live, alice, "GET", `${base}/terms`);
        await propose();
      }
      const hash: string = now.proposal.hash;
      for (const name of who) {
        const signed = now.proposal.members.find((m: Body) => m.userId === members[name].userId)?.approved;
        if (!signed) await sign(live, `${key}:terms:approve:${name}`, members[name], `${base}/terms/${hash}/approval`);
      }
      const activation = await send(live, alice, "POST", `${base}/terms/${hash}/activation`);
      live.log(`  ${key}:terms:activate: ${activation.transaction.finality} ${activation.transaction.txHash}`);
      if (activation.transaction.finality !== "CONFIRMED") throw new Error("activation has no answer yet: rerun later");
    }
    return base;
  }

  const balancesOf = (base: string, by: Session) => send(live, by, "GET", `${base}/balances`);
  const sharesOf = async (base: string, by: Session) => BigInt((await balancesOf(base, by)).me.sharesAtoms);
  const heldBy = (balances: Body, asset: string) => BigInt(balances.assets.find((a: Body) => a.asset === asset)?.heldAtoms ?? "0");

  /** Funds a member with exactly this much of one coin and deposits all of it. */
  async function depositOne(label: string, base: string, name: Name, asset: "USDC" | "XLM", amount: bigint) {
    if (state.done[label] || (await sharesOf(base, members[name])) > 0n) return;
    await live.fund(`fund:${label}`, asset === "USDC" ? tokens.usdc : tokens.xlm, account(name), amount);
    const preview = await send(live, members[name], "GET", `${base}/deposit-preview?asset=${asset}&amountAtoms=${amount}`);
    await sign(live, label, members[name], `${base}/deposits`, {
      kind: "ONE", asset, amountAtoms: String(amount), minSharesAtoms: preview.sharesAtoms, allowPriced: false,
    });
  }

  /** The other coin is refused by the preview and the deposit, before anything is prepared. */
  async function refuses(base: string, by: Session, asset: "USDC" | "XLM") {
    for (const reply of [
      await live.http(by.cookie, "GET", `${base}/deposit-preview?asset=${asset}&amountAtoms=${UNIT}`),
      await live.http(by.cookie, "POST", `${base}/deposits`, { kind: "ONE", asset, amountAtoms: String(UNIT), minSharesAtoms: "1", allowPriced: false }),
    ]) {
      ensure(reply.status >= 400 && (reply.body as Body).error?.code === ASSET_REFUSED, `${asset} refused, got ${reply.status} ${JSON.stringify(reply.body)}`);
    }
  }

  /** Leaves with everything, signed by that member only. */
  async function leave(label: string, base: string, name: Name, forfeit: object[] = []) {
    const shares = await sharesOf(base, members[name]);
    if (shares > 0n) {
      const op = await sign(live, label, members[name], `${base}/exits`, { sharesAtoms: String(shares), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit });
      // The call goes to the vault recorded for this group, which runs the code recorded for it.
      const vault = (await send(live, members[name], "GET", base)).contracts.find((c: Body) => c.role === "vault");
      ensure(op.invocation.contract === vault.address && (await live.codeHash(vault.address)) === vault.wasmHash, `${label} was built for the recorded vault and code`);
    }
    ensure((await sharesOf(base, members[name])) === 0n, `${name} has left`);
  }

  // ---- P24-T05, first half: a group of the earlier kind, set up and paid into before any new one exists
  const oldPath = () => `/v1/groups/${state.groups.old}`;
  const oldVault = () => `/v1/vaults/${state.groups.old}`;
  /** Everything about that group that running other groups could disturb. */
  async function oldSnapshot(): Promise<Body> {
    const deployment = await send(live, alice, "GET", `${oldPath()}/deployment`);
    const code = await Promise.all(deployment.contracts.map(async (c: Body) => [c.role, c.address, await live.codeHash(c.address)]));
    const { confirmed } = await send(live, alice, "GET", `${oldPath()}/vault`);
    // Without the ledger and time of the read, which move on their own.
    const balances = Object.fromEntries(Object.entries(confirmed as Record<string, string>).filter(([key]) => key !== "ledger" && key !== "observedAt"));
    return {
      code, balances, shares: (await send(live, alice, "GET", `${oldPath()}/vault/shares`)).members,
      vaultUsdc: String(await live.balance(tokens.usdc, deployment.vault)),
      mandates: (await send(live, alice, "GET", `${oldPath()}/mandates`)).mandates.map((m: Body) => [m.id, m.version, m.state]),
      history: (await send(live, alice, "GET", `${oldPath()}/events?limit=500`)).events,
    };
  }
  if (!state.oldBefore) {
    ensure(!state.groups.xlm && !state.groups.usdc && !state.groups.mixed, "the earlier kind of group comes before every new one");
    if (!state.groups.old) {
      const groupId: string = (await send(live, alice, "POST", "/v1/groups", { name: "Asset check earlier" })).id;
      await joinGroupAsContact((by: Session, url: string, body?: unknown) => send(live, by, "POST", url, body), alice, { actor: members.bob, userId: members.bob.userId }, groupId);
      state.groups.old = groupId;
      save();
    }
    let deployment = await send(live, alice, "POST", `${oldPath()}/deployment`);
    for (let i = 0; i < 10 && deployment.status !== "READY"; i++) {
      await live.sleep(3000);
      deployment = await send(live, alice, "POST", `${oldPath()}/deployment`);
    }
    if (deployment.status !== "READY") throw new Error(`old: the contracts are ${deployment.status}: rerun later`);
    const listed = async () => (await send(live, alice, "GET", `${oldPath()}/mandates`)).mandates as Body[];
    let mandate = (await listed())[0];
    if (!mandate) {
      const statement = [
        "objective: income", "horizon: 90 days", "liquidity minimum: 10%", `assets: ${STELLAR.usdc}`, "protocols: blend", "max pool exposure: 50%",
        "max action: 100 USDC", "max turnover: 500 USDC", "turnover period: 1 day", "max cost: 1000 USDC", "borrowing: no",
        "oracle max age: 5 minutes", "oracle max deviation: 1%", "max exit: 7 days",
      ].join("\n");
      for (const name of ["alice", "bob"] as const) {
        await send(live, members[name], "POST", `${oldPath()}/messages`, { text: statement });
        const { preference } = await send(live, members[name], "POST", `${oldPath()}/preferences`);
        await send(live, members[name], "POST", `${oldPath()}/preferences/confirm`, { revision: preference.revision });
      }
      const compiled = await send(live, alice, "POST", `${oldPath()}/mandates`, { approvalWindowSeconds: 3600, durationSeconds: 7 * 86_400 });
      ensure(!!compiled.mandate, `the earlier kind's terms compile: ${JSON.stringify(compiled)}`);
      mandate = compiled.mandate;
    }
    if (mandate.state !== "ACTIVE") {
      const signing = async (label: string, by: Session, what: string) => {
        if (!state.done[label]) await sign(live, label, by, `/v1/mandates/${mandate.id}/${what}`);
      };
      await signing("old:terms:propose", alice, "proposal");
      await signing("old:terms:approve:alice", alice, "approval");
      await signing("old:terms:approve:bob", members.bob, "approval");
      const activation = await send(live, members.bob, "POST", `/v1/mandates/${mandate.id}/activation`);
      live.log(`  old:terms:activate: ${activation.transaction.finality} ${activation.transaction.txHash}`);
      if (activation.transaction.finality !== "CONFIRMED") throw new Error("activation has no answer yet: rerun later");
    }
    if (!state.done["old:deposit:alice"]) {
      await live.fund("fund:old:deposit:alice", tokens.usdc, account("alice"), UNIT);
      const intent = await send(live, alice, "POST", `${oldPath()}/deposit-intents`, { route: "NATIVE", amountAtoms: String(UNIT) });
      await sign(live, "old:deposit:alice", alice, `/v1/funding/${intent.intentId}/operation`);
    }
    const before = await oldSnapshot();
    ensure(BigInt(before.balances.myShares) > 0n, "the deposit into the earlier group minted shares");
    state.oldBefore = JSON.stringify(before);
    save();
    row("P24-T05", `before any new group: earlier group ${state.groups.old}, code ${before.code.map((c: string[]) => `${c[0]} ${c[2]}`).join(", ")}; `
      + `${before.balances.totalShares} shares over ${before.balances.liquidAtoms} USDC atoms, ${before.history.length} history entries; deposit ${state.done["old:deposit:alice"]}`);
  }

  // ---- P24-T01: a group that holds XLM
  if (!state.done["xlm:exit:bob"]) {
    const base = await group("xlm", "XLM_ONLY", ["alice", "bob"], {});
    await depositOne("xlm:deposit:alice", base, "alice", "XLM", 2n * UNIT);
    await depositOne("xlm:deposit:bob", base, "bob", "XLM", UNIT);
    await refuses(base, alice, "USDC");
    row("P24-T01", "a USDC preview and a USDC deposit answered ASSET_MISMATCH");
    if (!state.done["xlm:exit:alice"]) {
      const seen = await balancesOf(base, alice);
      ensure(seen.baseAsset === "XLM" && seen.me.claim.usdcAtoms === "0" && BigInt(seen.me.claim.xlmAtoms) > 0n, "claims are in XLM");
      row("P24-T01", `deposits ${state.done["xlm:deposit:alice"]} and ${state.done["xlm:deposit:bob"]}; the claim is ${seen.me.claim.xlmAtoms} XLM atoms and 0 USDC`);
    }
    await leave("xlm:exit:alice", base, "alice");
    await leave("xlm:exit:bob", base, "bob");
    row("P24-T01", `both left in XLM: ${state.done["xlm:exit:alice"]}, ${state.done["xlm:exit:bob"]}`);
  }

  // ---- P24-T02, P25-T05, P25-T04: a group that holds USDC, with rules that let the agent lend
  if (!state.done["usdc:exit:bob"]) {
    const limit = String(UNIT);
    const base = await group("usdc", "USDC_ONLY", ["alice", "bob", "carol"], {
      limits: { USDC: { maxActionAtoms: limit, maxPeriodSpendAtoms: limit, agentBudgetAtoms: limit, minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" } },
      pools: [{ pool: live.pool, asset: "USDC", maxExposureBps: 5000 }],
    });
    for (const name of NAMES) await depositOne(`usdc:deposit:${name}`, base, name, "USDC", UNIT);
    await refuses(base, alice, "XLM");
    row("P24-T02", "an XLM preview and an XLM deposit answered ASSET_MISMATCH");
    row("P24-T02", `USDC deposits ${NAMES.map((n) => state.done[`usdc:deposit:${n}`]).join(", ")}`);

    // Carol's account has never held XLM and has deposited all its USDC.
    const nothing = async (doing: string) => {
      const [usdc, xlm] = await held("carol");
      ensure(usdc === 0n && xlm === 0n, `carol holds nothing before ${doing}: ${usdc} USDC and ${xlm} XLM atoms`);
    };
    const groupId = state.groups.usdc!;
    if (!state.done["usdc:payout:carol"]) {
      const view = await send(live, alice, "GET", base);
      const authority: string = view.contracts.find((c: Body) => c.role === "authority").address;
      let terms = await send(live, alice, "GET", `${base}/terms`);
      if (!terms.active.agentRevoked) {
        ensure(await live.agentAllowed(authority), "the agent may act before it is revoked");
        row("P25-T05", "before: the authority would let the agent open its lease (simulated)");
        await nothing("revoking");
        await sign(live, "usdc:revoke:carol", carol, `${base}/revoke-agent`);
        row("P25-T05", `agent revoked by carol with 0 USDC and 0 XLM: ${state.done["usdc:revoke:carol"]}`);
      }
      ensure(!(await live.agentAllowed(authority)), "the revoked agent is refused by the authority");
      const outcome = await live.agentOutcome(groupId);
      ensure(outcome === "STOPPED", `the agent's worker stops: ${outcome}`);
      row("P25-T05", "after: the authority refuses the agent (simulated) and its worker answers STOPPED");
      terms = await send(live, alice, "GET", `${base}/terms`);
      if (!terms.active.paused) {
        await nothing("pausing");
        await sign(live, "usdc:pause:carol", carol, `${base}/pause`);
        row("P25-T05", `paused by carol with 0 USDC and 0 XLM: ${state.done["usdc:pause:carol"]}`);
      }

      // A second passkey, then it is replaced: the second step of that is the removal.
      if (!state.done["account:passkey:removed"]) {
        await nothing("changing passkeys");
        const accountSign = async (label: string, path: string, body: object, pick: (reply: Body) => Body) => {
          const operation = pick(await send(live, carol, "POST", path, body));
          if (!operation) return false;
          const result = await send(live, carol, "POST", `/v1/account/operations/${operation.operationId}/signature`, carol.device.get(carol.passkey, operation.signingPayload));
          const { finality, txHash } = result.transaction as { finality: string; txHash: string };
          live.log(`  ${label} ${operation.function}: ${finality} ${txHash}`);
          if (finality !== "CONFIRMED") throw new Error(`${label} ${txHash} is ${finality}: rerun later`);
          state.done[`${label}:${operation.function}`] = txHash;
          save();
          return true;
        };
        if (!state.passkeys.recovery) {
          state.passkeys.recovery = await addPasskey(live.http, carol, "RECOVERY", new SoftwareAuthenticator(ORIGIN));
          save();
        }
        if (!state.done["account:recovery:add_context_rule"]) {
          await accountSign("account:recovery", "/v1/account/recovery", { signerCredentialId: carol.passkey, addCredentialId: state.passkeys.recovery }, (r) => r);
        }
        if (!state.passkeys.replacement) {
          state.passkeys.replacement = await addPasskey(live.http, carol, "RECOVERY", new SoftwareAuthenticator(ORIGIN));
          save();
        }
        const rotation = { signerCredentialId: carol.passkey, oldCredentialId: state.passkeys.recovery, replacementCredentialId: state.passkeys.replacement };
        let steps = 0;
        while (steps < 3 && !state.done["account:rotation:remove_context_rule"] && (await accountSign("account:rotation", "/v1/account/rotation", rotation, (r) => r.operation))) steps++;
        // A removal ends every session, so she signs in again with the passkey she kept.
        carol = members.carol = await session(live, "carol");
        const passkeys = await send(live, carol, "GET", "/v1/account/passkeys");
        ensure(!JSON.stringify(passkeys.passkeys.filter((p: Body) => p.active)).includes(state.passkeys.recovery), "the removed passkey has no rule");
        state.done["account:passkey:removed"] = state.done["account:rotation:remove_context_rule"]!;
        save();
        row("P25-T05", `a passkey removed by carol with 0 USDC and 0 XLM: ${state.done["account:passkey:removed"]}`);
      }

      // The group is paused and the agent revoked; her rights over her own shares are what they were.
      const queued = async () => ((await send(live, carol, "GET", `${base}/withdrawals`)).withdrawals as Body[])
        .filter((w) => w.mine && w.state !== "PREPARED" && w.state !== "DROPPED");
      if (!(await queued()).length) {
        await nothing("asking for a payout");
        await sign(live, "usdc:withdraw:carol", carol, `${base}/withdrawals`, {
          sharesAtoms: String(await sharesOf(base, carol)), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600,
        });
        row("P25-T04", `request signed with 0 USDC and 0 XLM in the account: ${state.done["usdc:withdraw:carol"]}`);
      }
      let request = (await queued())[0];
      for (let i = 0; i < 20 && request?.state !== "PAID"; i++) {
        await live.tick();
        await live.sleep(3000);
        request = (await queued())[0];
      }
      if (request?.state !== "PAID") throw new Error(`the queued withdrawal is ${request?.state} (${request?.reason}): rerun later`);
      const [usdc, xlm] = await held("carol");
      const paid = BigInt(request.amounts.find((a: Body) => a.asset === "USDC").atoms);
      ensure(usdc === paid && paid > 0n && xlm === 0n, `paid in full without a fee: ${usdc} of ${paid} USDC atoms, ${xlm} XLM atoms`);
      state.done["usdc:payout:carol"] = request.txHash;
      save();
      row("P25-T04", `paid ${paid} USDC atoms by ${request.txHash}; the account then held exactly that and 0 XLM, so no fee left it`);
    }

    // ---- P24-T02: two exits, each with that member's signature and nobody else's, in a paused group
    await leave("usdc:exit:alice", base, "alice");
    await leave("usdc:exit:bob", base, "bob");
    row("P24-T02", `independent exits: alice ${state.done["usdc:exit:alice"]}, bob ${state.done["usdc:exit:bob"]}`);
  }

  // ---- P24-T03: both coins, the second deposit into what the first set up
  if (!state.done["mixed:exit:bob"]) {
    const base = await group("mixed", "MIXED", ["alice", "bob"], {});
    for (const name of ["alice", "bob"] as const) {
      const label = `mixed:deposit:${name}`;
      const member = members[name];
      if (state.done[label] || (await sharesOf(base, member)) > 0n) continue;
      await live.fund(`fund:${label}:USDC`, tokens.usdc, account(name), BOTH.usdc);
      await live.fund(`fund:${label}:XLM`, tokens.xlm, account(name), BOTH.xlm);
      const before = await balancesOf(base, member);
      const amounts = { maxUsdcAtoms: String(BOTH.usdc), maxXlmAtoms: String(BOTH.xlm) };
      const preview = await send(live, member, "GET", `${base}/deposit-preview?${new URLSearchParams(amounts)}`);
      const had = await held(name);
      await sign(live, label, member, `${base}/deposits`, { kind: "BOTH", ...amounts, minSharesAtoms: preview.sharesAtoms });
      const after = await balancesOf(base, member);
      const has = await held(name);
      const takes = [BigInt(preview.takes.usdcAtoms), BigInt(preview.takes.xlmAtoms)] as const;
      const grew = [heldBy(after, "USDC") - heldBy(before, "USDC"), heldBy(after, "XLM") - heldBy(before, "XLM")] as const;
      ensure(BigInt(after.me.sharesAtoms) === BigInt(preview.sharesAtoms), `minted ${after.me.sharesAtoms}, shown ${preview.sharesAtoms}`);
      ensure(takes[0] > 0n && takes[1] > 0n && grew[0] === takes[0] && grew[1] === takes[1], `the group gained ${grew}, shown ${takes}`);
      ensure(had[0] - has[0] === takes[0] && had[1] - has[1] === takes[1], `the account gave ${had[0] - has[0]} and ${had[1] - has[1]}, shown ${takes}`);
      row("P24-T03", `${name}: value before ${JSON.stringify(before.value.status === "OK" ? { low: before.value.lowAtoms, high: before.value.highAtoms } : before.value.reason)}; `
        + `shown ${preview.sharesAtoms} shares for ${takes[0]} USDC and ${takes[1]} XLM atoms, and exactly that was minted and moved: ${state.done[label]}`);
    }
    if (!state.done["mixed:exit:alice"]) {
      const now = await balancesOf(base, alice);
      const vault: string = (await send(live, alice, "GET", base)).contracts.find((c: Body) => c.role === "vault").address;
      for (const [asset, token] of [["USDC", tokens.usdc], ["XLM", tokens.xlm]] as const) {
        ensure((await live.balance(token, vault)) === heldBy(now, asset) && heldBy(now, asset) > 0n, `the vault holds its ${asset} as ${asset}`);
      }
      row("P24-T03", `the vault holds ${heldBy(now, "USDC")} USDC and ${heldBy(now, "XLM")} XLM atoms on the ledger: both coins, nothing swapped`);
    }
    await leave("mixed:exit:alice", base, "alice");
    await leave("mixed:exit:bob", base, "bob");
  }

  // ---- the pages' own steps: rules thrown away before any were in force, and the way out past a lending pool
  if (!state.done["lent:exit:bob"]) {
    const limit = String(UNIT);
    const discard = (base: string, hash: string) => live.http(alice.cookie, "POST", `${base}/terms/${hash}/discard`, {});
    const refused = async (what: string, code: string, base: string, hash: string) => {
      const reply = await discard(base, hash);
      ensure((reply.body as Body).error?.code === code, `${what} is refused with ${code}, got ${reply.status} ${JSON.stringify(reply.body)}`);
    };
    const base = await group("lent", "USDC_ONLY", ["bob", "alice"], {
      limits: { USDC: { maxActionAtoms: limit, maxPeriodSpendAtoms: limit, agentBudgetAtoms: limit, minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" } },
      pools: [{ pool: live.pool, asset: "USDC", maxExposureBps: 5000 }],
    }, async (at, hash) => {
      if (state.done["lent:terms:discard"]) return;
      await sign(live, "lent:terms:discard", alice, `${at}/terms/${hash}/discard`);
      const now = await send(live, alice, "GET", `${at}/terms`);
      ensure(!now.proposal && !now.active, `no rules are proposed or in force after that: ${JSON.stringify(now)}`);
      await refused("throwing the same rules away again", "PROPOSAL_GONE", at, hash);
      row("thrown-away", `rules proposed by bob (${state.done["lent:terms:propose"]}) and thrown away by alice: ${state.done["lent:terms:discard"]}; nothing is proposed or in force, and a second try is refused`);
    });
    const { active } = await send(live, alice, "GET", `${base}/terms`);
    ensure(!active.paused && !active.agentRevoked, "the rules agreed afterwards are in force and nothing is paused");
    await refused("throwing away rules that are in force", "GROUP_OPENED", base, active.hash);
    row("thrown-away", "the same group then agreed on rules; they are in force, not paused, and cannot be thrown away");

    if (live.lend) {
      const factsOf = (by: Session, shares: bigint) => send(live, by, "GET", `${base}/pool-facts${shares > 0n ? `?sharesAtoms=${shares}` : ""}`);
      const inPool = (facts: Body): bigint => BigInt(facts.pools.find((p: Body) => p.pool === live.pool)?.positionAtoms ?? "0");
      const reviewed = (await send(live, alice, "GET", `${base}/reviewed-pools`)).coins.find((c: Body) => c.asset === "USDC")?.pools ?? [];
      const seen = reviewed.find((p: Body) => p.pool === live.pool);
      ensure(seen?.takesDeposits === true, `the pool is on the reviewed list and takes deposits: ${JSON.stringify(reviewed)}`);
      row("way-out", `reviewed pool ${seen.name} ${seen.pool}, code ${seen.codeHash}, takes deposits`);

      if (!state.done["lent:exit:alice"]) {
        for (const name of ["alice", "bob"] as const) await depositOne(`lent:deposit:${name}`, base, name, "USDC", UNIT);
        if (inPool(await factsOf(alice, 0n)) === 0n) await live.lend(state.groups.lent!);
        const shares = await sharesOf(base, alice);
        const before = await factsOf(alice, shares);
        const at = before.pools.find((p: Body) => p.pool === live.pool);
        ensure(at?.state === "CAN" && BigInt(at.partAtoms) > 0n, `the pool can pay alice's part: ${JSON.stringify(before)}`);
        const cash = BigInt(before.coins[0].cashAtoms);
        row("way-out", `the agent lent: ${at.positionAtoms} USDC atoms in the pool, ${cash} in cash; ${at.partAtoms} of the pool are alice's`);
        const [had] = await held("alice");
        await leave("lent:exit:alice", base, "alice", [{ leg: "POOL", pool: live.pool, asset: "USDC" }]);
        const got = (await held("alice"))[0] - had;
        const due = (cash * shares) / BigInt(before.totalShares);
        ensure(got === due, `alice got her part of the cash and no more: ${got}, due ${due}`);
        const after = await factsOf(members.bob, 0n);
        ensure(inPool(after) >= BigInt(at.positionAtoms), `what is in the pool stayed for the others: ${at.positionAtoms} before, ${inPool(after)} after`);
        row("way-out", `alice left without the pool's part: ${got} USDC atoms of cash, ${inPool(after)} still in the pool: ${state.done["lent:exit:alice"]}`);
      }
      const facts = await factsOf(members.bob, 0n);
      const everything = BigInt(facts.coins[0].cashAtoms) + inPool(facts);
      const [had] = await held("bob");
      await leave("lent:exit:bob", base, "bob");
      const got = (await held("bob"))[0] - had;
      // The pool rounds in its own favour, by an atom or two.
      ensure(got + 3n >= everything && inPool(await factsOf(members.bob, 0n)) === 0n, `bob got all that was left: ${got} of ${everything}`);
      row("way-out", `bob, the last one, left with everything: ${got} of ${everything} USDC atoms, nothing left in the pool: ${state.done["lent:exit:bob"]}`);
    }
  }

  // ---- P24-T05, second half: nothing of the earlier group changed, and each kind is served by what was recorded for it
  const gone = !state.done["old:exit:alice"] && (await send(live, alice, "GET", `${oldVault()}/in-kind`)).refused === "NO_SHARES";
  // An exit an earlier run sent and never heard about is not sent twice, and what it changed is not compared.
  if (gone) live.log("  P24-T05: the earlier group was already left by an earlier run; see that run for its hash");
  if (!gone && !state.done["old:exit:alice"]) {
    const before = JSON.parse(state.oldBefore!) as Body;
    const after = await oldSnapshot();
    for (const key of Object.keys(before)) ensure(JSON.stringify(after[key]) === JSON.stringify(before[key]), `the earlier group's ${key} did not change`);
    row("P24-T05", "after the new groups ran: code, balances, shares, terms and history of the earlier group are the same");

    const newest = `/v1/groups/${state.groups.mixed}/asset-vault`;
    const contracts = (await send(live, alice, "GET", newest)).contracts as Body[];
    for (const c of contracts) ensure((await live.codeHash(c.address)) === c.wasmHash, `the new ${c.role} runs its recorded code`);
    for (const [path, what] of [
      [`${oldPath()}/asset-vault/balances`, "a new route on the earlier group"], [`/v1/vaults/${state.groups.mixed}/in-kind`, "an earlier route on a new group"],
    ] as const) {
      const reply = await live.http(alice.cookie, "GET", path);
      ensure((reply.body as Body).error?.code === "NOT_DEPLOYED", `${what} is refused, got ${reply.status} ${JSON.stringify(reply.body)}`);
    }

    const exit = await send(live, alice, "GET", `${oldVault()}/in-kind`);
    ensure(!exit.refused && (exit.tokens as Body[]).every((t) => t.movable), `leaving the earlier group is open: ${JSON.stringify(exit)}`);
    const least = (atoms: string) => String((BigInt(atoms) * 99n) / 100n);
    const asked = {
      shares: exit.freeShares, minBaseAtoms: least(exit.baseAtoms), forfeit: [],
      receipts: (exit.tokens as Body[]).map((t) => ({ receipt: t.receipt, minAtoms: least(t.amountAtoms) })),
    };
    const vault = before.code.find((c: string[]) => c[0] === "vault")![1] as string;
    const other = await live.misrecorded();
    try {
      const reply = await other.http(alice.cookie, "POST", `${oldVault()}/redeem-in-kind`, asked);
      ensure((reply.body as Body).error?.code === "CAPABILITY_UNAVAILABLE", `another recorded code is refused, got ${reply.status} ${JSON.stringify(reply.body)}`);
    } finally {
      await other.close();
    }
    ensure((await live.checkRecorded(state.groups.mixed!)) === null, "the new group passes its own code check");
    ensure((await live.checkRecorded(state.groups.mixed!, "11".repeat(32))) === "CAPABILITY_UNAVAILABLE", "another recorded code is refused for the new group");
    row("P24-T05", "with another vault code recorded, the earlier exit and the new group's code check are refused (prepared and read only, nothing sent)");

    const op = await sign(live, "old:exit:alice", alice, `${oldVault()}/redeem-in-kind`, asked);
    ensure(op.invocation.contract === vault && op.invocation.function === "redeem_in_kind", `the earlier exit was built for its recorded vault: ${op.invocation.contract}`);
    row("P24-T05", `left the earlier group through its own route, on its recorded vault ${vault}: ${state.done["old:exit:alice"]}`);
  }

  live.log("\nrows shown:");
  for (const id of ["P24-T01", "P24-T02", "P24-T03", "P24-T05", "P25-T04", "P25-T05", "thrown-away", "way-out"]) {
    live.log(`${id}\n${(state.rows[id] ?? ["NOT SHOWN"]).map((l) => `  ${l}`).join("\n")}`);
  }
}

/** Every transaction the server or the worker has without an answer is looked up by hash before anything is sent. */
export async function settle(pool: Pool, client: ChainClient, signer: EnvelopeSigner) {
  const store = createExecutionStore(pool);
  const pipeline = createPipeline({ client, store, envelopeSigner: signer });
  const open = ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"];
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM executions WHERE state = ANY($1)", [open]);
  for (const { id } of rows) {
    const found = await pipeline.reconcileById(id);
    if (!open.includes(found.state)) continue;
    const { closeTime } = await (await client.rpc()).getLatestLedger();
    if (Number(closeTime) <= found.validUntil!) throw new Error(`${found.txHash} can still be included: rerun later`);
    throw new Error(`${found.txHash} has no answer and can no longer be included: check an explorer`);
  }
}

// ---------------------------------------------------------------- command line

async function main() {
  const sending = sendingCeiling(process.argv, process.env);
  // The chain client refuses an endpoint that is not testnet.
  const client = createChainClient({ rpcUrl: RPC });
  const server = (await client.rpc()) as rpc.Server;
  const options = assetGroupOptions({ ...process.env, ASSET_GROUPS: "1" });
  if (!options.pins) throw new Error("the released code hashes are not filled in");
  for (const [role, hash] of Object.entries(options.pins)) {
    const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") as never }));
    if (!(await server.getLedgerEntries(key)).entries.length) throw new Error(`${role} code ${hash} is not uploaded on testnet`);
  }
  if (!sending) {
    // What asset-group.ts was charged on testnet on 2026-12-23, per kind of call; a passkey's own check comes on top.
    const fees = 9 * 0.03 + 6 * 0.03 + 3 * 0.34 + 7 * 0.025 + 3 * 0.03 + 9 * 0.16 + 9 * 0.04 + 4 * 0.3 + 12 * 0.05 + 3 + 3;   // the last two for the group of the earlier kind and the one that lends
    console.log(`code is uploaded. About 90 transactions and ${fees.toFixed(1)} XLM of fees, more where a passkey is checked; `
      + `a ceiling of ${Math.ceil(fees * 4)} XLM leaves room. The ceiling counts fee bids, which are above what is charged.`);
    return;
  }

  const databaseUrl = process.env.LIVE_DATABASE_URL ?? "";
  // A database of its own: this run writes test users and groups.
  if (!/\/sync_live_[a-z0-9_]+$/.test(databaseUrl)) throw new Error("LIVE_DATABASE_URL must name a database called sync_live_*");
  const keySource = process.env.SYNC_KEY_SOURCE?.replace(/\/?$/, "/");
  if (!keySource) throw new Error("SYNC_KEY_SOURCE must name the folder holding the funder's key");
  const secrets = new URL(".secrets/asset-groups-server/", ROOT);
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  const write = (name: string, text: string) => {
    const tmp = new URL(`${name}.tmp`, secrets);
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, new URL(name, secrets));
  };
  const key = (name: string) => {
    const file = new URL(`${name}.secret`, secrets);
    if (!existsSync(file)) write(`${name}.secret`, Keypair.random().secret());
    return Keypair.fromSecret(readFileSync(file, "utf8").trim());
  };
  // Per release: another upload gets its own members, group and state.
  const stateName = `state-${createHash("sha256").update(Object.values(options.pins).join()).digest("hex").slice(0, 8)}.json`;
  const state: LiveState = existsSync(new URL(stateName, secrets)) ? JSON.parse(readFileSync(new URL(stateName, secrets), "utf8")) : emptyState();
  const save = () => write(stateName, JSON.stringify(state, null, 2));

  const funder = Keypair.fromSecret(readFileSync(new URL(`file://${keySource}funder.secret`), "utf8").trim());
  const sponsorKey = key("sponsor"), keeperKey = key("keeper");
  const funded = async (account: Keypair) => {
    if (await server.getAccount(account.publicKey()).catch(() => null)) return;
    const response = await fetch(`https://friendbot.stellar.org/?addr=${account.publicKey()}`);
    if (!response.ok) throw new Error(`friendbot ${response.status}`);
  };
  for (const account of [sponsorKey, keeperKey]) await funded(account);
  const capped = (k: Keypair) => cappedSigner(keypairEnvelopeSigner(k), state, save, sending.maxStroops);
  const sponsor = capped(sponsorKey), keeper = capped(keeperKey), funding = capped(funder);

  const pool = createPool(databaseUrl);
  await migrate(pool);
  await prepareSignedBytes(pool, (line) => console.log(line));
  await settle(pool, client, sponsor);

  const poll = { attempts: 60, intervalMs: 1000 };
  const agentKey = key("agent");
  const app = await serve({ pool, client, sponsor, agent: agentKey.publicKey(), options, poll });
  // Asked after the revocation, to show that it does nothing more; and in one group it lends.
  const agentSource = key("agent-source"), agentFee = 10_000_000n;
  const agent = createAssetAgent({
    pool, client, enabled: true, planner: rulesPlanner, agent: agentKey, source: agentSource, maxFeeStroops: agentFee, poll, log: (line) => console.log(line),
  });
  const lend: Live["lend"] = async (groupId) => {
    for (const account of [agentKey, agentSource]) await funded(account);
    const target = (await findGroup(pool, groupId))!;
    for (let i = 0; i < 10; i++) {
      // The agent signs its own envelopes: a pass sends at most two, each within its own limit, so those count in full.
      const next = BigInt(state.committed) + 2n * agentFee;
      if (next > sending.maxStroops) throw new Error("not signed: the agent's fees would pass the ceiling");
      state.committed = String(next);
      save();
      const { result, records } = await agent.tick(target);
      console.log(`  agent: ${result.outcome} ${"reasons" in result ? result.reasons.join() : ""} ${records.map((r) => `${r.state} ${r.txHash ?? ""} ${r.denialCode ?? ""}`).join("; ")}`);
      const done = records.find((r) => r.state === "RECONCILED");
      if (done) {
        state.done["lent:agent:supply"] = done.txHash!;
        save();
        return;
      }
      if (result.outcome !== "QUEUED" && result.outcome !== "BUSY") throw new Error(`the agent did not lend: ${result.outcome}`);
      await new Promise((r) => setTimeout(r, 5000));
    }
    throw new Error("the agent did not finish lending: rerun later");
  };
  const journal = createJournal({ client, state, save });
  const { passphrase } = client.network;
  const fund: Live["fund"] = async (label, token, to, atoms) => {
    const facts = await journal.journal(label, async () => {
      const built = new TransactionBuilder(await server.getAccount(funder.publicKey()), { fee: "10000", networkPassphrase: passphrase })
        .addOperation(Operation.invokeContractFunction({ contract: token, function: "transfer",
          args: [Address.fromString(funder.publicKey()).toScVal(), Address.fromString(to).toScVal(), nativeToScVal(atoms, { type: "i128" })] }))
        .setTimeout(90).build();
      const tx = (await server.prepareTransaction(built)) as typeof built;
      tx.addSignature(funder.publicKey(), Buffer.from(await funding.signEnvelope(tx.toXdr(), passphrase)).toString("base64"));
      return tx;
    });
    if (facts.status !== "SUCCESS") throw new Error(`${label} ${facts.hash}: ${facts.status} ${facts.contractErrors}`);
  };
  const worker = createAssetKeeper({ pool, client, signer: keeper, maxFeeStroops: 30_000_000n, poll, retryAfterSeconds: 5, log: (line) => console.log(line) });
  try {
    await walk({
      http: app.http, state, save, fund, lend, pool: BLEND_POOL.address,
      codeHash: async (contract) => (await readContractIdentity(client, contract)).wasmHash,
      misrecorded: () => serve({ pool, client, sponsor, agent: agentKey.publicKey(), options, poll, pins: { ...GROUP_WASM_PINS, vault: "11".repeat(32) } }),
      checkRecorded: async (groupId, vaultWasm) => {
        const group = (await findGroup(pool, groupId))!;
        return chainReads.verifyCode(client, vaultWasm ? { ...group, hashes: { ...group.hashes, vault: vaultWasm } } : group)
          .then(() => null, (error: unknown) => { if (error instanceof Refusal) return error.code; throw error; });
      },
      balance: async (token, holder) => (await readBalances(client, [{ token, holder }]))[0]!.atoms,
      agentAllowed: (authority) => readContract(client, authority, "open_root", [Address.fromString(agentKey.publicKey()).toScVal(), xdr.ScVal.scvU32(0)])
        .then(() => true, (error: unknown) => {
          // Only the contract's own refusal counts as one; a node that does not answer is not evidence.
          if (/Error\(Contract, #\d+\)/.test(JSON.stringify(error instanceof Refusal ? error.detail : String(error)))) return false;
          throw error;
        }),
      agentOutcome: async (groupId) => (await agent.plan((await findGroup(pool, groupId))!)).outcome,
      tick: () => worker.tickAll(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => console.log(line),
    }, { usdc: USDC.contract, xlm: XLM.contract });
    console.log(`fee bids signed: ${(Number(state.committed) / 1e7).toFixed(4)} XLM`);
  } finally {
    await app.close();
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
