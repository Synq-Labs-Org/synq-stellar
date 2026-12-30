// @vitest-environment jsdom
/** The living orb: the picture first and always underneath, the glass over it only where it can truly be drawn. */
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { LiveOrbOptions } from "../src/lib/live-orb.ts";

interface Made { options: LiveOrbOptions; destroyed: boolean; resize: ReturnType<typeof vi.fn>; press: ReturnType<typeof vi.fn>; pointer: ReturnType<typeof vi.fn>; setLook: ReturnType<typeof vi.fn> }
let made: Made[] = [];
let imports = 0;

/** An engine that draws nothing and records what is asked of it. */
const engine = (create: (options: LiveOrbOptions) => unknown = () => undefined) => () => {
  imports++;
  return {
    createLiveOrb: (_canvas: HTMLCanvasElement, options: LiveOrbOptions) => {
      if (create(options) === null) return null;
      const one: Made = { options, destroyed: false, resize: vi.fn(), press: vi.fn(), pointer: vi.fn(), setLook: vi.fn() };
      made.push(one);
      return { ...one, setVelocity: vi.fn(), destroy: () => { one.destroyed = true; } };
    },
  };
};

/** A fresh copy of the component each time, so that it has not yet asked for its engine. */
async function orbs(create?: (options: LiveOrbOptions) => unknown) {
  vi.doMock("../src/lib/live-orb.ts", engine(create));
  return await import("../src/ui/Orb.tsx");
}
const reducedMotion = (matches: boolean) => {
  const listeners = new Set<() => void>();
  const media = { matches, addEventListener: (_: string, l: () => void) => listeners.add(l), removeEventListener: (_: string, l: () => void) => listeners.delete(l) };
  vi.stubGlobal("matchMedia", () => media);
  return (next: boolean) => { media.matches = next; listeners.forEach((l) => l()); };
};
const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 20)));
const host = () => document.querySelector<HTMLElement>(".orb-live")!;
const picture = () => host().querySelector("img")!;

beforeEach(() => { made = []; imports = 0; vi.resetModules(); vi.stubGlobal("WebGLRenderingContext", class {}); reducedMotion(false); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.doUnmock("../src/lib/live-orb.ts"); vi.restoreAllMocks(); });

