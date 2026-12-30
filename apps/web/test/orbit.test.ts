import { describe, expect, it } from "vitest";
import { orbLook } from "../src/ui/Orb.tsx";
import { fromMap } from "../src/views/group/money.tsx";
import { GROUP } from "./helpers.ts";
import { choosePlaces, layoutOrbit, MAX_PLACES, pageGeometry, placeLooks, sizes, type OrbitItem, type OrbitLayout, type PageGeometry } from "../src/lib/orbit.ts";

interface Rect { name: string; x: number; y: number; w: number; h: number }
const overlap = (a: Rect, b: Rect): boolean => a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;

const NAMES = ["Idle cash", "Blend USDC pool", "DeFindex vault", "Spectra principal token CABC…WXYZ", "Soroswap pair", "Aquarius pool"];
const items = (places: number, proposals: number, long = false): OrbitItem[] => [
  ...Array.from({ length: places }, (_, i): OrbitItem => ({ key: `p${i}`, kind: "place", size: i === 2 ? null : 1 / (i + 1), name: long ? `${NAMES[3]} ${i}` : NAMES[i]!,
    figure: i === 2 ? "Not known" : "1,234,567.8901234", sub: i % 2 ? "About 8% a year" : null, developer: i % 3 === 1 })),
  ...Array.from({ length: proposals }, (_, i): OrbitItem => ({ key: `m${i}`, kind: "proposal", size: 0, name: "Proposed: Lend to Blend USDC pool", figure: "100.00, nothing has moved", sub: null, developer: i === 0 })),
];

function rects(layout: OrbitLayout, g: PageGeometry): Rect[] {
  const c = layout.center;
  return [
    { name: "main", x: c.x - layout.main / 2, y: c.y - layout.main / 2, w: layout.main, h: layout.main },
    ...layout.places.flatMap((p) => [{ name: `orb ${p.key}`, x: p.x - p.d / 2, y: p.y - p.d / 2, w: p.d, h: p.d }, { name: `label ${p.key}`, ...p.label }]),
    { name: "actions", x: 0, y: g.bar.top, w: g.width, h: g.bar.height },
    { name: "tray", x: (g.width - g.tray.width) / 2, y: g.tray.top, w: g.tray.width, h: g.tray.height },
    { name: "message box", x: (g.width - g.composer.width) / 2, y: g.height - g.composer.height, w: g.composer.width, h: g.composer.height },
  ];
}

function check(width: number, height: number, narrow: boolean, places: number, proposals: number, long = false): string[] {
  const g = pageGeometry(width, height, narrow ? 104 : 70, narrow);
  const layout = layoutOrbit(items(places, proposals, long), g);
  const at = `${width}x${height} ${places}+${proposals}`;
  const all = rects(layout, g);
  const bad: string[] = layout.fits ? [] : [`${at} does not fit`];
  if (layout.places.length !== places + proposals) bad.push(`${at} lost an item`);
  for (let i = 0; i < all.length; i++) {
    const a = all[i]!;
    if (a.x < -0.5 || a.y < -0.5 || a.x + a.w > width + 0.5 || a.y + a.h > height + 0.5) bad.push(`${at}: ${a.name} is off the page`);
    for (let j = i + 1; j < all.length; j++) if (overlap(a, all[j]!)) bad.push(`${at}: ${a.name} over ${all[j]!.name}`);
  }
  return bad;
}

describe("the orbit's layout", () => {
  // Page sizes: the window less the 300px sidebar.
  it.each([601, 640, 724, 800, 900, 1024, 1140, 1366, 1620])("never overlaps on a page %i wide", (width) => {
    const bad: string[] = [];
    for (const height of [640, 700, 768, 800, 900, 1080, 1200]) {
      for (let places = 1; places <= MAX_PLACES; places++) {
        for (const proposals of [0, 1, 2]) bad.push(...check(width, height, false, places, proposals));
        bad.push(...check(width, height, false, places, 1, true));
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it.each([[360, 640], [390, 844], [430, 932], [768, 1024], [900, 700]])("never overlaps on a phone %ix%i", (width, height) => {
    const bad: string[] = [];
    for (let places = 1; places <= MAX_PLACES; places++) for (const proposals of [0, 1]) bad.push(...check(width, height, true, places, proposals));
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it("keeps full labels where there is room for them", () => {
    expect(layoutOrbit(items(3, 1), pageGeometry(1140, 900, 70, false)).compact).toBe(false);
  });

  it("gives a larger amount a larger area, and an unknown one the smallest", () => {
    const layout = layoutOrbit(items(3, 0), pageGeometry(1140, 900, 70, false));
    const d = (key: string) => layout.places.find((p) => p.key === key)!.d;
    expect(d("p0")).toBeGreaterThan(d("p1"));
    expect(d("p1")).toBeGreaterThan(d("p2"));
    expect(d("p2")).toBeGreaterThanOrEqual(44);
  });
});

describe("which places are drawn", () => {
  const held = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, atoms: BigInt(i + 1) }));

  it("draws up to six", () => {
    expect(choosePlaces(held(6)).rest).toEqual([]);
  });

  it("above six, draws the five largest and adds up the rest", () => {
    const { shown, rest, restAtoms } = choosePlaces(held(8));
    expect(shown.map((p) => p.key)).toEqual(["k3", "k4", "k5", "k6", "k7"]);
    expect(rest.map((p) => p.key)).toEqual(["k0", "k1", "k2"]);
    expect(restAtoms).toBe(6n);
  });

  it("does not add up what is not known", () => {
    expect(choosePlaces([...held(7), { key: "u", atoms: null }]).restAtoms).toBeNull();
    expect(sizes([10n, null, 5n])).toEqual([1, null, 0.5]);
  });

  it("keeps idle cash silver and each other place its look whatever the order", () => {
    const idle = (k: string) => k === "idle";
    const one = placeLooks(["idle", "b", "a"], idle, "halo");
    expect(one.get("idle")).toBe("silver");
    expect(placeLooks(["a", "idle", "b"], idle, "halo").get("a")).toBe(one.get("a"));
    expect(one.get("a")).not.toBe(one.get("b"));
  });

  it("gives no place the group's own look, or another place's, while looks are left", () => {
    for (const own of ["halo", "abyss", "ember", "violet", "sea"] as const) {
      const looks = [...placeLooks(["idle", "a", "b", "c", "d"], (k) => k === "idle", own).values()];
      expect(looks).not.toContain(own);
      expect(new Set(looks).size).toBe(5);
    }
  });
});

describe("the orbs of a group with many places", () => {
  it("gives each holding the same orb on the map as on the strategies page, before any are folded into more", () => {
    const ids = ["g", "b", "e", "a", "h", "c", "f", "d"];
    const places = [{ key: "idle", name: "Idle cash", note: null, atoms: 1n, developer: false, to: "vault" as const },
      ...ids.map((key, i) => ({ key, name: key, note: null, atoms: BigInt(10 + i), developer: false, to: "strategies" as const }))];
    const model = { pool: null, checkedAt: null, sources: [], places, proposed: [], drawSources: false, drawPlaces: false, notes: [], empty: false };
    const held = placeLooks(["idle", ...ids], (key) => key === "idle", orbLook(GROUP));
    const shown = fromMap(model, GROUP).places;
    expect(shown.length).toBe(MAX_PLACES);
    for (const node of shown.filter((n) => n.key !== "more")) expect(node.look).toBe(held.get(node.key));
  });
});
