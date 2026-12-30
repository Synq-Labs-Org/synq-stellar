/** LOCAL_UNIT. Every kind of action the server can put in a TX_STATE event has its own words in the group's story. */
import { describe, expect, it } from "vitest";
import { actionName } from "../../../apps/web/src/lib/events.ts";
import { BY_MEMBER, WORDS } from "../../../apps/web/src/views/activity-tab/words.ts";
import { ASSET_AGENT_KIND, ASSET_LEASE_KIND } from "../../../packages/asset-agent/src/agent.ts";
import { DCA_KIND } from "../../../packages/dca/src/executor.ts";
import type { Action } from "../../../packages/funding/src/ports.ts";
import { AGENT_KIND } from "../../../packages/ledger/src/outbox.ts";
import { ASSET_OPERATION_KINDS, OPERATION_KINDS } from "../../../packages/schemas/src/index.ts";

// The type check keeps this complete: a new funding kind is an error here.
const FUNDING: Record<Action["kind"], true> = { CCTP_MINT: true, RECEIVER_FINALIZE: true, RECEIVER_RECOVER: true };
const SIGNED = [...new Set([...OPERATION_KINDS, ...ASSET_OPERATION_KINDS])];
// No constant exists for these: the trigger makes the first from the action key, and writes the others' execution kinds.
const OTHERS = ["MANDATE_ACTIVATE", "CONTRACT_DEPLOY", "REDEMPTION_PAY", "REDEMPTION_CANCEL", "REDEMPTION_UNWIND", "REDEMPTION_RELEASE"];

const ALL = [...SIGNED, ASSET_AGENT_KIND, ASSET_LEASE_KIND, AGENT_KIND, DCA_KIND, ...Object.keys(FUNDING), ...OTHERS];

describe("the words of the group's story", () => {
  it("cover every action that reaches a group's events", () => {
    expect(ALL.filter((kind) => !Object.hasOwn(WORDS, kind))).toEqual([]);
  });

  it("name every one of them in the chat line too, and leave an unknown one neutral", () => {
    expect(ALL.filter((kind) => actionName(kind) === "Transaction")).toEqual([]);
    expect(actionName("SOMETHING_NEW")).toBe("Transaction");
  });

  it("can say who did each action a member signs", () => {
    expect(SIGNED.filter((kind) => !Object.hasOwn(BY_MEMBER, kind))).toEqual([]);
  });
});