describe("the living orb", () => {
  it("does not ask for its engine until a large orb is shown", async () => {
    const { Orb } = await orbs();
    render(<><Orb look="halo" size={36} /><Orb look="sea" size={340} spin /></>);
    await settle();
    expect(imports).toBe(0);
    expect(document.querySelectorAll("img.orb")).toHaveLength(2);
    expect(document.querySelector("canvas")).toBeNull();
    cleanup();
    render(<Orb look="halo" size={340} live />);
    await waitFor(() => expect(made).toHaveLength(1));
    expect(imports).toBe(1);
  });

  it("draws the picture first, hides it only while the glass is drawn and brings it back", async () => {
    const { Orb } = await orbs();
    render(<Orb look="ember" size={340} spin live />);
    expect(picture().getAttribute("src")).toContain("ember-1000");
    expect(picture().className).toBe("orb-spin");
    expect(host().hasAttribute("data-live")).toBe(false);
    await waitFor(() => expect(made).toHaveLength(1));
    expect(made[0]!.options.size).toBe(272);
    act(() => made[0]!.options.onLive(true));
    expect(host().hasAttribute("data-live")).toBe(true);
    act(() => made[0]!.options.onLive(false));
    expect(host().hasAttribute("data-live")).toBe(false);
    expect(picture()).toBeTruthy();
  });

  it("changes the look of the same glass, and blends the pictures beneath it", async () => {
    const { Orb } = await orbs();
    const view = render(<Orb look="halo" size={340} spin live />);
    await waitFor(() => expect(made).toHaveLength(1));
    view.rerender(<Orb look="violet" size={340} spin live />);
    expect(made).toHaveLength(1);
    expect(made[0]!.destroyed).toBe(false);
    expect(made[0]!.setLook).toHaveBeenLastCalledWith("violet");
    const [was, now] = [...host().querySelectorAll("img")];
    expect([was!.className, was!.getAttribute("src")!.includes("halo")]).toEqual(["orb-was", true]);
    expect([now!.className, now!.getAttribute("src")!.includes("violet")]).toEqual(["orb-spin orb-in", true]);
    expect(document.querySelectorAll("canvas")).toHaveLength(1);
  });

  it("keeps the picture where there is no WebGL, without loading anything", async () => {
    vi.stubGlobal("WebGLRenderingContext", undefined);
    const { Orb } = await orbs();
    render(<Orb look="halo" size={340} spin live />);
    await settle();
    expect(imports).toBe(0);
    expect(picture()).toBeTruthy();
    expect(host().hasAttribute("data-live")).toBe(false);
  });

  it("keeps the picture, and no canvas, where the engine cannot draw", async () => {
    const { Orb } = await orbs(() => null);
    render(<Orb look="halo" size={340} live />);
    await waitFor(() => expect(imports).toBe(1));
    await settle();
    expect(document.querySelector("canvas")).toBeNull();
    expect(host().hasAttribute("data-live")).toBe(false);
  });

  it("keeps the picture where the engine fails to load", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("../src/lib/live-orb.ts", () => { throw new Error("chunk gone"); });
    const { Orb } = await import("../src/ui/Orb.tsx");
    render(<Orb look="halo" size={340} live />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(picture()).toBeTruthy();
    expect(document.querySelector("canvas")).toBeNull();
  });

  it("keeps the picture where the engine throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { Orb } = await orbs(() => { throw new Error("no"); });
    render(<Orb look="halo" size={340} live />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(picture()).toBeTruthy();
    expect(host().hasAttribute("data-live")).toBe(false);
  });

  it("is the picture alone where motion is reduced, and stops as soon as that is asked", async () => {
    const set = reducedMotion(true);
    const { Orb } = await orbs();
    render(<Orb look="halo" size={340} spin live />);
    await settle();
    expect(imports).toBe(0);
    act(() => set(false));
    await waitFor(() => expect(made).toHaveLength(1));
    act(() => made[0]!.options.onLive(true));
    act(() => set(true));
    expect(made[0]!.destroyed).toBe(true);
    expect(document.querySelector("canvas")).toBeNull();
    expect(host().hasAttribute("data-live")).toBe(false);
  });

  it("leaves one orb running under strict mode and nothing behind after many visits", async () => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const { Orb } = await orbs();
    for (let visit = 0; visit < 12; visit++) {
      const view = render(<StrictMode><Orb look="halo" size={340} live /></StrictMode>);
      await waitFor(() => expect(made.filter((m) => !m.destroyed)).toHaveLength(1));
      expect(document.querySelectorAll("canvas")).toHaveLength(1);
      view.unmount();
      expect(made.filter((m) => !m.destroyed)).toHaveLength(0);
    }
    const pointers = (calls: unknown[][]) => calls.filter(([type]) => String(type).startsWith("pointer")).length;
    expect(pointers(added.mock.calls)).toBeGreaterThan(0);
    expect(pointers(removed.mock.calls)).toBe(pointers(added.mock.calls));
  });

  it("ripples only for a press on the orb or on what is written over it, and is drawn at the size it is shown", async () => {
    const { Orb } = await orbs();
    const view = render(<><button><Orb look="halo" size={340} live /><span id="figure">12</span></button><div id="cover">over it</div></>);
    await waitFor(() => expect(made).toHaveLength(1));
    host().getBoundingClientRect = () => ({ left: 0, top: 0, width: 340, height: 340 }) as DOMRect;
    const press = (id: string, at: number) => document.getElementById(id)!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: at, clientY: at }));
    press("cover", 170);
    press("figure", 4);
    expect(made[0]!.press).not.toHaveBeenCalled();
    press("figure", 170);
    expect(made[0]!.press).toHaveBeenCalledTimes(1);
    view.rerender(<><button><Orb look="halo" size={340} zoom={0.5} live /><span id="figure">12</span></button><div id="cover">over it</div></>);
    expect(made[0]!.resize).toHaveBeenLastCalledWith(136);
  });
});

