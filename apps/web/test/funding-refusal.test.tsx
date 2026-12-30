// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Funding } from "../src/views/Funding.tsx";
import { GROUP, json, refusal } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("says a deposit is refused because no mandate is in force, not that one is closed to approval", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/deposit-intents") ? refusal("MANDATE_NOT_OPEN", 409) : json({ capabilities: [] })));
  render(<Funding groupId={GROUP} me="me" />);
  await userEvent.type(screen.getByLabelText("Amount (testnet USDC)"), "10");
  await userEvent.click(screen.getByRole("button", { name: "Get deposit instructions" }));
  expect(await screen.findByText(/the group has no mandate in force/)).toBeTruthy();
  expect(screen.queryByText(/not open for approval/)).toBeNull();
});
