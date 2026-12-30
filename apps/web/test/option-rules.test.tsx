// @vitest-environment jsdom
/**
 * LOCAL_UNIT. Pressing "Fill the form" on an options card: read once from POST /v1/assistant/turns/:turnId/options/:card.place,
 * cleared from the address, validated against groupId/mode/rulesHash and fillRules, never overwrites typed input (asks),
 * handles second press, reload, going back, another person's refusal, late answer after unmount, and rules changing mid-edit.
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import type { AssetTermsDto } from "@sync-stellar/schemas";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Draft } from "../src/lib/asset-groups-rules.ts";
import { setReviewedPools } from "../src/lib/asset-groups-terms.ts";
import { optionHref, optionRefIn, useOptionFill, useOptionRead, useOptionRef } from "../src/lib/option-rules.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { RulesForm } from "../src/views/asset-groups/RulesForm.tsx";
import { POOL } from "./asset-groups-fixtures.ts";
import { active, asked, click, HASH, on, page, RULES, useScreens, version } from "./asset-groups-screens-kit.tsx";
import { GROUP, json, OTHER } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();
afterEach(() => { setReviewedPools(null); });

const TURN = "22222222-2222-4222-8222-222222222222";
const CARD = "k_bcdfghjk_b";
const PRESS_PATH = new RegExp(`/v1/assistant/turns/${TURN}/options/${CARD}\\.[0-3]$`);

const okPressed = (over: Record<string, unknown> = {}) => ({
  ok: true,
  groupId: GROUP,
  coin: "USDC",
  mode: "MIXED",
  rulesHash: RULES,
  name: "40% in cash",
  worst: "Up to all 120 USDC lent can be lost or stuck.",
  morePower: true,
  changes: [
    { rule: "minLiquidBps", coin: "USDC", bps: 4_000, from: "option" },
    { rule: "agentDays", days: 30, from: "option" },
  ],
  ...over,
});

const text = () => document.body.textContent ?? "";
const says = (words: string) => waitFor(() => expect(text()).toContain(words));
const pressCalls = () => asked.filter((a) => a.method === "POST" && PRESS_PATH.test(a.path));
const submit = () => document.querySelector<HTMLButtonElement>('.rules-actions button[type="submit"]')!;
const openOption = (place = 3) => {
  location.hash = optionHref(GROUP, TURN, CARD, place);
  page("rules");
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("option reference helpers", () => {
  it("builds and parses option hashes and refuses malformed ones", () => {
    const href = optionHref(GROUP, TURN, CARD, 3);
    expect(href).toBe(`#/g/${GROUP}/mandate?option=${TURN}.${CARD}.3`);
    expect(optionRefIn(href)).toEqual({ turnId: TURN, cardRef: CARD, place: 3, raw: `${TURN}.${CARD}.3` });
    expect(optionRefIn(`#/g/${GROUP}/mandate?option=bad`)).toBeNull();
    expect(optionRefIn(`#/g/${GROUP}/mandate?option=${TURN}.${CARD}.4`)).toBeNull();
    expect(optionRefIn(`#/g/${GROUP}/mandate`)).toBeNull();
  });
});

describe("the rules form, opened from an options card", () => {
  it("POSTs empty body with idempotency key, clears the address, fills with fillRules, shows option banner and proposes nothing", async () => {
    on("POST", PRESS_PATH, () => json(okPressed()));
    openOption(3);
    await says("40% in cash");
    const call = pressCalls()[0]!;
    expect(call.body).toEqual({});
    expect(new Headers(call.headers as HeadersInit).get("idempotency-key")).toBeTruthy();
    expect(text()).toContain("Up to all 120 USDC lent can be lost or stuck.");
    expect(text()).toContain("More power for the agent than today's rules");
    const keptRow = within(screen.getByRole("list", { name: "What the agent may do with USDC" })).getByText("Always keep in cash").closest("li")!;
    expect(keptRow.textContent).toContain("40%");
    expect(location.hash).toBe(`#/g/${GROUP}/mandate`);
    expect(pressCalls()).toHaveLength(1);
    expect(asked.filter((a) => a.method === "POST" && !PRESS_PATH.test(a.path))).toEqual([]);
    expect(submit().textContent).not.toBe("No changes");
  });

  it("shows how long the agent may act, which an option always sets, and counts it as a change", async () => {
    on("POST", PRESS_PATH, () => json(okPressed({ changes: [{ rule: "agentDays", days: 30, from: "option" }] })));
    openOption(3);
    await says("40% in cash");
    const row = screen.getByText("The agent may act for").closest("li")!;
    expect(row.textContent).toContain("30 days");
    expect(submit().textContent).toBe("1 change");
  });

  it("shows the coin the option is about", async () => {
    on("POST", PRESS_PATH, () => json(okPressed({ coin: "XLM", changes: [{ rule: "minLiquidBps", coin: "XLM", bps: 4_000, from: "option" }] })));
    openOption(3);
    await says("40% in cash");
    // The option's own line comes first and the coin is turned to right after it.
    expect((await screen.findByRole("list", { name: "What the agent may do with XLM" })).textContent).toContain("40%");
    expect(screen.queryByRole("list", { name: "What the agent may do with USDC" })).toBeNull();
  });

  it("shows the server sentence and fills nothing when the server refuses (e.g. another person's answer)", async () => {
    on("POST", PRESS_PATH, () => json({ ok: false, reason: "NOT_FOUND", sentence: "That option could not be found." }));
    openOption(3);
    await says("That option could not be found.");
    expect(location.hash).toBe(`#/g/${GROUP}/mandate`);
    expect(text()).not.toContain("More power for the agent than today's rules");
    expect(pressCalls()).toHaveLength(1);
  });

  it("leaves no form open behind a refused press: the reason is on the page, and Change still opens a clean one", async () => {
    on("POST", PRESS_PATH, () => json({ ok: false, reason: "SPENT", sentence: "That option can no longer be used." }));
    openOption(3);
    await says("That option can no longer be used.");
    expect(document.querySelector(".rules-form")).toBeNull();
    expect(text()).toContain("What we agreed");
    await click("Change the rules");
    expect(document.querySelector(".rules-form")).not.toBeNull();
    expect(text()).not.toContain("That option can no longer be used.");
    expect(submit().textContent).toBe("No changes");
  });

  it("keeps what was typed while the press was on its way, and says the refusal above it", async () => {
    const held = deferred<Response>();
    on("POST", PRESS_PATH, () => held.promise);
    openOption(3);
    await says("Reading this option");
    await click(/Always keep in cash/);
    const input = await screen.findByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "25");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      held.resolve(json({ ok: false, reason: "SPENT", sentence: "That option can no longer be used." }));
      await held.promise;
    });
    await says("That option can no longer be used.");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ }).value).toBe("25");
  });

  it.each([
    ["a place no card has", `${TURN}.${CARD}.99`],
    ["a cut-off reference", `${TURN}.${CARD}`],
  ])("says in one sentence that a link with %s points to nothing, and asks the server nothing", async (_what, ref) => {
    location.hash = `#/g/${GROUP}/mandate?option=${ref}`;
    page("rules");
    await says("This link does not point to an option, so nothing was filled in.");
    expect(location.hash).toBe(`#/g/${GROUP}/mandate`);
    expect(document.querySelector(".rules-form")).toBeNull();
    expect(pressCalls()).toHaveLength(0);
  });

  it.each([
    ["another groupId", okPressed({ groupId: OTHER })],
    ["another mode", okPressed({ mode: "USDC_ONLY" })],
    ["another rulesHash", okPressed({ rulesHash: "9".repeat(64) })],
  ])("says 'This has changed, look again.' and fills nothing for %s", async (_what, body) => {
    on("POST", PRESS_PATH, () => json(body));
    openOption(3);
    await says("This has changed, look again.");
    expect(submit().textContent).toBe("No changes");
    expect(text()).not.toContain("40% in cash");
  });

  it("fills nothing (all or nothing) if fillRules refuses any change", async () => {
    setReviewedPools([]);
    on("POST", PRESS_PATH, () => json(okPressed({
      changes: [
        { rule: "minLiquidBps", coin: "USDC", bps: 4_000, from: "option" },
        { rule: "poolShareBps", coin: "USDC", pool: POOL, bps: 6_000, from: "option" },
      ],
    })));
    openOption(3);
    await says("This form could not be filled. Nothing is filled in.");
    expect(submit().textContent).toBe("No changes");
    expect(text()).not.toContain("40% in cash");
  });

  it("does not overwrite a form the person has typed into, and asks whether to replace or keep", async () => {
    const held = deferred<Response>();
    on("POST", PRESS_PATH, () => held.promise);
    openOption(3);
    await says("Reading this option");
    // User starts editing before answer returns
    await click(/Always keep in cash/);
    const input = await screen.findByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "25");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      held.resolve(json(okPressed()));
      await held.promise;
    });
    await says("Replace with this option");
    // Still 25, never overwritten automatically
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ }).value).toBe("25");
    await click("Keep what I typed");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ }).value).toBe("25");
    expect(text()).not.toContain("More power for the agent than today's rules");
  });

  it("replaces typed values when the user explicitly presses Replace with this option", async () => {
    const held = deferred<Response>();
    on("POST", PRESS_PATH, () => held.promise);
    openOption(3);
    await says("Reading this option");
    await click(/Always keep in cash/);
    const input = await screen.findByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "25");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      held.resolve(json(okPressed()));
      await held.promise;
    });
    await click("Replace with this option");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ }).value).toBe("40");
    expect(text()).toContain("40% in cash");
  });

  it("does not ask again on reload or going back because the option reference is removed from the address", async () => {
    on("POST", PRESS_PATH, () => json(okPressed()));
    openOption(3);
    await says("40% in cash");
    expect(location.hash).toBe(`#/g/${GROUP}/mandate`);
    expect(pressCalls()).toHaveLength(1);
    // Simulate reload / going back with the current hash
    page("rules");
    await waitFor(() => expect(text()).toContain("What we agreed"));
    expect(pressCalls()).toHaveLength(1);
  });

  it("asks the server again on a second press of the option link", async () => {
    let calls = 0;
    on("POST", PRESS_PATH, () => {
      calls++;
      return json(okPressed({ name: calls === 1 ? "40% in cash" : "70% in cash", morePower: false }));
    });
    openOption(3);
    await says("40% in cash");
    expect(calls).toBe(1);
    // Second press navigates to the same option link while mounted
    await act(async () => {
      location.hash = optionHref(GROUP, TURN, CARD, 3);
      dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await says("70% in cash");
    expect(calls).toBe(2);
  });

  it("ignores an answer that arrives after the page was left", async () => {
    const held = deferred<Response>();
    on("POST", PRESS_PATH, () => held.promise);
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    location.hash = optionHref(GROUP, TURN, CARD, 3);
    const view = page("rules");
    await says("Reading this option");
    view.unmount();
    await act(async () => {
      held.resolve(json(okPressed()));
      await held.promise;
    });
    expect(consoleErr).not.toHaveBeenCalled();
    consoleErr.mockRestore();
  });

  it("does not open the form when rules are already waiting to be signed", async () => {
    on("POST", PRESS_PATH, () => json(okPressed()));
    on("GET", /\/terms$/, () => json({ active, proposal: version(2, { state: "PENDING" }), vault: null }));
    openOption(3);
    await says("Rules are already waiting to be signed, so the form was not opened.");
    expect(document.querySelector(".rules-form")).toBeNull();
  });

  it("handles rules changing while the filled form is open (untouched resets, typed warns)", async () => {
    function Harness() {
      const [from, setFrom] = useState<AssetTermsDto>({ ...active, hash: RULES });
      const [step, setStep] = useState(0);
      const [kept, setKept] = useState<Draft>();
      const ref = useOptionRef();
      const read = useOptionRead(ref);
      const fill = useOptionFill({ read, groupId: GROUP, mode: "MIXED", from, now: Date.now(), put: setKept });
      const move = () => {
        const next = step + 1;
        setStep(next);
        setFrom({ ...active, hash: next === 1 ? HASH : "66".repeat(32) });
      };
      return (
        <>
          <button type="button" onClick={move}>Rules moved</button>
          <RulesForm mode="MIXED" from={from} pricedDeployed={false} onPropose={() => {}} onCancel={() => {}}
            optionAsked={fill.asked} {...(kept ? { draft: kept } : {})} onDraft={(next) => { fill.touched(); setKept(next); }} />
        </>
      );
    }
    on("POST", PRESS_PATH, () => json(okPressed()));
    location.hash = optionHref(GROUP, TURN, CARD, 3);
    render(<Harness />);
    await says("40% in cash");
    await click("Rules moved");
    await says("The group's rules have changed since this was made. Nothing is filled in.");
    expect(submit().textContent).toBe("No changes");

    // Now test dirty case: type then move rules
    on("POST", PRESS_PATH, () => json(okPressed({ rulesHash: HASH })));
    await act(async () => {
      location.hash = optionHref(GROUP, TURN, CARD, 3);
      dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await says("40% in cash");
    await click(/Always keep in cash/);
    const input = await screen.findByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "35");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Rules moved");
    await says("The group's rules have changed since this was filled. Check every figure.");
    expect(text()).toContain("35%");
    void TOKENS;
  });
});
