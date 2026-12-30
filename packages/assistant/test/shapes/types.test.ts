/** What must be impossible by type. `pnpm typecheck` judges this file: an unused `@ts-expect-error` fails it. */
import { describe, it } from "vitest";
import {
  type Answer, type AnswerFor, type CatchUpAnswer, type DraftableFact, type Fact, type FactRef, type FromCage, type MessageRef, type ToolCall,
  type ToolNameFor, type ToolResult, type AmountSource, type ToolInput, type UnknownFact,
} from "../../src/shapes/index.ts";

export function neverCompiles(fact: Fact, ref: FactRef, message: MessageRef, answer: Answer, call: FromCage): void {
  const reads: ToolNameFor<"CATCH_UP"> = "group_money";
  // @ts-expect-error a catch-up turn has no draft tool
  const draft: ToolNameFor<"CATCH_UP"> = "draft";
  // @ts-expect-error nor a draft call
  const draftCall: ToolCall<"CATCH_UP"> = { name: "draft", input: {} as ToolInput<"draft"> };
  // @ts-expect-error a group turn has no wallet tool
  const wallet: ToolNameFor<"GROUP"> = "my_money";
  // @ts-expect-error a wish reader has no tool at all
  const understand: ToolNameFor<"UNDERSTAND"> = "explain";
  // @ts-expect-error a catch-up answer cannot name a draft
  const button: CatchUpAnswer["buttons"][number] = { kind: "DRAFT", draft: "d" };
  // @ts-expect-error an ordinary answer is not a catch-up answer
  const wider: AnswerFor<"CATCH_UP"> = answer;
  // @ts-expect-error an unknown fact has no value
  const zero: UnknownFact["value"] = { kind: "MONEY", atoms: "0" };
  // @ts-expect-error money is never a number
  const money: Fact = { ...(fact as Extract<Fact, { state: "OK" | "STALE" }>), value: { kind: "MONEY", atoms: 5 } };
  // @ts-expect-error a message ref is not a fact ref
  const wrongRef: FactRef = message;
  // @ts-expect-error a plain string is not a ref
  const plain: FactRef = "f_bcdfghjk_b";
  // @ts-expect-error an amount cannot come from somebody's message
  const other: AmountSource = { from: "MESSAGE", words: "", fact: "" };
  void message;
  // @ts-expect-error a request amount is not a figure that may fill a form
  const request: DraftableFact["label"] = "REQUEST_AMOUNT";
  // @ts-expect-error who_is takes words, never a person
  const who: ToolInput<"who_is"> = { person: "m" };
  // @ts-expect-error a tool result for a person has no name
  const person: Extract<ToolResult, { ok: true }>["people"][number] = { person: ref as never, exact: true, name: "Ravi" };
  if (call.type === "call") {
    // @ts-expect-error the request frame cannot say a model
    void call.model;
    // @ts-expect-error nor tools
    void call.tools;
  }
  void [reads, draft, draftCall, wallet, understand, button, wider, zero, money, wrongRef, plain, other, request, who, person];
}

describe("types", () => {
  it("are judged by the type check", () => {});
});
