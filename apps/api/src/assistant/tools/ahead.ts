/**
 * Reading ahead. When a question about a group arrives, the reads most questions need begin while Claude is first asked:
 * the group's money, the asker's own part and the rules. They are kept with that one turn, so no other turn and no other
 * person can meet them, and a look-up takes one only after its own checks. A read that fails here changes nothing: the
 * look-up then reads for itself.
 */
import type { ToolTurn } from "../port.ts";
import { gate, type Wired } from "./kit.ts";

type Ahead = Map<string, Promise<unknown>>;
type Read = (...args: string[]) => Promise<unknown>;

/** The reads that may be begun early, by the port they are on. Each takes only who and which group. */
const SERVICE = ["balances", "holders", "withdrawals", "terms"] as const;
const OLDER = { vault: ["view", "shares", "redemptions"], strategy: ["strategies"], mandate: ["list"] } as const;

const key = (name: string, args: readonly string[]) => `${name} ${args.join(" ")}`;

/** `target` with these reads answered from the turn's own early reading where there is one. */
function early<T extends object>(target: T, ahead: Ahead, part: string, names: readonly string[]): T {
  return new Proxy(target, {
    get: (of, name) => {
      const value = Reflect.get(of, name) as unknown;
      if (typeof name !== "string" || !names.includes(name)) return value;
      const read = (value as Read).bind(of);
      return (...args: string[]) => {
        const found = ahead.get(key(`${part}.${name}`, args));
        return found ? found.catch(() => read(...args)) : read(...args);
      };
    },
  });
}

/** The same ports, with this turn's early readings laid over them. */
export function using(deps: Wired, ahead: Ahead): Wired {
  const { ports } = deps;
  const groups = ports.assetGroups;
  return {
    ...deps,
    ports: {
      ...ports,
      assetGroups: {
        ...early(groups, ahead, "groups", ["holds"]),
        holds: (groupId: string) => ahead.get(key("groups.holds", [groupId]))?.then((v) => v as boolean, () => groups.holds(groupId)) ?? groups.holds(groupId),
        service: groups.service && early(groups.service, ahead, "service", SERVICE),
      },
      vault: early(ports.vault, ahead, "vault", OLDER.vault),
      strategy: early(ports.strategy, ahead, "strategy", OLDER.strategy),
      mandate: early(ports.mandate, ahead, "mandate", OLDER.mandate),
    },
  };
}

/** Begins the reads for a turn about a group, if the turn may still read: the same check every look-up makes first. */
export async function begin(deps: Wired, turn: ToolTurn): Promise<void> {
  const { ahead, groupId, asker } = turn;
  if (!ahead || groupId === null || (turn.place !== "GROUP" && turn.place !== "PRIVATE_ABOUT_GROUP")) return;
  const start = (part: string, target: object, name: string, args: string[]) => {
    const got = (async () => (Reflect.get(target, name) as Read).apply(target, args))();
    // Looked at here so that a failure nobody waits for is not thrown at the process.
    got.catch(() => {});
    ahead.set(key(`${part}.${name}`, args), got);
    return got;
  };
  try {
    await gate(deps, turn);
    const coins = await start("groups", deps.ports.assetGroups, "holds", [groupId]);
    const service = deps.ports.assetGroups.service;
    if (coins) {
      if (service) for (const name of SERVICE) void start("service", service, name, [asker, groupId]);
      return;
    }
    for (const [part, names] of Object.entries(OLDER)) {
      for (const name of names) void start(part, deps.ports[part as keyof typeof OLDER], name, [asker, groupId]);
    }
  } catch {
    // Nothing was read ahead; each look-up reads and checks for itself.
  }
}
