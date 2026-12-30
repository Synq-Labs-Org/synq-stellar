// @vitest-environment jsdom
/** Notices about Sync itself from healthz: plain lines, no new look, silent when off or unreadable. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { WatchNotices } from "../src/views/WatchNotices.tsx";
import { json, refusal } from "./helpers.ts";

const stubHealth = (body: unknown, ok = true) =>
  vi.stubGlobal("fetch", vi.fn(async () => (ok ? json(body) : refusal("INTERNAL", 500))));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("notices about Sync itself", () => {
  it("shows nothing while the watch is off, healthy with no notices, or absent", async () => {
    for (const watch of [undefined, { state: "OFF", notices: [] }, { state: "ON", notices: [] }]) {
      stubHealth({ status: "OK", checks: { database: "UP", temporal: "UP", rpc: "UP" }, ...(watch ? { watch } : {}) });
      const { container } = render(<WatchNotices />);
      await new Promise((r) => setTimeout(r, 20));
      expect(container.textContent).toBe("");
      cleanup();
    }
  });

  it("shows nothing when healthz fails", async () => {
    stubHealth(null, false);
    const { container } = render(<WatchNotices />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
  });

  it("shows each notice from the API as a plain system line", async () => {
    const chain = "Sync cannot check the test network since 26 Dec 2026, 09:00 UTC. Warnings about group money may be late. This says nothing about the money itself.";
    const agent = "The lending agent has not finished a round since 26 Dec 2026, 08:55 UTC. Until it does, it lends nothing and brings nothing back. Anyone can still leave with their share.";
    stubHealth({
      status: "OK",
      checks: { database: "UP", temporal: "UP", rpc: "UP" },
      watch: {
        state: "ON",
        notices: [
          { kind: "CANNOT_CHECK", since: "2026-12-26T09:00:00.000Z", words: chain },
          { kind: "SERVICE_STOPPED", since: "2026-12-26T08:55:00.000Z", words: agent },
        ],
      },
    });
    render(<WatchNotices />);
    const first = await screen.findByText(chain);
    const second = await screen.findByText(agent);
    expect(first.closest(".notice")?.getAttribute("role")).toBe("status");
    expect(second.closest(".notice")?.getAttribute("role")).toBe("status");
  });

  it("says only that the looking has stopped, for what was found before may no longer hold", async () => {
    const pool = "Sync cannot check the lending pool since 26 Dec 2026, 09:00 UTC. Warnings about the pool may be late. This says nothing about the money itself.";
    stubHealth({
      status: "OK",
      checks: { database: "UP", temporal: "UP", rpc: "UP" },
      watch: { state: "STALE", notices: [{ kind: "CANNOT_CHECK", since: "2026-12-26T09:00:00.000Z", words: pool }] },
    });
    render(<WatchNotices />);
    const stale = await screen.findByText(/Sync has not been able to look for problems lately\./);
    expect(stale.closest(".notice")?.getAttribute("role")).toBe("status");
    expect(screen.queryByText(pool)).toBeNull();
  });

  it("renders notice words as plain text, never as markup", async () => {
    const words = "<img src=x onerror=alert(1)> Sync notice";
    stubHealth({
      status: "OK",
      checks: { database: "UP", temporal: "UP", rpc: "UP" },
      watch: { state: "ON", notices: [{ kind: "CANNOT_CHECK", since: "2026-12-26T09:00:00.000Z", words }] },
    });
    const { container } = render(<WatchNotices />);
    await screen.findByText(words);
    expect(container.querySelector("img")).toBeNull();
  });
});
