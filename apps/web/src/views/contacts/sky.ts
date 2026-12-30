/**
 * What moves the sky: a camera, the stars' light and the places of the buttons over them. The page draws every button at
 * its resting place; this only nudges them, so without it, or without WebGL, the sky is still and everything works.
 * Loaded on its own, by the Contacts page alone.
 */
import { createSkyGl, POINT, type Cloud, type SkyGl } from "./sky-gl.ts";
import { fraction, placeNames, sideOffset, overlaps, type Box, type Field, type Named } from "./layout.ts";

export type Rgb = readonly [number, number, number];
export interface SkyStar {
  id: string; x: number; y: number;
  /** 0 talked with last, 1 longest ago: its depth, size and light. */
  recency: number;
  colour: Rgb; unread: boolean;
  /** Past the places that are named at rest. */
  faint: boolean;
}
export interface SkyPoint { id: string; x: number; y: number; colour: Rgb }
export interface SkyScene {
  field: Field;
  stars: readonly SkyStar[];
  /** Requests waiting, at the edge. */
  comets: readonly SkyPoint[];
  /** Requests sent and not answered. */
  asked: readonly SkyPoint[];
  groups: readonly { id: string; members: readonly string[] }[];
  /** A card of what waits lies over the foot of the sky. */
  waiting: boolean;
}
export interface SkyView {
  /** The person whose card is open. */
  open: string | null;
  adding: null | "typing" | "found";
  /** A list lies over the sky: nothing is drawn. */
  covered: boolean;
  /** Who a search of one's own contacts matched, or null when there is no search. */
  hits: ReadonlySet<string> | null;
  match: string | null;
  group: string | null;
  found: Rgb | null;
  still: boolean;
}

/** A critically damped spring: eases in and out, never overshoots. */
class Ease {
  x: number; t: number; v = 0; k = 4.2;
  constructor(v: number) { this.x = this.t = v; }
  step(dt: number): void {
    const e = this.x - this.t, c = (this.v + this.k * e) * dt, q = Math.exp(-this.k * dt);
    this.x = this.t + (e + c) * q;
    this.v = (this.v - this.k * c) * q;
  }
  snap(): void { this.x = this.t; this.v = 0; }
  get moving(): boolean { return Math.abs(this.x - this.t) > 1e-4 || Math.abs(this.v) > 1e-4; }
}

