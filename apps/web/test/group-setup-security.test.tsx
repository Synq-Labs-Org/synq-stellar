// @vitest-environment jsdom
/** LOCAL_UNIT. Regression test: a member who is not the group creator cannot trigger the older contract setup button. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetGroupDto } from "@sync-stellar/schemas";
import { setAssetPins } from "../src/lib/asset-groups-check.ts";
import { clearOperations } from "../src/lib/operations.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { GroupView } from "../src/views/Group.tsx";
import { HOLDER, MEMBER, NOW, PINS } from "./asset-groups-fixtures.ts";
import { GROUP, json, OTHER, refusal } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

const ME = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const BO = "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb";
const HASH = "55".repeat(32);
const asked: { method: string; path: string }[] = [];
let replies: [string, RegExp, () => Response][] = [];
const on = (method: string, path: RegExp, reply: () => Response) => replies.unshift([method, path, reply]);

const notStarted: AssetGroupDto = {
  groupId: OTHER, status: "NOT_STARTED", newDepositsEnabled: true, mode: null, baseAsset: null, interfaceVersion: null,
  registryVersion: null, assets: [], founders: [], pricedDepositDeployed: false, contracts: [],
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  setAssetPins(PINS);
  asked.length = 0;
  replies = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    asked.push({ method, path: url });
    const found = replies.find(([m, path]) => m === method && path.test(url));
    return found ? found[2]() : refusal("NOT_FOUND", 404);
  }));
});
afterEach(() => { cleanup(); clearOperations(); localStorage.clear(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("starting a group", () => {
  it("does not show a non-creator the older contract deployment button", async () => {
    const ada = { userId: ME, displayName: "Ada", smartAccount: MEMBER, role: "MEMBER" as const };
    const bo = { userId: BO, displayName: "Bo", smartAccount: HOLDER, role: "CREATOR" as const };
    on("GET", /\/asset-vault$/, () => json(notStarted));
    on("GET", /\/v1\/groups\/[^/]+$/, () => json({ group: { id: OTHER, chainGroupId: HASH, name: "Flat", createdBy: BO }, members: [ada, bo] }));
    on("GET", /\/deployment$/, () => json({ groupId: OTHER, status: "NOT_STARTED", mandate: null, authority: null, vault: null, asset: TOKENS.USDC, founders: [], contracts: [] }));
    on("GET", /\/mandates$/, () => json({ mandates: [] }));
    render(<GroupView groupId={OTHER} tab="mandate" me={ME} onAccessLost={() => {}} open={() => () => {}} />);
    expect(await screen.findByText(/Only the person who made this group can set up its contracts/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create the group's contracts" })).toBeNull();
    expect(asked.filter((a) => a.method === "POST" && a.path.includes("/deployment"))).toEqual([]);
    expect(GROUP).not.toBe(OTHER);
  });
});
