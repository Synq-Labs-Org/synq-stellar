/** A database with a group in it and a ledger that says what a test tells it to. */
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "@sync-stellar/ledger";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import type { ChainGoal, GoalChain } from "../src/chain.ts";
import { createGoals, type NewGoalInput, type PreparedGoal } from "../src/service.ts";
import { TESTNET_GOALS } from "../src/terms.ts";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** A well-formed address made from a name. */
export function address(name: string, account = false): string {
  const body = Buffer.concat([Buffer.from([account ? 6 << 3 : 2 << 3]), createHash("sha256").update(name).digest()]);
  let crc = 0;
  for (const byte of body) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  let bits = 0, held = 0, out = "";
  for (const byte of Buffer.concat([body, Buffer.from([crc & 255, crc >> 8])])) {
    held = ((held << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) out += ALPHABET[(held >> (bits -= 5)) & 31];
  }
  return out;
}

export interface Ledger {
  goals: Map<string, Omit<ChainGoal, "ledger">>;
  given: Map<string, bigint>;
  cannotReceive: Set<string>;
  /** The group's vault that can pay a goal; null where it has none, as in a euro group. */
  vault: string | null;
  missing: Set<string>;
  now: number;
  ledger: number;
  reads: { goal: number; given: number };
  running: number;
  most: number;
  /** Called before each read of a goal, to move money between two reads. */
  onGoal?: (id: string) => void;
}

export const NOW = 1_900_000_000;
export async function goalWorld(people = ["ada", "bo", "cy"]) {
  const db = await temporaryDatabase();
  const pool: Pool = db.pool;
  const ledger: Ledger = { goals: new Map(), given: new Map(), cannotReceive: new Set(), vault: address("vault"), missing: new Set(), now: NOW, ledger: 100, reads: { goal: 0, given: 0 }, running: 0, most: 0 };
  const slow = async <T>(value: () => T): Promise<T> => {
    ledger.running += 1;
    ledger.most = Math.max(ledger.most, ledger.running);
    await new Promise((done) => setTimeout(done, 1));
    ledger.running -= 1;
    return value();
  };
  const chain: GoalChain = {
    goal: (id) => slow(() => {
      ledger.reads.goal += 1;
      ledger.onGoal?.(id);
      const found = ledger.goals.get(id);
      return found ? { ...found, ledger: (ledger.ledger += 1) } : null;
    }),
    given: (id, member) => slow(() => { ledger.reads.given += 1; return ledger.given.get(`${id}:${member}`) ?? 0n; }),
    contractExists: async (a) => !ledger.missing.has(a),
    canReceive: async (_token, a) => !ledger.cannotReceive.has(a),
    verifyCode: async () => {},
    now: async () => ledger.now,
  };
  const service = createGoals({ pool, chain, groupVault: async () => ledger.vault, ourContracts: () => [address("private-pool")] });

  const groupId = randomUUID();
  const users = Object.fromEntries(people.map((name) => [name, { id: randomUUID(), account: address(name) }])) as Record<string, { id: string; account: string }>;
  for (const [name, u] of Object.entries(users)) {
    await pool.query("INSERT INTO users (id, display_name, smart_account, network_id) VALUES ($1, $2, $3, $4)", [u.id, name, u.account, "0".repeat(64)]);
  }
  await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Trip', $3)", [groupId, "1".repeat(64), users[people[0]!]!.id]);
  for (const u of Object.values(users)) {
    await pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1, $2, 'MEMBER', 'ACTIVE')", [groupId, u.id]);
  }

  const input = (over: Partial<NewGoalInput> = {}): NewGoalInput => ({
    title: "Boat", note: "", asset: "USDC", targetAtoms: "1000000", deadline: NOW + 1000, payee: { type: "ADDRESS", address: address("shop") }, ...over,
  });
  /** Prepares and keeps a goal as the API does, and puts it on the pretend ledger. */
  async function made(over: Partial<NewGoalInput> = {}, key = randomUUID()): Promise<PreparedGoal> {
    const creator = users[people[0]!]!.id;
    const asked = input(over);
    const prepared = await service.create(creator, groupId, key, asked);
    await service.keep(creator, randomUUID(), prepared, asked);
    ledger.goals.set(prepared.goalId, { state: "OPEN", raised: 0n, fullAt: 0n });
    return prepared;
  }
  /** Sets what one member has in a goal, and what was raised with it. */
  function gives(goalId: string, name: string, amount: bigint) {
    const goal = ledger.goals.get(goalId)!;
    const key = `${goalId}:${users[name]!.account}`;
    goal.raised += amount - (ledger.given.get(key) ?? 0n);
    ledger.given.set(key, amount);
  }
  return { pool, ledger, chain, service, users, groupId, input, made, gives, contract: TESTNET_GOALS.contract, drop: () => db.drop() };
}
export type GoalWorld = Awaited<ReturnType<typeof goalWorld>>;