type Vec = [number, number, number];
const KEYS = ["yaw", "pitch", "tx", "ty", "tz", "dist", "f", "cx", "cy"] as const;
type Key = (typeof KEYS)[number];
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Orbits a point and looks through a chosen centre. The same matrix places the light and the buttons. */
class Camera {
  readonly p: Record<Key, Ease>;
  readonly matrix = new Float32Array(16);
  rows: [Vec, Vec, Vec] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  private W = 1;
  private H = 1;
  constructor(at: Record<Key, number>) { this.p = Object.fromEntries(KEYS.map((k) => [k, new Ease(at[k])])) as Record<Key, Ease>; }
  set(at: Partial<Record<Key, number>>, speed: number): void {
    for (const k of KEYS) if (at[k] !== undefined) { this.p[k].t = at[k]; this.p[k].k = speed; }
  }
  snap(): void { for (const k of KEYS) this.p[k].snap(); }
  step(dt: number): boolean {
    let moving = false;
    for (const k of KEYS) { this.p[k].step(dt); moving ||= this.p[k].moving; }
    return moving;
  }
  private get target(): Vec { return [this.p.tx.x, this.p.ty.x, this.p.tz.x]; }
  update(width: number, height: number, yaw: number, pitch: number): void {
    this.W = width;
    this.H = height;
    const a = this.p.yaw.x + yaw, e = this.p.pitch.x + pitch;
    const ca = Math.cos(a), sa = Math.sin(a), ce = Math.cos(e), se = Math.sin(e);
    const X: Vec = [ca, 0, -sa], Y: Vec = [se * sa, ce, se * ca], Z: Vec = [ce * sa, -se, ce * ca];
    this.rows = [X, Y, Z];
    const T = this.target;
    const shift: Vec = [-dot(X, T), -dot(Y, T), -dot(Z, T) + this.p.dist.x];
    const f = this.p.f.x;
    const ax = (2 * this.p.cx.x) / width - 1, ay = 1 - (2 * this.p.cy.x) / height, sx = (2 * f) / width, sy = (2 * f) / height;
    const m = this.matrix;
    for (let i = 0; i < 4; i++) {
      const vx = i < 3 ? X[i]! : shift[0], vy = i < 3 ? Y[i]! : shift[1], vz = i < 3 ? Z[i]! : shift[2];
      m[i * 4] = sx * vx + ax * vz;
      m[i * 4 + 1] = sy * vy + ay * vz;
      m[i * 4 + 2] = vz - (i === 3 ? 0.02 : 0);
      m[i * 4 + 3] = vz;
    }
  }
  get size(): readonly [number, number] { return [this.W, this.H]; }
  project(p: Vec): { x: number; y: number; z: number } {
    const T = this.target;
    const q: Vec = [p[0] - T[0], p[1] - T[1], p[2] - T[2]];
    const z = dot(this.rows[2], q) + this.p.dist.x;
    return { x: this.p.cx.x + (this.p.f.x * dot(this.rows[0], q)) / z, y: this.p.cy.x - (this.p.f.x * dot(this.rows[1], q)) / z, z };
  }
  /** The point in the world under a point on screen at this depth. */
  ray(sx: number, sy: number, depth: number): Vec {
    const c: Vec = [(sx - this.p.cx.x) / this.p.f.x, (this.p.cy.x - sy) / this.p.f.x, 1];
    const R = this.rows, T = this.target;
    const back = (v: Vec): Vec => [0, 1, 2].map((i) => R[0][i]! * v[0] + R[1][i]! * v[1] + R[2][i]! * v[2]) as Vec;
    const origin = back([0, 0, -this.p.dist.x]), along = back(c);
    return [origin[0] + T[0] + along[0] * depth, origin[1] + T[1] + along[1] * depth, origin[2] + T[2] + along[2] * depth];
  }
}

const DEPTH = 8;
const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

interface Star {
  data: SkyStar;
  pos: Vec;
  el: HTMLElement | null;
  label: HTMLElement | null;
  width: number;
  side: number;
  seed: number;
  born: { from: Vec; to: Vec; at: number } | null;
}
interface Link { a: string; b: string; group: string; line: SVGLineElement }

export interface Sky {
  scene: (scene: SkyScene) => void;
  view: (view: SkyView) => void;
  hover: (id: string | null, group: string | null) => void;
  pan: (dx: number, dy: number) => void;
  zoom: (by: number) => void;
  home: () => void;
  destroy: () => void;
}

const CAPACITY = 2400;

