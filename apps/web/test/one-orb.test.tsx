// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OneOrb, OneOrbProvider } from "../src/ui/OneOrb.tsx";

const box = (left: number, top: number, size: number) => ({ left, top, width: size, height: size, right: left + size, bottom: top + size, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

/** Two pages that each keep the orb somewhere else. */
let turn: () => void = () => {};
function Pages() {
  const [second, setSecond] = useState(false);
  turn = () => setSecond((s) => !s);
  return second
    ? <div key="private" data-page="private"><OneOrb size={296} /></div>
    : <section key="wallet" data-page="wallet"><OneOrb size={340} /></section>;
}

function setUp(reducedMotion: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reducedMotion && query.includes("reduce"), addEventListener() {}, removeEventListener() {} }));
  const animate = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.closest("[data-page=private]") ? box(100, 200, 296) : box(80, 20, 340);
  });
  render(<OneOrbProvider><Pages /></OneOrbProvider>);
  return animate;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
  document.documentElement.removeAttribute("data-orb-moving");
});

describe("the one orb of one's own money", () => {
  it("is the same element on both pages and glides from where it was", () => {
    const animate = setUp(false);
    const orb = document.querySelector("[data-page=wallet] .one-orb img")!;
    expect(animate).not.toHaveBeenCalled();
    act(() => turn());
    expect(document.querySelector("[data-page=private] .one-orb img")).toBe(orb);
    expect(document.querySelectorAll(".one-orb")).toHaveLength(1);
    expect(animate).toHaveBeenCalledTimes(1);
    act(() => turn());
    expect(document.querySelector("[data-page=wallet] .one-orb img")).toBe(orb);
    expect(animate).toHaveBeenCalledTimes(2);
  });

  it("is simply there where motion is reduced", () => {
    const animate = setUp(true);
    const orb = document.querySelector(".one-orb img")!;
    act(() => turn());
    expect(document.querySelector("[data-page=private] .one-orb img")).toBe(orb);
    expect(animate).not.toHaveBeenCalled();
    expect(document.documentElement.hasAttribute("data-orb-moving")).toBe(false);
  });
});
