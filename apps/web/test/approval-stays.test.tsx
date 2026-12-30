// @vitest-environment jsdom
/** LOCAL_UNIT. A sheet with a request on its way stays through a stray tap or Escape, and what was signed can be asked again. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ClosedUnsigned, SignedHere } from "../src/views/asset-groups/Approval.tsx";
import { ApprovalSheet } from "../src/views/asset-groups/ApprovalSheet.tsx";
import { MEMBER } from "./asset-groups-fixtures.ts";
import { GROUP } from "./helpers.ts";
import {
  click, emptyVec, enabled, exitConsent, exitTree, group, ledger, on, operation, passkey, posted, sent, transaction, useScreens,
} from "./asset-groups-screens-kit.tsx";
import { MemberNames } from "../src/ui/Isolated.tsx";
import { clearOperations, track } from "../src/lib/operations.ts";
import { json } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

const shut = vi.fn();
async function review() {
  clearOperations();
  shut.mockClear();
  const tree = exitTree();
  tree.args[4] = await emptyVec();
  render(<ApprovalSheet title="Leave the group's money" where={{ groupId: GROUP, group: group(), member: MEMBER }} facts={[]} onClose={shut}
    intent={{ kind: "EXIT", shares: 100_000_000n, min: [1n, 2n], forfeit: [] }} prepare={async () => operation("REDEEM_IN_KIND", tree, exitConsent)} />);
  await enabled();
}
const stray = () => {
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.click(document.querySelector(".scrim")!);
};
/** Whether a tap outside or Escape asked for the sheet to close. */
const closed = () => shut.mock.calls.length > 0;

describe("a sheet with something on its way", () => {
  it("closes on Escape while nothing is signed yet", async () => {
    await review();
    stray();
    expect(closed()).toBe(true);
  });

  it("stays while the request is sent and reads Sending until the server answers", async () => {
    let answer: (response: Response) => void = () => {};
    await review();
    on("POST", /\/signature$/, () => new Promise<Response>((r) => { answer = r; }));
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
    stray();
    expect(closed()).toBe(false);
    expect(screen.getByRole("button", { name: "Close" }).hasAttribute("disabled")).toBe(false);
    answer(json({ ...sent, transaction: transaction() }));
  });

  it("stays while the result is unknown, and the closed request is asked again with the same signature and key", async () => {
    await review();
    let lost = true;
    on("POST", /\/signature$/, () => { if (lost) throw new TypeError("the line dropped"); return json({ ...sent, transaction: transaction() }); });
    await click("Approve with passkey");
    await screen.findByRole("heading", { name: "We don't know yet" });
    stray();
    expect(closed()).toBe(false);
    await click("Close");
    expect(closed()).toBe(true);
    cleanup();
    render(<SignedHere groupId={GROUP} />);
    lost = false;
    await click("Ask for the result of this same request");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(2));
    const [first, second] = posted(/signature$/);
    expect(second!.body).toEqual(first!.body);
    expect(second!.headers).toEqual(first!.headers);
    expect(passkey).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Ask for the result of this same request" })).toBeNull());
  });

  it("sends nothing when the sheet was closed while the passkey was still asked for", async () => {
    await review();
    let give: (credential: unknown) => void = () => {};
    const held = await passkey();
    passkey.mockImplementationOnce(() => new Promise((r) => { give = r; }));
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(2));
    stray();
    expect(closed()).toBe(false);
    await click("Close");
    cleanup();
    give(held);
    await new Promise((r) => setTimeout(r, 50));
    expect(posted(/signature$/)).toEqual([]);
  });
});

describe("the rows of an approval", () => {
  it("marks a long value so it gets a line of its own, names kept apart inside it", async () => {
    clearOperations();
    const tree = exitTree();
    tree.args[4] = await emptyVec();
    const long = "Ana Avery and everybody else who was asked";
    render(<MemberNames.Provider value={["Ana Avery"]}><ApprovalSheet title="Leave" where={{ groupId: GROUP, group: group(), member: MEMBER }} facts={[["Who", long]]} onClose={shut}
      intent={{ kind: "EXIT", shares: 100_000_000n, min: [1n, 2n], forfeit: [] }} prepare={async () => operation("REDEEM_IN_KIND", tree, exitConsent)} /></MemberNames.Provider>);
    await enabled();
    const row = screen.getByText("Who").parentElement!;
    expect(row.hasAttribute("data-long")).toBe(true);
    expect(row.querySelector("bdi")!.textContent).toBe("Ana Avery");
  });
});

