// @vitest-environment jsdom
/** Component level. SIMULATED: the server's answers are stubbed; no API, chain or passkey is involved. */
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiFailure } from "../src/lib/api.ts";
import { Failure } from "../src/ui/components.tsx";
import { json, refusal, TX } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const applied = (field: string) => new ApiFailure("EARLIER_APPROVAL_APPLIED", 409, "r1", field);

it("says the earlier deposit went through, and saves the acknowledgement only when the member presses the button", async () => {
  const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const earlier = `deposit.${TX.slice(0, 40)}`;
  render(<Failure error={applied(earlier)} what="Preparing this request" />);
  expect(screen.getByRole("status").textContent).toContain("Your earlier deposit went through, so nothing new was prepared.");
  expect(screen.getByRole("status").textContent).toContain(TX.slice(0, 12));
  expect(fetch).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "I have seen it and want to make another" }));
  expect(await screen.findByText(/Noted\. Start again only if you want another one\./)).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect([url, init!.method, JSON.parse(String(init!.body))]).toEqual(["/v1/approvals/acknowledgement", "POST", { earlier }]);
  expect(screen.queryByRole("button")).toBeNull();
});

it("says when the details could not be read, and keeps the button if the acknowledgement is not saved", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => refusal("INTERNAL", 500)));
  render(<Failure error={applied(`request_redeem.x${TX.slice(0, 40)}`)} what="Preparing this request" />);
  expect(screen.getByRole("status").textContent).toContain("Your earlier withdrawal request went through");
  expect(screen.getByRole("status").textContent).toContain("Its details could not be read.");
  await userEvent.click(screen.getByRole("button"));
  expect(await screen.findByText(/That could not be saved\./)).toBeTruthy();
  expect(screen.getByRole("button")).toBeTruthy();
});

it("does not say it went through when that could not be checked, and is acknowledged the same way", async () => {
  const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const earlier = `pause.x${TX.slice(0, 40)}`;
  render(<Failure error={new ApiFailure("EARLIER_APPROVAL_UNCHECKED", 409, "r1", earlier)} what="Preparing this request" />);
  const shown = screen.getByRole("status").textContent;
  expect(shown).toContain("We could not check whether your earlier approval went through. Check your balance before you continue.");
  expect(shown).not.toMatch(/approval went through, so|pause went through/);
  await userEvent.click(screen.getByRole("button", { name: "I have checked and want to continue" }));
  expect(await screen.findByText(/Noted\./)).toBeTruthy();
  expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body))).toEqual({ earlier });
});
