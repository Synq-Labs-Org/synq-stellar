// @vitest-environment jsdom
/** What a euro group is offered beside its vault: never dollars. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { knowSetUpMode } from "../src/lib/group-look.ts";
import { SplitSheet } from "../src/views/split/SplitSheet.tsx";

afterEach(cleanup);
const open = (groupId: string) => render(<SplitSheet context={{ kind: "group", groupId }} people={[]} onSend={async () => {}} onClose={() => {}} />);

describe("splitting a bill", () => {
  it("offers a euro group no USDC, and says euros cannot be split", () => {
    knowSetUpMode("euro-group", "EURC_ONLY");
    open("euro-group");
    expect(screen.queryByText("USDC")).toBeNull();
    expect(screen.getByText("Bills can't be split in euros yet.")).toBeTruthy();
  });
  it("offers any other group both, as before", () => {
    knowSetUpMode("dollar-group", "USDC_ONLY");
    open("dollar-group");
    expect(screen.getByText("USDC")).toBeTruthy();
    expect(screen.queryByText("Bills can't be split in euros yet.")).toBeNull();
  });
});
