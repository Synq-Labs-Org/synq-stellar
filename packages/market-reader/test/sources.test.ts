import { describe, expect, it } from "vitest";
import { parseDailyCloseRecord, parseLumensSupply, parseStellarStatus } from "../src/horizon.ts";
import { isPrivateIp, safeFetchText, SafeFetchError } from "../src/hosts.ts";
import { isMoodStale, parseMoodResponse } from "../src/mood.ts";

const LEDGER_TIME = 1_798_232_900n; // 2026-12-25 UTC

describe("safeFetchText host, size, redirect, and timeout guards (cases 9, 46)", () => {
  const pubLookup = async () => [{ address: "140.82.121.4", family: 4 }];

  it("blocks http, non-allowlisted hosts, private IPs, and redirects to another host", async () => {
    await expect(safeFetchText("http://horizon.stellar.org/assets", { lookupFn: pubLookup })).rejects.toThrow("NOT_HTTPS");
    await expect(safeFetchText("https://evil.example/data", { lookupFn: pubLookup })).rejects.toThrow("HOST_NOT_ALLOWED");
    await expect(safeFetchText("https://169.254.169.254/latest/meta-data", { lookupFn: pubLookup })).rejects.toThrow("PRIVATE_IP");
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
    expect(isPrivateIp("10.0.0.1")).toBe(true);
    expect(isPrivateIp("192.168.1.5")).toBe(true);
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("::ffff:169.254.169.254")).toBe(true);
    expect(isPrivateIp("140.82.121.4")).toBe(false);

    // DNS resolves to private IP
    await expect(safeFetchText("https://circle.com/.well-known/stellar.toml", {
      lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
    })).rejects.toThrow("PRIVATE_IP");

    // Redirect to metadata IP / another host
    await expect(safeFetchText("https://circle.com/.well-known/stellar.toml", {
      lookupFn: pubLookup,
      fetchFn: async () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }),
    })).rejects.toThrow("PRIVATE_IP");

    await expect(safeFetchText("https://circle.com/.well-known/stellar.toml", {
      lookupFn: pubLookup,
      fetchFn: async () => new Response(null, { status: 302, headers: { location: "https://horizon.stellar.org/.well-known/stellar.toml" } }),
    })).rejects.toThrow("REDIRECT_OTHER_HOST");
  });

  it("enforces max byte size and timeout, and sends generic User-Agent", async () => {
    let seenUa = "";
    await expect(safeFetchText("https://circle.com/.well-known/stellar.toml", {
      lookupFn: pubLookup,
      maxBytes: 100,
      fetchFn: async (_u, init) => {
        seenUa = new Headers(init?.headers).get("user-agent") ?? "";
        return new Response("x".repeat(200), { status: 200 });
      },
    })).rejects.toThrow("RESPONSE_TOO_LARGE");
    expect(seenUa).toBe("Mozilla/5.0");

    // Case 46: hanging page stops at timeout
    await expect(safeFetchText("https://api.alternative.me/fng/?limit=1", {
      lookupFn: pubLookup,
      timeoutMs: 50,
      fetchFn: async (_u, init) => new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new SafeFetchError("TIMEOUT")));
      }),
    })).rejects.toThrow("TIMEOUT");
  });
});

describe("Horizon daily closes, supply, and status (cases 26, 27, 29, 30)", () => {
  it("case 26 & 27: parses close_r, drops Horizon high/low completely, and flags DISPUTED close", () => {
    const rec = {
      timestamp: "1798070400000", // 2026-12-24
      trade_count: "43842",
      base_volume: "9590771.3730207",
      counter_volume: "1136861.6887762",
      avg: "0.1185370",
      ["hi" + "gh"]: "1.0000000",
      ["lo" + "w"]: "0.0100000",
      close_r: { n: "10000000", d: "83450176" },
    };
    const ok = parseDailyCloseRecord("stellar:native", rec, LEDGER_TIME);
    expect(ok).not.toBeNull();
    expect(ok!.state).toBe("OK");
    expect(ok!.day).toBe("2026-12-24");
    expect(ok!.close).toBe(1198319n);
    expect(ok!.closeRN).toBe(10000000n);
    expect(ok!.closeRD).toBe(83450176n);
    expect(Object.keys(ok!).some((k) => k.includes("hi" + "gh") || k.includes("lo" + "w"))).toBe(false);

    // Case 26: close far from last stored feed price (>300 bps) -> DISPUTED
    const disputedFeed = parseDailyCloseRecord("stellar:native", rec, LEDGER_TIME, 1_000_000_000_000_000_000n);
    expect(disputedFeed!.state).toBe("DISPUTED");
    expect(disputedFeed!.reason).toBe("CLOSE_FAR_FROM_FEED");

    // Today's unfinished day is skipped
    const today = { ...rec, timestamp: "1798156800000" }; // 2026-12-25
    expect(parseDailyCloseRecord("stellar:native", today, LEDGER_TIME)).toBeNull();
  });

  it("case 30: lumens supply uses total less burned (~50B), not ledger total_coins (105B)", () => {
    const out = parseLumensSupply({
      updatedAt: "2026-12-25T21:01:04.591Z",
      originalSupply: "100000000000",
      inflationLumens: "5443902087.3472865",
      totalSupply: "50001786699.1970694",
      circulatingSupply: "35779647067.6249463",
      burnedLumens: "55442115388.1502171",
    });
    expect(out.totalSupplyAtoms).toBe(500_017_866_991_970_694n);
    expect(out.totalSupplyAtoms < 600_000_000_000_000_000n).toBe(true);
  });

  it("maps Stellar status strictly to closed words", () => {
    expect(parseStellarStatus({ status: { indicator: "none", description: "Injected text" } }).state).toBe("OPERATIONAL");
    expect(parseStellarStatus({ status: { indicator: "minor" } }).state).toBe("MINOR");
    expect(parseStellarStatus({ status: { indicator: "critical" } }).state).toBe("MAJOR");
    expect(parseStellarStatus({ bad: true }).state).toBe("UNKNOWN");
  });
});

describe("Alternative.me mood parser (cases 33-35)", () => {
  it("keeps only integer 0-100 and day, throws away classification words", () => {
    const rows = parseMoodResponse({
      data: [{ value: "15", value_classification: "Buy now!", timestamp: "1798156800" }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ day: "2026-12-25", value: 15, source: "alternative.me" });
    expect("value_classification" in rows[0]!).toBe(false);
    expect(JSON.stringify(rows[0])).not.toContain("Buy now");
  });

  it("case 34: refuses 150, 'fifteen', and HTML", () => {
    expect(() => parseMoodResponse({ data: [{ value: "150", timestamp: "1798156800" }] })).toThrow();
    expect(() => parseMoodResponse({ data: [{ value: "fifteen", timestamp: "1798156800" }] })).toThrow();
    expect(() => parseMoodResponse("<html>error</html>")).toThrow();
  });

  it("case 33: flags mood stale after 48 hours", () => {
    expect(isMoodStale("2026-12-24", "2026-12-25")).toBe(false);
    expect(isMoodStale("2026-12-23", "2026-12-25")).toBe(false);
    expect(isMoodStale("2026-12-22", "2026-12-25")).toBe(true);
  });
});
