// @vitest-environment jsdom
/**
 * LOCAL_UNIT. The Orbit options card: every figure comes finished from the server, money uses whole-atom helpers,
 * null reads "Not known" with no orb drawn from it, mayLend shows on row 0, and keyboard navigation matches a radiogroup.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { options as baseOptions } from "../../../packages/assistant/test/cards-kit.ts";
import { makeCard, type CardDraft } from "../../../packages/assistant/src/check/index.ts";
import type { TurnSalt } from "../../../packages/assistant/src/shapes/index.ts";
import { readAnswer, type CardOf } from "../src/lib/assistant.ts";
import { OptionsCard } from "../src/views/assistant/cards/OptionsCard.tsx";
import { ALL_OPTION_STORY_CARDS } from "../src/views/assistant/cards/options-story-data.ts";

const GROUP = "11111111-1111-4111-8111-111111111111";
const TURN = "22222222-2222-4222-8222-222222222222";

const made = (card: CardOf<"OPTIONS">): CardOf<"OPTIONS"> => {
  const { type, net, title, body, source } = card;
  return makeCard(structuredClone({ type, net, title, body, source }) as CardDraft, "bcdfghjk" as TurnSalt, 0) as CardOf<"OPTIONS">;
};

const usdc = (whole: bigint) => String(whole * 10_000_000n);

function makeOptions(mutate?: (card: CardOf<"OPTIONS">) => void): CardOf<"OPTIONS"> {
  const card = baseOptions() as CardOf<"OPTIONS">;
  card.body.options = [
    {
      kind: "NOW",
      name: "Leave it as it is",
      share: null,
      asked: null,
      cash: "In cash: 200 USDC",
      lent: "Lent to the pool: 0 USDC",
      added: "Nothing is added: nothing is lent.",
      ifRateZero: "Adds 0 USDC if the rate falls to 0.",
      worst: "Nothing is lent, so nothing can be lost in the pool.",
      takeBack: "200 USDC could be taken back at once now.",
      changes: [],
      rules: "AS_NOW",
      figures: { cashBps: 10_000, cash: usdc(200n), lent: "0", mayLend: "0", atRisk: "0" },
    },
    {
      kind: "STEP",
      name: "90% in cash",
      share: 9_000,
      asked: null,
      cash: "In cash: 180 USDC",
      lent: "Lent to the pool: 20 USDC",
      added: "Adds 0.0001 USDC in 30 days if today's rate never changed.",
      ifRateZero: "Adds 0 USDC if the rate falls to 0.",
      worst: "Up to all 20 USDC lent can be lost or stuck.",
      takeBack: "200 USDC could be taken back at once now.",
      changes: ["Keep at least 90% of the USDC as cash (now 100%)."],
      rules: "NEW",
      figures: { cashBps: 9_000, cash: usdc(180n), lent: usdc(20n), mayLend: "0", atRisk: usdc(20n) },
    },
    {
      kind: "STEP",
      name: "70% in cash",
      share: 7_000,
      asked: null,
      cash: "In cash: 140 USDC",
      lent: "Lent to the pool: 60 USDC",
      added: "Adds 0.0002 USDC in 30 days if today's rate never changed.",
      ifRateZero: "Adds 0 USDC if the rate falls to 0.",
      worst: "Up to all 60 USDC lent can be lost or stuck.",
      takeBack: "200 USDC could be taken back at once now.",
      changes: ["Keep at least 70% of the USDC as cash (now 100%)."],
      rules: "NEW",
      figures: { cashBps: 7_000, cash: usdc(140n), lent: usdc(60n), mayLend: "0", atRisk: usdc(60n) },
    },
    {
      kind: "ASKED",
      name: "40% in cash",
      share: 4_000,
      asked: { by: "Ada", wrote: "40%" },
      cash: "In cash: 80 USDC",
      lent: "Lent to the pool: 120 USDC",
      added: "Adds 0.0005 USDC in 30 days if today's rate never changed.",
      ifRateZero: "Adds 0 USDC if the rate falls to 0.",
      worst: "Up to all 120 USDC lent can be lost or stuck.",
      takeBack: "200 USDC could be taken back at once now.",
      changes: ["Keep at least 40% of the USDC as cash (now 100%)."],
      rules: "MORE_POWER",
      figures: { cashBps: 4_000, cash: usdc(80n), lent: usdc(120n), mayLend: "0", atRisk: usdc(120n) },
    },
  ];
  card.body.notes = ["Counted from the day the rules are signed, on what the group holds now."];
  mutate?.(card);
  const built = made(card);
  // Ensure every fixture card passes readAnswer's strict schema.
  const wrapped = readAnswer({
    outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [], unknown: [], buttons: [], searched: [], catchUp: null, closing: null,
    cards: [built],
  });
  expect(wrapped, "fixture card must pass strict schema").not.toBeNull();
  return built;
}

afterEach(cleanup);

describe("OptionsCard (Orbit look)", () => {
  it("starts on Leave it as it is, shows frame lines, and keeps earnings behind More", () => {
    const card = makeOptions();
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);

    // Frame header and footer
    expect(container.textContent).toContain("Test money");
    expect(container.textContent).toContain("Stellar test network");
    expect(container.textContent).toContain("At most a tenth is lent in a day.");
    expect(container.textContent).toContain("Sync doesn't give advice. That choice is yours.");

    // Radiogroup with server order preserved
    const group = screen.getByRole("radiogroup", { name: /keep in cash/i });
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(4);
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
    expect(radios[0]!.textContent).toContain("100%");
    expect(radios[0]!.textContent).toContain("Leave it as it is");
    expect(radios[1]!.textContent).toContain("90%");
    expect(radios[2]!.textContent).toContain("70%");
    expect(radios[3]!.textContent).toContain("40%");
    expect(radios[3]!.textContent).toContain("Ada asked");
    expect(radios[3]!.textContent).toContain("More power");

    // Empty pool station, no "may lend" line when mayLend is 0
    expect(container.textContent).toContain("Blend pool");
    expect(container.textContent).toContain("nothing lent");
    expect(container.textContent).not.toContain("Today's rules let the agent lend");
    expect(screen.queryByRole("link", { name: "Fill the form" })).toBeNull();

    // Earnings and "if the rate falls to 0" stand only inside closed <details> (More)
    const details = container.querySelector("details.sync-more")!;
    expect(details.hasAttribute("open")).toBe(false);
    expect(details.textContent).toContain("if the rate falls to 0");
    expect(details.textContent).toContain("Adds 0.0005 USDC");
    // Not in the visible summary outside <details>
    const clone = container.cloneNode(true) as HTMLElement;
    for (const d of clone.querySelectorAll("details")) d.remove();
    expect(clone.textContent).not.toContain("if the rate falls to 0");
    expect(clone.textContent).not.toContain("Adds 0.000");
  });

  it("shows mayLend risk on row 0 and beside the picture when rules already allow lending", () => {
    const card = makeOptions((c) => {
      c.body.options[0]!.figures = {
        cashBps: 10_000, cash: usdc(200n), lent: "0", mayLend: usdc(80n), atRisk: usdc(80n),
      };
      c.body.options[0]!.worst = "Nothing is lent now. Today's rules let the agent lend up to 80 USDC of what the group holds now, and all of that can be lost or stuck.";
    });
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    const radios = screen.getAllByRole("radio");
    expect(radios[0]!.textContent).toContain("80");
    expect(container.textContent).toContain("Today's rules let the agent lend 80 USDC");
  });

  it("shows Would go to Blend pool, amber MORE_POWER line, and Fill the form link when an option is picked", async () => {
    const user = userEvent.setup();
    const card = makeOptions();
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    const radios = screen.getAllByRole("radio");
    await user.click(radios[3]!);

    expect(radios[3]!.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Would go to Blend pool");
    expect(container.textContent).toContain("could be lost or stuck");
    expect(container.textContent).toContain("Everybody signs before anything changes.");
    expect(container.textContent).toContain("More power for the agent than today's rules");

    const fill = screen.getByRole("link", { name: "Fill the form" });
    expect(fill.getAttribute("href")).toBe(`#/g/${GROUP}/mandate?option=${TURN}.${card.ref}.3`);

    // Must not say "Lent" for something nobody signed (outside More)
    const clone = container.cloneNode(true) as HTMLElement;
    for (const d of clone.querySelectorAll("details")) d.remove();
    expect(clone.textContent).not.toMatch(/\bLent\b/);
  });

  it("shows NEW rules without the amber MORE_POWER warning", async () => {
    const user = userEvent.setup();
    const card = makeOptions();
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    const radios = screen.getAllByRole("radio");
    expect(radios[1]!.textContent).toContain("New rules");
    await user.click(radios[1]!);

    expect(container.textContent).not.toContain("More power for the agent than today's rules");
    expect(screen.getByRole("link", { name: "Fill the form" }).getAttribute("href"))
      .toBe(`#/g/${GROUP}/mandate?option=${TURN}.${card.ref}.1`);
  });

  it("hides Fill the form when turnId is null", async () => {
    const user = userEvent.setup();
    const card = makeOptions();
    render(<OptionsCard card={card} turnId={null} groupId={GROUP} />);
    await user.click(screen.getAllByRole("radio")[3]!);
    expect(screen.queryByRole("link", { name: "Fill the form" })).toBeNull();
  });

  it("says the full worst sentence in plain sight when atRisk is above lent on a step", async () => {
    const user = userEvent.setup();
    const stuckSentence = "Up to 150 USDC can be lost or stuck, more than the 120 USDC it lends: the pool cannot give it back now.";
    const card = makeOptions((c) => {
      c.body.options[3]!.figures = {
        cashBps: 4_000, cash: usdc(80n), lent: usdc(120n), mayLend: "0", atRisk: usdc(150n),
      };
      c.body.options[3]!.worst = stuckSentence;
    });
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    await user.click(screen.getAllByRole("radio")[3]!);

    const clone = container.cloneNode(true) as HTMLElement;
    for (const d of clone.querySelectorAll("details")) d.remove();
    expect(clone.textContent).toContain(stuckSentence);
  });

  it("shows only the current picture and reason with no radiogroup when there is only one option", () => {
    const card = makeOptions((c) => {
      c.body.options = [c.body.options[0]!];
      c.body.reason = "No reviewed pool takes this coin right now.";
      c.body.pace = null;
    });
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(container.textContent).toContain("No reviewed pool takes this coin right now.");
    expect(screen.queryByRole("link", { name: "Fill the form" })).toBeNull();
  });

  it("writes Not known for null figures and never draws orbs from unknown figures", () => {
    const card = makeOptions((c) => {
      c.body.options[0]!.figures = { cashBps: null, cash: null, lent: null, mayLend: null, atRisk: null };
      c.body.options[0]!.cash = "In cash: not known";
      c.body.options[0]!.lent = "Lent to the pool: not known";
      c.body.options[0]!.worst = "How much could be lost is not known.";
    });
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    expect(container.textContent).toContain("Not known");
    expect(container.querySelector(".opt-orb-cash")).toBeNull();
    expect(container.querySelector(".opt-orb-lent")).toBeNull();
    expect(container.querySelector(".opt-unknown")).not.toBeNull();
  });

  it("formats long amounts with full exact digits from atoms and keeps no truncation", () => {
    const exactAtoms = "124800005512345"; // 12,480,000.5512345
    const card = makeOptions((c) => {
      c.body.options[0]!.figures = { cashBps: 10_000, cash: exactAtoms, lent: "0", mayLend: "0", atRisk: "0" };
      c.body.options[1]!.figures = { cashBps: 9_000, cash: "112320004961111", lent: "12480000551234", mayLend: "0", atRisk: "12480000551234" };
      c.body.options[3]!.asked = { by: "Maximilian-Bartholomew-Example-Long-Name", wrote: "40%" };
    });
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    expect(container.textContent).toContain("12,480,000.5512345");
    expect(container.textContent).toContain("1,248,000.0551234");
    expect(container.textContent).toContain("Maximilian-Bartholomew-Example-Long-Name asked");
  });

  it("supports arrow keys, roving tabindex, and Escape back to Leave it as it is", async () => {
    const card = makeOptions();
    render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    const radios = screen.getAllByRole("radio");
    radios[0]!.focus();

    fireEvent.keyDown(radios[0]!, { key: "ArrowRight" });
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1]!.getAttribute("tabindex")).toBe("0");
    expect(radios[0]!.getAttribute("tabindex")).toBe("-1");

    fireEvent.keyDown(radios[1]!, { key: "ArrowDown" });
    expect(radios[2]!.getAttribute("aria-checked")).toBe("true");

    fireEvent.keyDown(radios[2]!, { key: "ArrowLeft" });
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");

    fireEvent.keyDown(radios[1]!, { key: "Escape" });
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[0]);
  });

  it("renders at most two orbs and only marks them live when live is true", async () => {
    const user = userEvent.setup();
    const card = makeOptions();
    const { container, rerender } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} live={false} />);
    expect(container.querySelectorAll(".orb-live")).toHaveLength(0);
    expect(container.querySelectorAll("img.orb").length).toBeLessThanOrEqual(2);

    rerender(<OptionsCard card={card} turnId={TURN} groupId={GROUP} live={true} />);
    await user.click(screen.getAllByRole("radio")[3]!);
    expect(container.querySelectorAll(".orb-live")).toHaveLength(2);
  });

  it("shows a second orb on NOW when money is already lent", () => {
    const card = makeOptions((c) => {
      c.body.options[0]!.figures = {
        cashBps: 6_000, cash: usdc(120n), lent: usdc(80n), mayLend: "0", atRisk: usdc(80n),
      };
      c.body.options[0]!.lent = "Lent to the pool: 80 USDC";
      c.body.options[0]!.worst = "Up to all 80 USDC lent can be lost or stuck.";
    });
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    expect(container.querySelector(".opt-orb-lent")).not.toBeNull();
    expect(container.textContent).not.toContain("nothing lent");
    expect(container.textContent).not.toContain("Would go to Blend pool");
  });

  it("has no colour-only status and uses no forbidden words", async () => {
    const user = userEvent.setup();
    const card = makeOptions();
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    await user.click(screen.getAllByRole("radio")[3]!);
    const clone = container.cloneNode(true) as HTMLElement;
    for (const d of clone.querySelectorAll("details")) d.remove();
    const visible = clone.textContent ?? "";
    expect(visible).not.toMatch(/\b(verified|buy now|guaranteed)\b/i);
    // Live region announces selection in text
    const liveRegion = container.querySelector('[aria-live="polite"]');
    expect(liveRegion?.textContent).toContain("40%");
    expect(liveRegion?.textContent).toContain("120");
  });

  it("keeps every sentence of the card in the DOM even behind More", () => {
    const card = makeOptions();
    const { container } = render(<OptionsCard card={card} turnId={TURN} groupId={GROUP} />);
    const allText = container.textContent ?? "";
    for (const opt of card.body.options) {
      for (const s of [opt.name, opt.cash, opt.lent, opt.added, opt.ifRateZero, opt.worst, opt.takeBack, ...opt.changes]) {
        expect(allText, s).toContain(s);
      }
      if (opt.asked) {
        expect(allText).toContain(opt.asked.by);
        expect(allText).toContain(opt.asked.wrote);
      }
    }
    expect(allText).toContain(card.body.worst);
    for (const n of card.body.notes) expect(allText).toContain(n);
  });

  it("validates every story card fixture with the server's makeCard and strict readAnswer schema", () => {
    for (const [name, fixture] of Object.entries(ALL_OPTION_STORY_CARDS)) {
      const built = made(fixture);
      const wrapped = readAnswer({
        outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [], unknown: [], buttons: [], searched: [], catchUp: null, closing: null,
        cards: [built],
      });
      expect(wrapped, name).not.toBeNull();
    }
  });
});
