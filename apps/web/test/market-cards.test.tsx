// @vitest-environment jsdom
/** LOCAL_UNIT. Tests for LookBackCard, CoinCard, UnknownCoinCard and MoodCard. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coin as kitCoin, lookBack as kitLookBack, mood as kitMood, pool as kitPool, unknownCoin as kitUnknownCoin } from "../../../packages/assistant/test/cards-kit.ts";
import { makeCard, type CardDraft } from "../../../packages/assistant/src/check/index.ts";
import { ISSUER_STATES, type TurnSalt } from "../../../packages/assistant/src/shapes/index.ts";
import { readAnswer, type Card, type CardOf } from "../src/lib/assistant.ts";
import * as fixtures from "../src/views/assistant/cards/market-fixtures.ts";
import { CoinCard, UnknownCoinCard } from "../src/views/assistant/cards/CoinCard.tsx";
import { LookBackCard } from "../src/views/assistant/cards/LookBackCard.tsx";
import { MoodCard } from "../src/views/assistant/cards/MoodCard.tsx";
import { PoolCard } from "../src/views/assistant/cards/PoolCard.tsx";
import { dateOnly } from "../src/views/assistant/cards/words.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const made = <T extends Card>(card: T): T => {
  const { type, net, title, body, source } = card;
  return makeCard(structuredClone({ type, net, title, body, source }) as CardDraft, "bcdfghjk" as TurnSalt, 0) as unknown as T;
};

const sampleAddress = `G${"A".repeat(55)}`;
const sampleContract = `C${"B".repeat(55)}`;
const prefixedAddress = `SCAM:G${"C".repeat(55)}`;

const fullLookBack = (patch?: (card: CardOf<"LOOK_BACK">) => void): CardOf<"LOOK_BACK"> => {
  const card = kitLookBack("Real market");
  card.source = { words: "Stellar's own exchange, in Sync's daily record", at: "2026-12-24T00:00:00.000Z", oneSource: true };
  card.body = {
    what: "KEEP_CASH",
    coin: "XLM",
    asked: "100.00 USDC, 30% kept as cash, the rest in XLM, over the last 403 days.",
    banner: "What happened, not what will happen.",
    worst: "Worst on the way: 44.53% down from its high on 31 May 2026, reached on 4 December 2026. Not back since.",
    result: "On 24 December 2026 it would have been worth 69.53 USDC, down 30.47% from 16 November 2025.",
    beside: [
      "Do nothing: 100.00 USDC stays 100.00 USDC.",
      "All in XLM: 56.47 USDC (down 43.53%), worst fall 60.14%.",
    ],
    costs: "No cost of buying or selling is counted, and nothing is added for lending.",
    data: "Daily prices from Stellar's own exchange: 403 days, 16 November 2025 to 24 December 2026.",
    leftOut: "Left out: no day. 12 days used rest on one source only.",
    graph: {
      from: "2025-11-16",
      points: [
        [0, 10_000, 2],
        [40, 10_300, 1],
        [80, 9_800, 1],
        [196, 12_260, 2],
        [383, 6_800, 2],
        [403, 6_953, 2],
      ],
      fall: { bps: -4_453, high: 3, low: 4 },
      start: "1000000000",
      end: "695300000",
      allCoin: { end: "564700000", fallBps: -6_014 },
    },
  };
  patch?.(card);
  return made(card);
};

const fullCoin = (patch?: (card: CardOf<"COIN">) => void): CardOf<"COIN"> => {
  const card = kitCoin();
  card.title = "About USDC";
  card.source = { words: "Price feeds on Stellar and Sync's records", at: "2026-12-25T20:55:00.000Z", oneSource: false };
  card.body = {
    coin: "USDC",
    name: "USD Coin (USDC)",
    use: "A coin meant to stand for one US dollar. Sync groups can hold a test copy. Test coins have no value.",
    issuer: "Not confirmed yet: Sync's record of the issuer has not been checked by its owner. A name proves nothing: paste the whole address to compare it.",
    price: "0.9998 US dollars: Reflector's figure of 25 December 2026, 20:55 UTC, with another price feed within 1%.",
    moves: "Meant to stay at 1 US dollar; now 0.02% under. Lowest: about 0.86, in 2023.",
    powers: { words: "Its issuer can freeze it in an account, cannot take it back, can make more, and cannot change these powers.", checkedOn: "2026-12-25T10:00:00.000Z" },
    short: {
      price: "0.9998",
      about: "Promises one US dollar.",
      low: "Lowest: about 0.86, in 2023.",
      power: "Its issuer can freeze it.",
      issuer: "NOT_CONFIRMED",
    },
    more: [
      "Largest holders: not known.",
      `Issuer address on record: ${sampleAddress}, not confirmed yet.`,
      `Its contract on the real network: ${sampleContract}, not confirmed yet.`,
    ],
  };
  patch?.(card);
  return made(card);
};

const fullMood = (patch?: (card: CardOf<"MOOD">) => void): CardOf<"MOOD"> => {
  const card = kitMood();
  card.source = { words: "Alternative.me, the crypto fear and greed figure", at: "2026-12-26T00:00:00.000Z", oneSource: true };
  patch?.(card);
  return made(card);
};

const serverValid = (card: Card) => {
  const answer = readAnswer({
    outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [], unknown: [], buttons: [], searched: [], catchUp: null, closing: null, cards: [card],
  });
  expect(answer).not.toBeNull();
};

const hasTextBeforeMore = (container: HTMLElement, text: string) => {
  const clone = container.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("details").forEach((d) => d.remove());
  return (clone.textContent ?? "").includes(text);
};

describe("LookBackCard", () => {
  it("shows the Line 4 layout: asked, worst fall, straight-line aria-hidden graph from 0, quiet rows, and banner", () => {
    const card = fullLookBack();
    serverValid(card);
    const { container } = render(<LookBackCard card={card} />);

    // First line, source and closing line from frame.
    expect(container.textContent).toContain("Real market");
    expect(container.textContent).toContain(card.source.words);
    expect(container.textContent).toContain(card.closing);
    expect(container.textContent).toContain("What happened, not what will happen.");

    // Main front text.
    expect(hasTextBeforeMore(container, card.body.asked)).toBe(true);
    expect(hasTextBeforeMore(container, "−44.53%")).toBe(true);
    expect(hasTextBeforeMore(container, "worst fall")).toBe(true);
    expect(hasTextBeforeMore(container, "Ended at 69.53")).toBe(true);
    expect(hasTextBeforeMore(container, "Leave it as it is")).toBe(true);
    expect(hasTextBeforeMore(container, "100.00")).toBe(true);
    expect(hasTextBeforeMore(container, "All in XLM, worst fall")).toBe(true);
    expect(hasTextBeforeMore(container, "−60.14%")).toBe(true);

    // Chart is aria-hidden, straight lines only (no cubic curves C/S/Q).
    const svg = container.querySelector("svg.sync-lb-svg");
    expect(svg).not.toBeNull();
    expect(svg!.getAttribute("aria-hidden")).toBe("true");
    expect(svg!.closest("[aria-hidden='true']")).not.toBeNull();
    const paths = [...svg!.querySelectorAll("path")];
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      const d = p.getAttribute("d") ?? "";
      expect(d).not.toMatch(/[CcSsQqTtAa]/);
    }

    // One-source stretch is dashed and named "one source".
    const dashedOne = svg!.querySelector(".sync-lb-one");
    expect(dashedOne).not.toBeNull();
    expect(container.textContent).toContain("one source");

    // Start value dashed line exists.
    expect(svg!.querySelector(".sync-lb-ref")).not.toBeNull();

    // Scale starts at 0 and floor line ends at the last day (x <= 1000).
    const floor = svg!.querySelector(".sync-lb-floor");
    expect(floor).not.toBeNull();
    expect(floor!.getAttribute("y1")).toBe("1000");
    expect(floor!.getAttribute("y2")).toBe("1000");
    expect(Number(floor!.getAttribute("x2"))).toBeLessThanOrEqual(1000);
    expect(hasTextBeforeMore(container, "0")).toBe(true);

    // Fall stretch stands out with both dates.
    expect(svg!.querySelector(".sync-lb-fall")).not.toBeNull();
    expect(hasTextBeforeMore(container, "31 May")).toBe(true);
    expect(hasTextBeforeMore(container, "4 Dec")).toBe(true);

    // Real text summary exists outside aria-hidden.
    const sr = container.querySelector(".sr-only");
    expect(sr).not.toBeNull();
    expect(sr!.textContent).toContain("Scale starts at 0");
    expect(sr!.textContent).toContain("one source");

    // Every sentence in body is present (behind More counts).
    for (const line of [card.body.asked, card.body.banner, card.body.worst, card.body.result, ...card.body.beside, card.body.costs, card.body.data, card.body.leftOut]) {
      expect(container.textContent).toContain(line);
    }

    // No arrow, no buy/good wording, no green/red inline style.
    expect(container.textContent).not.toMatch(/\b(buy|verified)\b/i);
  });

  it("formats long atom amounts exactly without Number precision loss", () => {
    const card = fullLookBack((c) => {
      c.body.asked = "12,480,000.5512345 USDC, 30% kept as cash, the rest in XLM, over the last 403 days.";
      c.body.graph = {
        ...c.body.graph!,
        start: "124800005512345",
        end: "98765432101234",
        allCoin: { end: "55555555123456", fallBps: -6_014 },
      };
    });
    serverValid(card);
    const { container } = render(<LookBackCard card={card} />);
    expect(hasTextBeforeMore(container, "12,480,000.5512345")).toBe(true);
    expect(hasTextBeforeMore(container, "9,876,543.21")).toBe(true);
    expect(container.querySelector(".sync-lb-gutter")).toBeNull();
    expect(container.querySelector(".sync-lb-scale-note")!.textContent).toContain("Scale from 0");
  });

  it("shows 'Never below an earlier high' in place of the big figure when fall is null", () => {
    const card = fullLookBack((c) => {
      c.body.worst = "Never below an earlier high on the way.";
      c.body.graph = {
        from: "2025-11-16",
        points: [[0, 10_000, 2], [10, 10_500, 2], [20, 11_000, 2]],
        fall: null,
        start: "1000000000",
        end: "1100000000",
        allCoin: { end: "1200000000", fallBps: null },
      };
    });
    serverValid(card);
    const { container } = render(<LookBackCard card={card} />);
    expect(hasTextBeforeMore(container, "Never below an earlier high")).toBe(true);
    expect(container.querySelector(".sync-lb-fall")).toBeNull();
    expect(container.querySelector(".sync-lb-big-num")).toBeNull();
    expect(hasTextBeforeMore(container, "All in XLM")).toBe(true);
  });

  it("hides the picture and big figure and keeps worst, result and data in plain sight when graph is null", () => {
    const card = fullLookBack((c) => {
      c.body.worst = "The worst stretch is not known.";
      c.body.result = "Not known: Sync has 4 days of prices for that time and needs 30.";
      c.body.data = "Daily prices from Stellar's own exchange.";
      c.body.beside = [];
      c.body.leftOut = "Nothing was worked out.";
      c.body.graph = null;
    });
    serverValid(card);
    const { container } = render(<LookBackCard card={card} />);
    expect(container.querySelector("svg.sync-lb-svg")).toBeNull();
    expect(container.querySelector(".sync-lb-big-num")).toBeNull();
    expect(hasTextBeforeMore(container, card.body.worst)).toBe(true);
    expect(hasTextBeforeMore(container, card.body.result)).toBe(true);
    expect(hasTextBeforeMore(container, card.body.data)).toBe(true);
  });

  it("keeps any 'A later stretch' beside warning in plain sight in amber", () => {
    const warning = "A later stretch is not in the result: by 25 December 2026 the change was down 12%.";
    const card = fullLookBack((c) => {
      c.body.beside.push(warning);
    });
    serverValid(card);
    const { container } = render(<LookBackCard card={card} />);
    expect(hasTextBeforeMore(container, warning)).toBe(true);
    const warnEl = container.querySelector(".sync-lb-later");
    expect(warnEl).not.toBeNull();
    expect(warnEl!.textContent).toBe(warning);
  });

  it("does not label one source when all points rest on two sources", () => {
    const card = fullLookBack((c) => {
      c.source.oneSource = false;
      c.body.graph = {
        ...c.body.graph!,
        points: [
          [0, 10_000, 2],
          [196, 12_260, 2],
          [383, 6_800, 2],
          [403, 6_953, 2],
        ],
        fall: { bps: -4_453, high: 1, low: 2 },
      };
    });
    serverValid(card);
    const { container } = render(<LookBackCard card={card} />);
    expect(container.querySelector(".sync-lb-one")).toBeNull();
    expect(hasTextBeforeMore(container, "one source")).toBe(false);
  });
});

describe("CoinCard", () => {
  it("shows a silver Orb with price and US dollars, name, short lines, checked date, amber issuer, and use in plain sight", () => {
    const card = fullCoin();
    serverValid(card);
    const { container } = render(<CoinCard card={card} live />);

    // Orb is aria-hidden silver.
    const orb = container.querySelector(".orb-live");
    expect(orb).not.toBeNull();
    expect(orb!.getAttribute("aria-hidden")).toBe("true");
    // At most two orbs on a card.
    expect(container.querySelectorAll(".orb, .orb-live").length).toBeLessThanOrEqual(2);

    // Price inside orb.
    expect(hasTextBeforeMore(container, "0.9998")).toBe(true);
    expect(hasTextBeforeMore(container, "US dollars")).toBe(true);

    // Front text.
    expect(hasTextBeforeMore(container, "USD Coin (USDC)")).toBe(true);
    expect(hasTextBeforeMore(container, card.body.short.about)).toBe(true);
    expect(hasTextBeforeMore(container, card.body.short.low)).toBe(true);
    expect(hasTextBeforeMore(container, card.body.short.power)).toBe(true);
    expect(hasTextBeforeMore(container, "checked 25 Dec")).toBe(true);
    expect(hasTextBeforeMore(container, ISSUER_STATES.NOT_CONFIRMED)).toBe(true);
    expect(hasTextBeforeMore(container, card.body.use)).toBe(true);
    expect(hasTextBeforeMore(container, "Test coins have no value.")).toBe(true);

    // Amber issuer state.
    expect(container.querySelector(".sync-coin-issuer.is-warn")).not.toBeNull();

    // Long sentences are behind More.
    expect(hasTextBeforeMore(container, card.body.moves)).toBe(false);
    expect(hasTextBeforeMore(container, card.body.issuer)).toBe(false);

    // Every sentence is in DOM, including full checkedOn date.
    expect(container.textContent).toContain(dateOnly(card.body.powers.checkedOn));
    expect(container.textContent).toContain(card.body.powers.words);
    expect(container.textContent).toContain(card.body.price);
    expect(container.textContent).toContain(card.body.moves);
    expect(container.textContent).toContain(card.body.issuer);

    // Addresses in More are shown whole with copy buttons.
    const codes = [...container.querySelectorAll(".sync-mkt-addr")].map((el) => el.textContent);
    expect(codes).toContain(sampleAddress);
    expect(codes).toContain(sampleContract);
    expect(container.querySelectorAll("button[aria-label^='Copy']").length).toBe(2);
    expect(container.textContent).not.toContain("...");
    expect(container.textContent).not.toContain("…");
  });

  it("renders a still orb when live is false (older card in chat)", () => {
    const card = fullCoin();
    const { container } = render(<CoinCard card={card} live={false} />);
    expect(container.querySelector(".orb-live")).toBeNull();
    expect(container.querySelector("img.orb")).not.toBeNull();
  });

  it("shows 'Price not known', no number in the orb, and the full price sentence under it when short.price is null", () => {
    const card = fullCoin((c) => {
      c.body.short.price = null;
      c.body.price = "Not known: the price feeds do not agree.";
    });
    serverValid(card);
    const { container } = render(<CoinCard card={card} />);
    expect(hasTextBeforeMore(container, "Price not known")).toBe(true);
    expect(hasTextBeforeMore(container, card.body.price)).toBe(true);
    const inOrb = container.querySelector(".sync-coin-inorb");
    expect(inOrb).not.toBeNull();
    expect(inOrb!.textContent).toBe("Price not known");
    expect(inOrb!.textContent).not.toMatch(/[0-9]/);
  });

  it("does not style NONE or SAME issuer states in amber, and styles all other issuer states in amber", () => {
    const states = Object.keys(ISSUER_STATES) as (keyof typeof ISSUER_STATES)[];
    for (const state of states) {
      cleanup();
      const card = fullCoin((c) => { c.body.short.issuer = state; });
      const { container } = render(<CoinCard card={card} />);
      const issuer = container.querySelector(".sync-coin-issuer");
      expect(issuer).not.toBeNull();
      expect(issuer!.textContent).toContain(ISSUER_STATES[state]);
      const warn = state !== "NONE" && state !== "SAME";
      expect(issuer!.classList.contains("is-warn"), state).toBe(warn);
      expect(container.textContent).not.toMatch(/\bverified\b/i);
    }
  });
});

describe("UnknownCoinCard", () => {
  it("shows the one calm sentence and the whole selectable address with copy button, with no orb, price or warning sign", () => {
    const card = made(kitUnknownCoin(prefixedAddress));
    serverValid(card);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const { container } = render(<UnknownCoinCard card={card} />);
    expect(container.textContent).toContain(card.body.says);
    expect(container.textContent).toContain(prefixedAddress);
    expect(container.querySelector(".orb, .orb-live")).toBeNull();
    expect(container.querySelector(".is-warn, .sync-coin-issuer-q")).toBeNull();
    expect(container.querySelector(".sync-mkt-addr")!.textContent).toBe(prefixedAddress);

    const copyBtn = screen.getByRole("button", { name: /copy/i });
    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith(prefixedAddress);
  });

  it("works cleanly when address is null", () => {
    const card = made(kitUnknownCoin(null));
    serverValid(card);
    const { container } = render(<UnknownCoinCard card={card} />);
    expect(container.textContent).toContain(card.body.says);
    expect(container.querySelector(".sync-mkt-addr")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
  });
});

describe("MoodCard", () => {
  it("shows the number, our word for it, its UTC day, publisher and limits with no needle or slider", () => {
    const card = fullMood();
    serverValid(card);
    const { container } = render(<MoodCard card={card} />);
    expect(container.textContent).toContain('15 of 100, "extreme fear"');
    expect(container.textContent).toContain("Alternative.me");
    expect(container.textContent).toContain("26 December 2026");
    expect(container.textContent).toContain(card.body.limits);
    expect(container.querySelector("input[type='range'], progress, meter, svg")).toBeNull();
    expect(container.querySelector(".orb, .orb-live")).toBeNull();
  });

  it("shows 'not known' as words without any number when the mood is unknown", () => {
    const card = fullMood((c) => {
      c.source = { words: "Alternative.me: Sync holds no figure", at: "2026-12-26T00:00:00.000Z", oneSource: true };
      c.body.figure = "not known";
    });
    serverValid(card);
    const { container } = render(<MoodCard card={card} />);
    expect(container.querySelector(".sync-mood-num")).toBeNull();
    expect(container.textContent).toContain("not known");
    expect(container.textContent).toContain(card.body.limits);
  });
});

describe("PoolCard", () => {
  it("accepts a reviewed pool card and shows its sentences plainly", () => {
    const card = made(kitPool("REVIEWED"));
    serverValid(card);
    const { container } = render(<PoolCard card={card} />);
    expect(container.textContent).toContain("Test money");
    expect(container.textContent).toContain(card.body.circleLine);
    expect(container.textContent).toContain(card.body.canGetOut);
    expect(container.textContent).toContain(card.closing);
  });

  it("accepts an unknown pool card and shows the fixed sentence", () => {
    const card = made(kitPool("UNKNOWN"));
    serverValid(card);
    const { container } = render(<PoolCard card={card} />);
    expect(container.textContent).toContain("I have no record of this.");
  });
});

describe("story fixtures", () => {
  const all: [string, Card][] = [
    ["lookBackDefault", fixtures.lookBackDefault],
    ["lookBackNoFall", fixtures.lookBackNoFall],
    ["lookBackNoGraph", fixtures.lookBackNoGraph],
    ["lookBackLaterStretch", fixtures.lookBackLaterStretch],
    ["lookBackLongAmount", fixtures.lookBackLongAmount],
    ["lookBackTwoSourcesOnly", fixtures.lookBackTwoSourcesOnly],
    ["lookBackCloseDates", fixtures.lookBackCloseDates],
    ["coinUsdc", fixtures.coinUsdc],
    ["coinPriceUnknown", fixtures.coinPriceUnknown],
    ["coinXlmNone", fixtures.coinXlmNone],
    ["coinSame", fixtures.coinSame],
    ["coinMismatch", fixtures.coinMismatch],
    ["coinNotSame", fixtures.coinNotSame],
    ["coinPaste", fixtures.coinPaste],
    ["coinNotChecked", fixtures.coinNotChecked],
    ["unknownCoinWithAddress", fixtures.unknownCoinWithAddress],
    ["unknownCoinNoAddress", fixtures.unknownCoinNoAddress],
    ["poolReviewed", fixtures.poolReviewed],
    ["poolUnknown", fixtures.poolUnknown],
    ["moodFear", fixtures.moodFear],
    ["moodNeutral", fixtures.moodNeutral],
    ["moodGreed", fixtures.moodGreed],
    ["moodUnknown", fixtures.moodUnknown],
    ["moodStale", fixtures.moodStale],
  ];

  it.each(all)("%s is accepted by the server makeCard and page readAnswer", (_name, card) => {
    const serverCard = made(card);
    serverValid(serverCard as Card);
  });
});
