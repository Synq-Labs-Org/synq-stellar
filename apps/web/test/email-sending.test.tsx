// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailCode } from "../src/views/EmailCode.tsx";
import { json } from "./helpers.ts";

const CHALLENGE = "11111111-1111-4111-8111-111111111111";
const started = { challengeId: CHALLENGE, expiresInSeconds: 600, resendAfterSeconds: 60 };
let failed = false, confirmWith = ["EMAIL"], asked: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  failed = false; confirmWith = ["EMAIL"]; asked = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(url);
    return url.endsWith("/login-methods")
      ? json({ email: null, wallets: [], passkeys: 0, confirmWith, ...(failed ? { stepUpCodeFailed: true } : {}) })
      : json(started);
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const send = async () => { fireEvent.click(screen.getByRole("button", { name: "Send code" })); await wait(0); };
const confirming = async () => {
  render(<EmailCode purpose="STEP_UP" step={{ action: "CHANGE_EMAIL", target: "x@example.com" }} onResult={() => {}} />);
  await send();
};

describe("a code that is only queued", () => {
  it("is said to be on its way, not sent, when confirming a change", async () => {
    await confirming();
    expect(document.body.textContent).toContain("We are sending a six-digit code to your email address.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("could not be sent");
  });

  it("says when it could not be sent, and offers the passkey only to someone who can use one", async () => {
    await confirming();
    failed = true;
    await wait(5_000);
    expect(document.body.textContent).toContain("The code could not be sent. Try again.");
    cleanup();
    confirmWith = ["PASSKEY", "EMAIL"];
    await confirming();
    await wait(5_000);
    expect(document.body.textContent).toContain("The code could not be sent. Use your passkey, or try again.");
  });

  it("says the same for every address when signing in, and never asks how the sending went", async () => {
    failed = true;
    for (const address of ["known@example.com", "stranger@example.com"]) {
      render(<EmailCode purpose="SIGN_IN" onResult={() => {}} />);
      fireEvent.change(screen.getByLabelText("Email address"), { target: { value: address } });
      await send();
      await wait(30_000);
      expect(document.querySelector(".email-sent")!.textContent).toMatch(/^If this address can be used, we are sending a six-digit code to .+\.$/);
      expect(document.body.textContent).not.toContain("could not be sent");
      cleanup();
    }
    expect(asked.filter((url) => url.endsWith("/login-methods"))).toEqual([]);
  });
});
