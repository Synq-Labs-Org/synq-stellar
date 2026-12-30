import { Refusal } from "@sync-stellar/domain";
import type { DependencyKind, Entity, ExposureReport, NodeKind } from "./types.ts";

const BPS = 10_000n;
export const NODE_KINDS: readonly NodeKind[] = ["POOL", "WRAPPER", "MARKET", "ASSET"];
export const DEPENDENCY_KINDS: readonly DependencyKind[] = ["PROTOCOL", "ORACLE", "ASSET_ISSUER", "ADMIN", "CODE"];

export const entityKey = (e: Entity): string => `${e.kind}:${e.id}`;

export interface NodeExposure {
  /** Share of this node's value that depends on each entity, in bps, rounded up and never above 10000. */
  readonly fractions: ReadonlyMap<string, bigint>;
  /** Share whose dependencies could not be read, in bps. */
  readonly unknownBps: bigint;
}

export interface RiskGraph {
  readonly nodes: ReadonlyMap<string, NodeExposure>;
}

export interface Holding { readonly node: string; readonly value: bigint }

export interface Concentration {
  /** entity key to base atoms, keys in code-unit order. */
  readonly byEntity: ReadonlyMap<string, bigint>;
  readonly unknown: bigint;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

function check(report: ExposureReport): void {
  const bad = (field: string): never => { throw new Refusal("EXPOSURE_INVALID", { node: report.node, field }); };
  if (!report.node) bad("node");
  if (!NODE_KINDS.includes(report.kind)) bad("kind");
  for (const d of report.dependencies) if (!d.id || !DEPENDENCY_KINDS.includes(d.kind)) bad("dependencies");
  let total = 0;
  const seen = new Set<string>();
  for (const u of report.underlying ?? []) {
    if (!u.node || !Number.isInteger(u.shareBps) || u.shareBps < 0 || u.shareBps > 10_000 || seen.has(u.node)) bad("underlying");
    seen.add(u.node);
    total += u.shareBps;
  }
  if (total > 10_000) bad("underlying");
}

/**
 * Looks through every layer. One report per node; a cycle is refused. A layer that is named underneath another but has
 * no report of its own still counts as that counterparty, and the rest of what it depends on is unknown.
 */
export function buildGraph(reports: readonly ExposureReport[]): RiskGraph {
  const byNode = new Map<string, ExposureReport>();
  for (const report of reports) {
    check(report);
    if (byNode.has(report.node)) throw new Refusal("EXPOSURE_DUPLICATE_NODE", { node: report.node });
    byNode.set(report.node, report);
  }
  const done = new Map<string, NodeExposure>();
  const active = new Set<string>();

  const visit = (node: string): NodeExposure => {
    const cached = done.get(node);
    if (cached) return cached;
    const report = byNode.get(node);
    if (!report) return { fractions: new Map(), unknownBps: BPS };
    if (active.has(node)) throw new Refusal("EXPOSURE_CYCLE", { node });
    active.add(node);

    // Sums of share times child fraction, in bps squared, so that rounding happens once per node.
    const sums = new Map<string, bigint>();
    let unknown = report.underlying === null ? BPS * BPS : 0n;
    for (const u of report.underlying ?? []) {
      const share = BigInt(u.shareBps);
      const child = visit(u.node);
      const fractions = new Map(child.fractions);
      // A child with no report is still a known counterparty by address.
      if (!byNode.has(u.node)) fractions.set(entityKey({ kind: "POOL", id: u.node }), BPS);
      for (const [key, f] of fractions) sums.set(key, (sums.get(key) ?? 0n) + share * f);
      unknown += share * child.unknownBps;
    }
    const fractions = new Map<string, bigint>();
    for (const [key, sum] of sums) fractions.set(key, min(BPS, ceilDiv(sum, BPS)));
    // A direct dependency covers the whole layer: the same entity further down is not counted again.
    fractions.set(entityKey({ kind: report.kind, id: node }), BPS);
    for (const d of report.dependencies) fractions.set(entityKey(d), BPS);

    active.delete(node);
    const out = { fractions, unknownBps: min(BPS, ceilDiv(unknown, BPS)) };
    done.set(node, out);
    return out;
  };

  for (const node of [...byNode.keys()].sort(byText)) visit(node);
  return { nodes: done };
}

/** A holding in a node with no report is wholly unknown, apart from being that counterparty. */
export function exposureOf(graph: RiskGraph, node: string): NodeExposure {
  return graph.nodes.get(node) ?? { fractions: new Map([[entityKey({ kind: "POOL", id: node }), BPS]]), unknownBps: BPS };
}

/** Each holding counts once against each entity it depends on, however many paths lead there. */
export function concentration(graph: RiskGraph, holdings: readonly Holding[]): Concentration {
  const totals = new Map<string, bigint>();
  let unknown = 0n;
  for (const h of holdings) {
    if (h.value < 0n) throw new Refusal("EXPOSURE_INVALID", { node: h.node, field: "value" });
    const exposure = exposureOf(graph, h.node);
    for (const [key, f] of exposure.fractions) totals.set(key, (totals.get(key) ?? 0n) + ceilDiv(h.value * f, BPS));
    unknown += ceilDiv(h.value * exposure.unknownBps, BPS);
  }
  return { byEntity: new Map([...totals].sort(([a], [b]) => byText(a, b))), unknown };
}