/* The engine itself, over a stand-in for WebGL: what it does with frames, the context and failures. */
describe("the living orb's engine", () => {
  let frames: FrameRequestCallback[] = [];
  let contexts = 0;
  let draws = 0;
  let lost = false;
  let fail = false;
  /** Each frame's first colour of the look, as the shader is given it. */
  let colour: number[][] = [];
  let atlas: HTMLCanvasElement;
  const run = (times = 1) => { for (let i = 0; i < times; i++) frames.splice(0).forEach((f) => f(performance.now())); };

  beforeEach(() => {
    frames = []; contexts = 0; draws = 0; lost = false; fail = false; colour = [];
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => { frames.push(f); return frames.length; });
    vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
    vi.stubGlobal("IntersectionObserver", undefined);
    const gl = new Proxy({ getUniformLocation: (_: unknown, name: string) => name, uniform3f: (name: string, ...values: number[]) => { if (name === "A") colour.push(values); },
      isContextLost: () => lost, getShaderParameter: () => true, getProgramParameter: () => true,
      drawArrays: () => { if (fail) throw new Error("driver"); draws++; } } as Record<string, unknown>,
      { get: (target, key: string) => target[key] ?? (/^[A-Z_]+$/.test(key) ? 1 : () => ({})) });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement, kind: string) {
      if (kind === "2d") return { drawImage() {} } as unknown as CanvasRenderingContext2D;
      if (kind !== "webgl2") return null;
      contexts++; atlas = vi.mocked(HTMLCanvasElement.prototype.getContext).mock.contexts.at(-1) as HTMLCanvasElement;
      return gl as unknown as RenderingContext;
    } as never);
  });

  const load = async () => (await vi.importActual<typeof import("../src/lib/live-orb.ts")>("../src/lib/live-orb.ts")).createLiveOrb;
  const options = (onLive = vi.fn()) => ({ look: "halo" as const, size: 272, seed: 0, onLive });

  it("shares one context, and asks for no frame once the last orb has gone", async () => {
    const create = await load();
    for (let visit = 0; visit < 20; visit++) {
      const canvases = [document.createElement("canvas"), document.createElement("canvas")];
      const all = canvases.map((canvas) => create(canvas, options())!);
      run(2);
      expect(canvases[0]!.width).toBeGreaterThan(0);
      all.forEach((orb) => orb.destroy());
      expect(frames).toHaveLength(0);
      expect(atlas.width).toBe(1);
      expect(canvases[0]!.width).toBe(0);
    }
    expect(contexts).toBe(1);
  });

  it("gives the picture back when the context is lost, and takes over again when it returns", async () => {
    const create = await load();
    const onLive = vi.fn();
    create(document.createElement("canvas"), options(onLive));
    run();
    expect(onLive).toHaveBeenLastCalledWith(true);
    lost = true;
    atlas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    expect(onLive).toHaveBeenLastCalledWith(false);
    const drawn = draws;
    run(3);
    expect(draws).toBe(drawn);
    lost = false;
    atlas.dispatchEvent(new Event("webglcontextrestored"));
    run();
    expect(onLive).toHaveBeenLastCalledWith(true);
  });

  it("sizes both sides of a canvas that needs the width it was born with", async () => {
    const create = await load();
    const canvas = document.createElement("canvas");
    // A new canvas is 300 by 150; an orb 240 across is drawn 300 square on a plain screen.
    const orb = create(canvas, { ...options(), size: 240 })!;
    run();
    expect([canvas.width, canvas.height]).toEqual([300, 300]);
    orb.destroy();
  });

  it("takes on another look over a moment, not at once", async () => {
    const create = await load();
    const orb = create(document.createElement("canvas"), options())!;
    let now = 1000;
    const frame = () => { now += 50; frames.splice(0).forEach((f) => f(now)); };
    frame();
    const halo = colour.at(-1)!;
    orb.setLook("abyss");
    frame();
    const early = colour.at(-1)!;
    for (let i = 0; i < 6; i++) frame();
    const middle = colour.at(-1)!;
    for (let i = 0; i < 12; i++) frame();
    const abyss = colour.at(-1)!;
    expect(abyss).toEqual([0.02, 0.08, 0.95]);
    expect(early[2]!).toBeLessThan(halo[2]! + 0.05);
    expect(middle[2]!).toBeGreaterThan(halo[2]! + 0.1);
    expect(middle[2]!).toBeLessThan(abyss[2]! - 0.1);
    orb.destroy();
  });

  it("draws nothing while the tab is hidden", async () => {
    const create = await load();
    create(document.createElement("canvas"), options());
    run();
    const drawn = draws;
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    run(5);
    expect(draws).toBe(drawn);
    expect(frames).toHaveLength(0);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(frames).toHaveLength(1);
  });

  it("gives every picture back and stops on an unforeseen error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const create = await load();
    const onLive = vi.fn();
    create(document.createElement("canvas"), options(onLive));
    run();
    fail = true;
    frames.splice(0).forEach((f) => f(performance.now() + 100));
    expect(onLive).toHaveBeenLastCalledWith(false);
    expect(warn).toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    expect(create(document.createElement("canvas"), options())).toBeNull();
  });
});
