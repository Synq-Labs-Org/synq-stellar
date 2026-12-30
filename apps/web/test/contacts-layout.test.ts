/** LOCAL_UNIT. Where the stars stand: the same every time, and nobody moves for anybody else. */
import { describe, expect, it } from "vitest";
import { fieldOf, hash, overlaps, placeContacts, placeNames, recencies, RINGS, SLOTS, starPoint, type Box } from "../src/views/contacts/layout.ts";
import { colourOf, rgb } from "../src/views/contacts/colours.ts";

const uuid = (n: number): string => {
  const h = (salt: string) => hash(`${salt}${n}`).toString(16).padStart(8, "0");
  return `${h("a")}-${h("b").slice(0, 4)}-4${h("c").slice(0, 3)}-8${h("d").slice(0, 3)}-${h("e")}${h("f").slice(0, 4)}`;
};
const people = (count: number, from = 0) => Array.from({ length: count }, (_, i) => ({ id: uuid(from + i), since: new Date(Date.UTC(2026, 0, 1, 0, from + i)).toISOString() }));

describe("placing contacts", () => {
  it("gives the same places however the list arrives", () => {
    const list = people(60);
    const first = placeContacts(list);
    expect(placeContacts([...list].reverse())).toEqual(first);
    expect(new Set(first.values()).size).toBe(60);
  });

  it("never moves an older contact when a new one arrives, with or without memory", () => {
    let before = placeContacts(people(1));
    for (let count = 2; count <= 90; count++) {
      const list = people(count);
      const after = placeContacts(list);
      for (const [id, slot] of before) expect(after.get(id)).toBe(slot);
      before = after;
    }
  });

  it("keeps everyone where they were when somebody leaves, from what was remembered", () => {
    const list = people(50);
    const placed = placeContacts(list);
    const memory = Object.fromEntries([...placed].flatMap(([id, slot]) => (slot === null ? [] : [[id, slot]])));
    const fewer = list.filter((_, i) => i % 3 !== 0);
    const again = placeContacts(fewer, memory);
    for (const { id } of fewer) expect(again.get(id)).toBe(placed.get(id));
  });

  it("points each star the way its id says, when the place is free", () => {
    const [one] = people(1);
    const slot = SLOTS[placeContacts([one!]).get(one!.id)!]!;
    const angle = (hash(one!.id) / 0x1_0000_0000) * Math.PI * 2 - Math.PI;
    expect(Math.abs(Math.atan2(Math.sin(slot.angle - angle), Math.cos(slot.angle - angle)))).toBeLessThan(0.4);
  });

  it("ignores memory that is wrong, and leaves the rest unnamed once every place is taken", () => {
    const list = people(SLOTS.length + 5);
    const placed = placeContacts(list, { [list[0]!.id]: 3, [list[1]!.id]: 3, [list[2]!.id]: 9999 });
    expect(placed.get(list[0]!.id)).toBe(3);
    expect(placed.get(list[1]!.id)).not.toBe(3);
    expect([...placed.values()].filter((s) => s === null)).toHaveLength(5);
    expect(SLOTS.length).toBe(RINGS.reduce((n, r) => n + r.places, 0));
  });
});

describe("how long ago", () => {
  it("moves a star only a little along its own direction", () => {
    const field = fieldOf(1140, 900);
    const id = uuid(7);
    const near = starPoint(field, id, 20, 0), far = starPoint(field, id, 20, 1);
    const angle = (p: { x: number; y: number }) => Math.atan2((p.y - field.cy) / field.ry, (p.x - field.cx) / field.rx);
    expect(angle(near)).toBeCloseTo(angle(far), 6);
    const reach = (p: { x: number; y: number }) => Math.hypot((p.x - field.cx) / field.rx, (p.y - field.cy) / field.ry);
    expect(reach(far) - reach(near)).toBeCloseTo(0.06, 6);
  });

  it("ranks by who was talked with last, with strangers to the chat at the far end", () => {
    const r = recencies([{ id: "a", lastAt: "2026-01-02T00:00:00Z" }, { id: "b", lastAt: "2026-01-03T00:00:00Z" }, { id: "c", lastAt: null }]);
    expect([r.get("b"), r.get("a"), r.get("c")]).toEqual([0, 0.5, 1]);
  });
});

describe("the field and the names", () => {
  it.each([[1140, 900], [980, 720], [390, 700], [360, 500]])("keeps every place inside %i by %i", (width, height) => {
    const field = fieldOf(width, height);
    SLOTS.forEach((_, slot) => {
      for (const recency of [0, 1]) {
        const p = starPoint(field, uuid(slot), slot, recency);
        expect(p.x).toBeGreaterThan(0);
        expect(p.x).toBeLessThan(width);
        expect(p.y).toBeGreaterThan(0);
        expect(p.y).toBeLessThan(height);
      }
    });
  });

  it("never lays a name over another or over what is in the way", () => {
    const field = fieldOf(1140, 900);
    const items = people(60).map(({ id }, i) => ({ key: id, ...starPoint(field, id, placeContacts(people(60)).get(id)!, i / 59), width: 74, priority: 60 - i }));
    const block: Box = [480, 340, 660, 520];
    const sides = placeNames(items, [block], 1140, 900);
    const boxes = items.flatMap((item): Box[] => {
      const side = sides.get(item.key)!;
      if (side < 0) return [];
      const [dx, dy] = ([[-37, 10], [11, -10], [-85, -10], [-37, -30]] as const)[side]!;
      return [[item.x + dx, item.y + dy, item.x + dx + 74, item.y + dy + 20]];
    });
    expect(boxes.length).toBeGreaterThanOrEqual(56);
    for (const [i, a] of boxes.entries()) {
      expect(overlaps(a, block)).toBe(false);
      for (const b of boxes.slice(i + 1)) expect(overlaps(a, b)).toBe(false);
    }
  });

  it("gives a person one pale colour", () => {
    expect(colourOf(uuid(1))).toBe(colourOf(uuid(1)));
    expect(rgb("#ffffff")).toEqual([1, 1, 1]);
  });
});