describe("asking again about a request with no answer", () => {
  async function unanswered(): Promise<void> {
    await review();
    on("POST", /\/signature$/, () => { throw new TypeError("the line dropped"); });
    await click("Approve with passkey");
    await screen.findByRole("heading", { name: "We don't know yet" });
  }
  const once = /This sends the same request once if it never arrived\. After .+ nothing is sent any more\./;

  it("says in the sheet and in the tab's list that asking may be what first sends it", async () => {
    await unanswered();
    expect(document.body.textContent).toMatch(once);
    cleanup();
    render(<SignedHere groupId={GROUP} />);
    expect(document.body.textContent).toMatch(once);
  });

  it("says that nothing is sent any more once the request has run out", async () => {
    await unanswered();
    cleanup();
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2100-01-01T00:00:00.000Z"));
    render(<SignedHere groupId={GROUP} />);
    expect(document.body.textContent).toMatch(/nothing is sent any more: asking only reads what happened/);
    expect(document.body.textContent).not.toContain("sends the same request once");
    vi.restoreAllMocks();
  });
});

describe("the last look before the passkey", () => {
  it("signs nothing when the request was prepared anew while it was looked at", async () => {
    clearOperations();
    const tree = exitTree();
    tree.args[4] = await emptyVec();
    let looked: (words: null) => void = () => {};
    let round = 0;
    render(<ApprovalSheet title="Leave" where={{ groupId: GROUP, group: group(), member: MEMBER }} facts={[]} onClose={shut}
      before={() => new Promise<null>((r) => { looked = r; })} intent={{ kind: "EXIT", shares: 100_000_000n, min: [1n, 2n], forfeit: [] }}
      prepare={async () => ({ ...operation("REDEEM_IN_KIND", tree, exitConsent), ...(round++ ? { operationId: "77777777-7777-4777-8777-777777777777" } : {}) })} />);
    await enabled();
    await click("Approve with passkey");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2100-01-01T00:00:00.000Z"));
    const again = await screen.findByRole("button", { name: "Prepare a new request" }, { timeout: 3000 });
    clock.mockRestore();
    fireEvent.click(again);
    await waitFor(() => expect(round).toBe(2));
    await enabled().catch(() => {});
    await act(async () => looked(null));
    await new Promise((r) => setTimeout(r, 50));
    expect(passkey).not.toHaveBeenCalled();
  });
});

describe("closing while the passkey is being asked for", () => {
  const line = "You closed while your passkey was being asked for, so nothing was sent.";

  it("says in one line that nothing was sent, until the member dismisses it", async () => {
    await review();
    let answer: (credential: unknown) => void = () => {};
    passkey.mockImplementation(() => new Promise((r) => { answer = r; }));
    render(<ClosedUnsigned />);
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalled());
    expect(screen.queryByText(line)).toBeNull();
    cleanup();
    render(<ClosedUnsigned />);
    expect(screen.getByRole("status").textContent).toContain(line);
    await act(async () => answer({ rawId: new Uint8Array([1, 2, 3]).buffer, response: { clientDataJSON: new ArrayBuffer(1), authenticatorData: new ArrayBuffer(1), signature: new ArrayBuffer(1) } }));
    expect(posted(/signature$/)).toHaveLength(0);
    await click("Dismiss");
    expect(screen.queryByText(line)).toBeNull();
  });

  it("says nothing when the sheet is closed before the passkey was asked for", async () => {
    await review();
    cleanup();
    render(<ClosedUnsigned />);
    expect(screen.queryByText(line)).toBeNull();
  });
});

describe("a send whose answer was lost", () => {
  const lost = () => {
    clearOperations();
    track({ operationId: sent.operationId, groupId: GROUP, kind: "DEPOSIT", subject: "Add money", executionId: null, transaction: null, at: "2026-12-30T10:00:00.000Z" });
  };

  it("says there is no answer while the server has no record of it", async () => {
    lost();
    on("GET", /\/v1\/operations\/[^/]+\/execution$/, () => json({ error: { code: "RESOURCE_NOT_FOUND", requestId: "r1" } }, 404));
    render(<SignedHere groupId={GROUP} />);
    await act(async () => {});
    expect(screen.getByText(/No answer yet about whether it was sent/)).toBeTruthy();
  });

  it("says it is confirmed once the server holds that very operation as confirmed, and sends nothing", async () => {
    lost();
    ledger.finality = "CONFIRMED";
    const record = { executionId: sent.executionId, groupId: GROUP, kind: "DEPOSIT", transaction: transaction(), denialCode: null, effect: null, updatedAt: "2026-12-30T10:00:01.000Z" };
    on("GET", /\/v1\/operations\/[^/]+\/execution$/, () => json(record));
    on("GET", /\/v1\/executions\//, () => json(record));
    render(<SignedHere groupId={GROUP} />);
    await waitFor(() => expect(screen.queryByText(/No answer yet/)).toBeNull());
    expect(screen.getByText("Confirmed")).toBeTruthy();
    expect(posted(/signature$/)).toEqual([]);
  });
});