/** `host` holds the lines, the buttons and the orb; this adds the canvas behind them. */
export function createSky(host: HTMLElement): Sky {
  const canvas = document.createElement("canvas");
  canvas.className = "sky-canvas";
  canvas.setAttribute("aria-hidden", "true");
  host.prepend(canvas);
  const lines = host.querySelector<SVGSVGElement>("svg.sky-lines")!;

  let scene: SkyScene | null = null;
  let view: SkyView = { open: null, adding: null, covered: false, hits: null, match: null, group: null, found: null, still: false };
  let stars = new Map<string, Star>();
  let links: Link[] = [];
  let hovered: { id: string | null; group: string | null } = { id: null, group: null };
  const look = { yaw: 0, pitch: 0, zoom: 1 };
  const mouse = [0, 0];
  const drift = [new Ease(0), new Ease(0)];
  for (const d of drift) d.k = 1.6;
  let camera: Camera | null = null;
  let time = 0;
  let foundAt = 0;
  let cometsAt = 0;
  let frames = 0;

  let gl: SkyGl | null = null;
  let field: Cloud | null = null;
  let hero: Cloud | null = null;
  const heroData = new Float32Array(CAPACITY * POINT);

  const size = (): void => {
    if (!gl || !scene) return;
    gl.resize(scene.field.width, scene.field.height, Math.min(1.5, devicePixelRatio || 1));
  };
  const build = (): void => {
    try {
      gl = createSkyGl(canvas);
      if (!gl) return;
      // Far stars all round, and a few motes close by for the sense of depth.
      let seed = 11;
      const random = (): number => fraction(`sky:${seed++}`);
      const data: number[] = [];
      const colours: Rgb[] = [[0.62, 0.73, 1], [0.95, 0.96, 1], [1, 0.89, 0.65], [1, 0.75, 0.52], [0.8, 0.75, 1]];
      for (let i = 0; i < 2600; i++) {
        const lon = (random() - 0.5) * Math.PI * 2, y = random() * 2 - 1, c = Math.sqrt(1 - y * y), r = 22 + random() * 40, m = random() ** 7;
        data.push(r * c * Math.sin(lon), r * y, r * c * Math.cos(lon), ...colours[Math.floor(random() * colours.length)]!, 1.3 + m * 4.2, 0.1 + m * 0.75, random() + 0.01);
      }
      for (let i = 0; i < 160; i++) data.push((random() - 0.5) * 30, (random() - 0.5) * 18, -2 + random() * 14, 0.7, 0.8, 1, 1.2 + random(), 0.07 + random() * 0.06, random() + 0.01);
      field = gl.cloud(new Float32Array(data));
      hero = gl.cloud(heroData, true);
      size();
      host.dataset.gl = "";
    } catch (error) {
      console.warn("sky:", error);
      gl = null;
    }
  };

  /* ---------- drawing only when it can be seen ---------- */
  let raf = 0;
  let last = 0;
  let onScreen = true;
  let dead = false;
  const wake = (): void => {
    if (!raf && !dead && !document.hidden && onScreen && !view.covered && scene) raf = requestAnimationFrame(tick);
  };
  const sleep = (): void => { cancelAnimationFrame(raf); raf = 0; last = 0; };
  const tick = (now: number): void => {
    raf = 0;
    const dt = last ? Math.min(now - last, 100) / 1000 : 1 / 60;
    last = now;
    const moving = camera!.step(view.still ? 100 : dt);
    if (!view.still) time += dt;
    draw(view.still ? 0 : dt);
    host.dataset.frames = String(++frames);
    // A still sky is drawn once, and again only when something changes.
    if (view.still && !moving) { last = 0; return; }
    wake();
  };
  const redraw = (): void => { wake(); };

  const rest = (): Record<Key, number> => ({
    yaw: look.yaw, pitch: look.pitch, tx: 0, ty: 0, tz: 0, dist: DEPTH,
    f: (scene!.field.phone ? 640 : 1100) * look.zoom, cx: scene!.field.cx, cy: scene!.field.cy,
  });
  const aim = (): void => {
    if (!camera || !scene) return;
    const f = scene.field;
    const open = view.open ? stars.get(view.open) : undefined;
    if (view.adding) {
      // Away from everyone, into the dark.
      const near = view.adding === "typing";
      camera.set({ ...rest(), tz: near ? 0 : 11, yaw: near ? -0.55 : -1.25, pitch: 0.16, f: (f.phone ? 640 : 1100) * (near ? 0.98 : 0.92) }, near ? 3 : 2.5);
    } else if (open) {
      const at = open.born ? open.born.to : open.pos;
      camera.set({ ...rest(), tx: at[0], ty: at[1], tz: at[2], dist: 4.2, yaw: 0, pitch: 0, cy: f.height / 2, f: f.phone ? 640 : 1100 }, 3.4);
    } else {
      const match = view.match ? stars.get(view.match) : undefined;
      camera.set(match ? { ...rest(), tx: match.pos[0], ty: match.pos[1], tz: match.pos[2], dist: 6, yaw: 0, pitch: 0 } : rest(), 3.4);
    }
    redraw();
  };

  const depthOf = (s: SkyStar): number => -1.6 + s.recency * 6.4 + (fraction(`depth:${s.id}`) - 0.5) * 1.2;
  const worldOf = (x: number, y: number, z: number): Vec => {
    const f = scene!.field, Z = z + DEPTH, F = f.phone ? 640 : 1100;
    return [((x - f.cx) * Z) / F, ((f.cy - y) * Z) / F, z];
  };
  const find = (kind: string, id: string): HTMLElement | null =>
    [...host.querySelectorAll<HTMLElement>(`[data-${kind}]`)].find((e) => e.dataset[kind] === id) ?? null;

  /** Each group is a tree over the members whose first group it is, and a few faint threads to the others, so that
   *  people in several groups do not turn the sky into a net. */
  const thread = (): void => {
    lines.replaceChildren();
    links = [];
    const first = new Map<string, string>();
    for (const group of scene!.groups) for (const id of group.members) if (!first.has(id)) first.set(id, group.id);
    for (const group of scene!.groups) {
      const members = group.members.flatMap((id) => { const s = stars.get(id); return s ? [s.data] : []; });
      const home = members.filter((s) => first.get(s.id) === group.id);
      const base = home.length ? home : members.slice(0, 1);
      const nearest = (to: SkyStar, among: SkyStar[]): { from: SkyStar; d: number } =>
        among.reduce((best, from) => { const d = Math.hypot(to.x - from.x, to.y - from.y); return d < best.d ? { from, d } : best; }, { from: among[0]!, d: Infinity });
      const join = (from: SkyStar, to: SkyStar, guest: boolean): void => {
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        if (guest) line.classList.add("guest");
        // A thread across the whole sky is fainter still.
        else if (Math.hypot(to.x - from.x, to.y - from.y) > scene!.field.rx * 0.6) line.classList.add("far");
        lines.append(line);
        links.push({ a: from.id, b: to.id, group: group.id, line });
      };
      const joined = base.slice(0, 1);
      const left = base.slice(1);
      while (left.length) {
        let best = { d: Infinity, from: joined[0]!, i: 0 };
        left.forEach((s, i) => { const near = nearest(s, joined); if (near.d < best.d) best = { ...near, i }; });
        const [next] = left.splice(best.i, 1);
        join(best.from, next!, false);
        joined.push(next!);
      }
      for (const guest of members.filter((s) => !base.includes(s)).slice(0, 3)) join(nearest(guest, base).from, guest, true);
    }
  };

  const place = (el: HTMLElement, q: { x: number; y: number }, restX: number, restY: number, on: boolean): void => {
    el.style.transform = `translate3d(${(q.x - restX).toFixed(2)}px,${(q.y - restY).toFixed(2)}px,0)`;
    el.style.visibility = on ? "" : "hidden";
  };

  function draw(dt: number): void {
    if (!scene || !camera) return;
    const f = scene.field, cam = camera;
    const calm = view.still || !!view.open || !!view.adding;
    drift[0]!.t = calm ? 0 : mouse[0]! * 0.045;
    drift[1]!.t = calm ? 0 : -mouse[1]! * 0.03;
    for (const d of drift) if (view.still) d.snap(); else d.step(dt);
    cam.update(f.width, f.height, drift[0]!.x + (calm ? 0 : Math.sin(time * 0.05) * 0.012), drift[1]!.x);

    let n = 0;
    const add = (p: Vec, colour: Rgb, px: number, alpha: number, phase = 0): void => {
      if (n >= CAPACITY) return;
      heroData.set([p[0], p[1], p[2], colour[0], colour[1], colour[2], px, alpha, phase], n++ * POINT);
    };
    const away = !!view.open || !!view.adding;
    const items: Named[] = [];
    const named: { key: string; label: HTMLElement; gap: number; alpha: number; set: (side: number) => void }[] = [];
    const F = f.phone ? 640 : 1100;
    const blocks: Box[] = [[0, 0, f.width, f.phone ? 4 : 88]];
    if (scene.waiting) blocks.push(f.phone ? [0, f.height - 150, f.width, f.height] : [f.cx - 390, f.height - 118, f.cx + 390, f.height]);

    const you = host.querySelector<HTMLElement>("[data-you]");
    const o = cam.project([0, 0, 0]);
    if (you) {
      const scale = clamp((DEPTH / Math.max(o.z, 1)) * (cam.p.f.x / F), 0.2, 1.5);
      you.style.transform = `translate3d(${(o.x - f.cx).toFixed(2)}px,${(o.y - f.cy).toFixed(2)}px,0) scale(${scale.toFixed(3)})`;
      you.style.opacity = away ? "0" : "1";
      you.style.visibility = away ? "hidden" : "";
      const r = (f.phone ? 52 : 75) * scale;
      if (!away) blocks.push([o.x - r * 0.84, o.y - r * 0.84, o.x + r * 0.84, o.y + Math.max(r, 86 * scale)]);
    }

    const scr = new Map<string, { x: number; y: number }>();
    for (const [id, s] of stars) {
      if (s.born) {
        const born = s.born;
        born.at = view.still ? 1 : Math.min(1, born.at + dt / 2.6);
        const at = (e: number): Vec => [lerp(born.from[0], born.to[0], e), lerp(born.from[1], born.to[1], e) + Math.sin(Math.PI * e) * 0.5, lerp(born.from[2], born.to[2], e)];
        const e = born.at * born.at * (3 - 2 * born.at);
        s.pos = at(e);
        for (let j = 1; j < 26; j++) add(at(Math.max(0, e - j * 0.012)), [1, 0.86, 0.66], 14 - j * 0.4, 0.5 * (1 - j / 26) * (1 - e * 0.8));
        if (born.at === 1) s.born = null;
      }
      const d = s.data;
      const q = cam.project(s.pos);
      scr.set(id, q);
      const hover = hovered.id === id, opened = view.open === id;
      const dimmed = !view.open && ((!!view.hits && !view.hits.has(id)) || (!!view.group && !scene.groups.find((g) => g.id === view.group)?.members.includes(id)));
      const pulse = d.unread ? (view.still ? 0.5 : 0.5 + 0.5 * Math.sin(time * 2.1 + s.seed * 6)) : 0;
      const zoom = clamp(((DEPTH / Math.max(q.z, 1)) * (cam.p.f.x / F)) ** 0.55, 0.5, 1.9);
      const light = d.faint ? 0.45 : 1.3 - d.recency * 0.55;
      const px = (d.faint ? 24 : (f.phone ? 46 : 66) - d.recency * (f.phone ? 20 : 32)) * zoom;
      const dim = dimmed ? 0.18 : view.adding ? 0.1 : view.open && !opened ? 0.45 : 1;
      if (q.z > 0.3) {
        add(s.pos, d.colour, px * (hover ? 1.35 : 1), light * dim, d.unread ? 0 : s.seed);
        if (d.unread) add(s.pos, d.colour, px * (1.5 + pulse * 1.1), (0.1 + pulse * 0.28) * dim);
        if (hover || (view.match === id && !view.open)) add(s.pos, d.colour, px * 2.4, 0.2);
      }
      if (!s.el) continue;
      const on = !away && q.z > 0.3 && q.x > -20 && q.x < f.width + 20 && q.y > -20 && q.y < f.height + 20;
      place(s.el, q, d.x, d.y, on);
      s.el.style.opacity = dimmed ? "0.32" : "1";
      const forced = hover || view.match === id;
      if (!on || !s.label) continue;
      if ((d.faint || dimmed) && !forced) { s.label.style.opacity = "0"; continue; }
      s.width ||= s.label.offsetWidth;
      items.push({ key: id, x: q.x, y: q.y, width: s.width, was: s.side, force: forced, gap: 10 + px * 0.1,
        priority: (hover ? 1e4 : 0) + (view.match === id ? 9e3 : 0) + (s.born ? 900 : 0) + (d.unread ? 500 : 0) + light * 100 });
      named.push({ key: id, label: s.label, gap: 10 + px * 0.1, alpha: forced ? 1 : clamp(0.55 + light * 0.5, 0, 1), set: (side) => { s.side = side; } });
    }

    // Requests drift in from the edge and wait there.
    scene.comets.forEach((c) => {
      const k = view.still ? 1 : clamp((time - cometsAt) / 4.5, 0, 1), e = 1 - (1 - k) ** 3;
      const left = c.x < f.width / 2;
      const from: [number, number] = [c.x + (left ? -1 : 1) * 240, c.y - 140];
      const x = lerp(from[0], c.x, e), y = lerp(from[1], c.y, e) + (view.still ? 0 : Math.sin(time * 0.35 + c.x) * 3 * e);
      const dx = from[0] - c.x, dy = from[1] - c.y, len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
      const tail = f.phone ? 80 : 150, dim = away ? 0.15 : 1;
      for (let j = 0; j < 46; j++) {
        const t = j / 46, wobble = Math.sin(j * 2.3) * t * 3;
        add(cam.ray(x + ux * t * tail - uy * (wobble + t * t * 16), y + uy * t * tail + ux * (wobble + t * t * 16), 6.5),
          [c.colour[0] * (1 - t * 0.45), c.colour[1] * (1 - t * 0.2), c.colour[2] * 0.4 + t * 0.6], 13 + t * 22, 0.3 * (1 - t) ** 1.6 * dim);
      }
      add(cam.ray(x, y, 6.5), c.colour, 46, 1.1 * dim);
      const el = find("comet", c.id);
      if (el) place(el, { x, y }, c.x, c.y, !away);
      // Names keep clear of whoever is asking, and of what is written under them.
      const half = ((el?.querySelector<HTMLElement>(".lb")?.offsetWidth ?? 0) / 2) + 4;
      if (el && !away) blocks.push([x - half, y - 10, x + half, y + 36]);
    });
    for (const s of scene.asked) {
      const pos = worldOf(s.x, s.y, 3), q = cam.project(pos);
      add(pos, s.colour, 20, away ? 0.06 : 0.24, 0.3);
      const el = find("faint", s.id);
      if (el) place(el, q, s.x, s.y, !away);
    }
    if (view.adding === "found" && view.found) {
      const k = view.still ? 1 : clamp((time - foundAt) / 1.6, 0, 1);
      const p = cam.ray(f.width / 2, f.height * (f.phone ? 0.2 : 0.2), 5);
      add(p, view.found, 70 * (0.4 + 0.6 * k), k * 0.8);
      add(p, view.found, 190, k * 0.1);
    }

    const lit = new Set<string>();
    if (hovered.group) lit.add(hovered.group);
    if (view.group) lit.add(view.group);
    const about = hovered.id ?? view.open;
    if (about) for (const g of scene.groups) if (g.members.includes(about)) lit.add(g.id);
    lines.style.opacity = view.adding ? "0" : view.open ? "0.3" : "1";
    for (const link of links) {
      const p = scr.get(link.a), q = scr.get(link.b);
      if (!p || !q) continue;
      const dx = q.x - p.x, dy = q.y - p.y, L = Math.hypot(dx, dy) || 1, g = Math.min(14, L * 0.25);
      link.line.setAttribute("x1", (p.x + (dx / L) * g).toFixed(1));
      link.line.setAttribute("y1", (p.y + (dy / L) * g).toFixed(1));
      link.line.setAttribute("x2", (q.x - (dx / L) * g).toFixed(1));
      link.line.setAttribute("y2", (q.y - (dy / L) * g).toFixed(1));
      link.line.classList.toggle("on", lit.has(link.group));
    }

    const sides = placeNames(items, blocks, f.width, f.height);
    const taken: Box[] = [...blocks];
    for (const [i, item] of items.entries()) {
      const { label, alpha, set, gap } = named[i]!;
      const side = sides.get(item.key)!;
      set(side);
      label.style.opacity = side < 0 ? "0" : String(alpha);
      if (side >= 0) {
        const [dx, dy] = sideOffset(side, item.width, gap);
        label.style.transform = `translate(${dx.toFixed(1)}px,${dy.toFixed(1)}px)`;
        taken.push([item.x + dx, item.y + dy, item.x + dx + item.width, item.y + dy + 20]);
      }
    }
    // Each group's name sits in free sky near the middle of its stars.
    for (const group of scene.groups) {
      const el = find("cons", group.id);
      if (!el) continue;
      const points = group.members.flatMap((id) => { const s = stars.get(id), q = scr.get(id); return s && q ? [{ s, q }] : []; });
      const rx = points.reduce((a, p) => a + p.s.data.x, 0) / points.length, ry = points.reduce((a, p) => a + p.s.data.y, 0) / points.length;
      let x = points.reduce((a, p) => a + p.q.x, 0) / points.length, y = points.reduce((a, p) => a + p.q.y, 0) / points.length;
      if (points.length === 1) { x -= 46; y -= 34; }
      // A group spread all round has its middle where the orb is: its name stands just outside, on the same side.
      const clear = (f.phone ? 52 : 75) * 1.45;
      const off = Math.hypot(x - o.x, y - o.y);
      if (off < clear) {
        const [ux, uy] = off > 1 ? [(x - o.x) / off, (y - o.y) / off] : [0, -1];
        x = o.x + ux * clear; y = o.y + uy * clear;
      }
      place(el, { x, y }, rx - (points.length === 1 ? 0 : 0), ry, !away);
      const name = el.firstElementChild as HTMLElement | null;
      if (!name || away) continue;
      const w = name.offsetWidth;
      // Clear of names, stars and the orb: up, down, then to either side.
      const spots = [0, -110, 110].flatMap((sx) => [0, -26, 26, -52, 52, -78, 78].map((sy): [number, number] => [sx, sy]));
      const room = (sx: number, sy: number): boolean => {
        const box: Box = [x + sx - w / 2, y + sy - 11, x + sx + w / 2, y + sy + 11];
        return box[0] > 2 && box[2] < f.width - 2 && !taken.some((other) => overlaps(box, other))
          && ![...scr.values()].some((q) => overlaps(box, [q.x - 9, q.y - 9, q.x + 9, q.y + 9]));
      };
      const [sx, sy] = spots.find(([px, py]) => room(px, py)) ?? [0, 0];
      name.style.transform = `translate(calc(-50% + ${sx}px),${sy - 11}px)`;
      // Two group names shown at once do not lie on each other.
      if (lit.has(group.id)) taken.push([x + sx - w / 2, y + sy - 11, x + sx + w / 2, y + sy + 11]);
      el.classList.toggle("on", lit.has(group.id));
    }

    const ground = host.querySelector<SVGSVGElement>("svg.sky-ground");
    if (ground) ground.style.transform = `translate(${(clamp(cam.p.yaw.x + drift[0]!.x, -1.3, 1.3) * 90).toFixed(1)}px,${clamp((cam.p.pitch.x + drift[1]!.x) * 260, -30, 90).toFixed(1)}px)`;

    if (!gl || !field || !hero) return;
    const R = cam.rows;
    gl.begin({
      rotation: new Float32Array([R[0][0], R[0][1], R[0][2], R[1][0], R[1][1], R[1][2], R[2][0], R[2][1], R[2][2]]),
      cx: cam.p.cx.x, cy: cam.p.cy.x, f: cam.p.f.x, height: f.height, dim: view.open ? 0.55 : view.adding ? 0.6 : 1,
    });
    gl.points(field, { matrix: cam.matrix, time, dim: view.open ? 0.6 : 1, star: false });
    hero.put(heroData, n);
    gl.points(hero, { matrix: cam.matrix, time, dim: 1, star: true });
    gl.end();
  }

  /* ---------- the outside world ---------- */
  const visibility = (): void => { if (document.hidden) sleep(); else wake(); };
  document.addEventListener("visibilitychange", visibility);
  const seen = typeof IntersectionObserver === "function"
    ? new IntersectionObserver((entries) => { onScreen = entries.at(-1)!.isIntersecting; if (onScreen) wake(); else sleep(); })
    : null;
  seen?.observe(host);
  const lost = (event: Event): void => { event.preventDefault(); gl = null; field = hero = null; delete host.dataset.gl; };
  const restored = (): void => { build(); redraw(); };
  canvas.addEventListener("webglcontextlost", lost);
  canvas.addEventListener("webglcontextrestored", restored);
  const move = (event: PointerEvent): void => {
    const box = host.getBoundingClientRect();
    mouse[0] = clamp((event.clientX - box.left) / box.width - 0.5, -0.5, 0.5);
    mouse[1] = clamp((event.clientY - box.top) / box.height - 0.5, -0.5, 0.5);
    if (view.still) redraw();
  };
  const leave = (): void => { mouse[0] = mouse[1] = 0; };
  host.addEventListener("pointermove", move, { passive: true });
  host.addEventListener("pointerleave", leave);
  build();

  return {
    scene(next) {
      const before = scene;
      const old = stars;
      scene = next;
      const first = !camera;
      stars = new Map(next.stars.map((data): [string, Star] => {
        const was = old.get(data.id);
        const pos = worldOf(data.x, data.y, depthOf(data));
        const el = find("star", data.id);
        // Someone who was not here before arrives from where their request waited, or from beside you.
        let born = was?.born ?? null;
        if (!was && before && !view.still) {
          const comet = before.comets.find((c) => c.id === data.id);
          const from = comet && camera ? camera.ray(comet.x, comet.y, DEPTH - 1.4) : ([0, 0, 0] as Vec);
          born = { from, to: pos, at: 0 };
        }
        if (born) born.to = pos;
        return [data.id, { data, pos: born ? born.from : pos, el, label: el?.querySelector<HTMLElement>(".lb") ?? null, width: 0, side: was?.side ?? -1, seed: fraction(data.id) + 0.01, born }];
      }));
      thread();
      if (next.comets.length > (before?.comets.length ?? 0)) cometsAt = time;
      if (!camera) { camera = new Camera({ yaw: 0, pitch: 0, tx: 0, ty: 0, tz: 0, dist: DEPTH, f: next.field.phone ? 640 : 1100, cx: next.field.cx, cy: next.field.cy }); }
      if (!before || before.field.width !== next.field.width || before.field.height !== next.field.height) {
        size();
        camera.set(rest(), 4.2);
        camera.snap();
      }
      if (first) camera.snap();
      aim();
    },
    view(next) {
      const was = view;
      view = next;
      if (next.adding === "found" && was.adding !== "found") foundAt = time;
      if (next.covered) sleep();
      if (next.open !== was.open || next.adding !== was.adding || next.match !== was.match) aim();
      if (next.still && !was.still) camera?.snap();
      redraw();
    },
    hover(id, group) { hovered = { id, group }; redraw(); },
    pan(dx, dy) {
      const k = 0.0016 / look.zoom;
      look.yaw = clamp(look.yaw + dx * k, -0.75, 0.75);
      look.pitch = clamp(look.pitch - dy * k, -0.32, 0.32);
      camera?.set({ yaw: look.yaw, pitch: look.pitch }, 9);
      redraw();
    },
    zoom(by) {
      look.zoom = clamp(look.zoom * by, 0.85, 2.4);
      camera?.set({ f: rest().f }, 7);
      redraw();
    },
    home() { look.yaw = look.pitch = 0; look.zoom = 1; aim(); },
    destroy() {
      dead = true;
      sleep();
      seen?.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
      gl?.destroy();
      canvas.remove();
      lines.replaceChildren();
    },
  };
}
