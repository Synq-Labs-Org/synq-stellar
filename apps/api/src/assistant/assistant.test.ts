import { describe, expect, it } from "vitest";
import { asksAdvice } from "./advice.ts";
import { assistantSettings, memoryKeys } from "./config.ts";
import { shownNames } from "./names.ts";
import { CLAUDE_URL, createClaude } from "./request.ts";
import { callTool } from "./tool-call.ts";
import { createTurnNames } from "@sync-stellar/assistant/pack";
import { newTurnSalt, type LookRecord } from "@sync-stellar/assistant/shapes";
import type { Reads } from "@sync-stellar/assistant/postgres";

describe("asking Sync to choose", () => {
  it.each([
    "should we put it in the pool", "Should we really, all of it?", "shall I sell", "can we safely take half out", "could we safely",
    "is it worth it", "Is this, do you think, a good idea", "would it be wise to wait", "is it safe", "is now the right time",
    "what would you do", "what do you think we should do", "which is better, XLM or USDC", "ought we to wait", "worth it?",
    "is USDC safe?", "is lending in that pool risky", "is XLM a good investment?", "what's the best coin?", "buy the dip?", "is XLM going to go up?",
    "will it recover?", "will USDC lose its peg", "what is the safest pool", "are stablecoins really safe", "what is the best time to sell",
  ])("is seen in %j", (question) => expect(asksAdvice(question)).toBe(true));

  it.each([
    "what did we decide", "how much is in the group", "can we see the rules", "who signed the change", "is the deposit confirmed",
    "when does my withdrawal arrive", "what is it worth", "did Ravi say we should wait", "how does a safety pause work",
    "is my passkey safe if I lose my phone", "is our account safe from Sync", "will my withdrawal be paid today", "is the pool open", "how much did XLM fall",
    "is the vote going to end tonight", "who will sign next", "is the group paused",
  ])("is not seen in %j", (question) => expect(asksAdvice(question)).toBe(false));
});

describe("the request to Claude", () => {
  const request = { kind: "CATCH_UP" as const, place: "CATCH_UP" as const, messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "Catch me up." }] }] };

  it("has only what our code chose, and the key only in its header", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const claude = createClaude("sk-ant-planted", async (url, init) => { seen.push({ url, init }); throw new Error("sk-ant-planted leaked"); });
    const body = claude.body(request);
    const parsed = JSON.parse(body) as { tools: { name: string }[]; system: { cache_control?: object }[] };
    expect(Object.keys(parsed).sort()).toEqual(["cache_control", "max_tokens", "messages", "model", "output_config", "system", "tools"]);
    expect(parsed.system[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(parsed.tools.map((t) => t.name)).toEqual(["context", "group_money", "group_rules", "group_history"]);
    const reply = await claude.send(body, AbortSignal.timeout(1_000));
    expect(reply).toEqual({ ok: false, code: "MODEL_LOST", cost: "UNKNOWN", retryInMs: null });
    expect(seen[0]!.url).toBe(CLAUDE_URL);
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(body + JSON.stringify(reply) + JSON.stringify(claude)).not.toContain("planted");
  });

  it("books writes to the cache that are not said to be short at the dearer price", async () => {
    const reply = (usage: object) => createClaude("k", async () => new Response(JSON.stringify({
      id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text: "{}" }], stop_reason: "end_turn", stop_sequence: null, usage,
    }))).send("{}", AbortSignal.timeout(1_000));
    expect((await reply({ input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 50, cache_read_input_tokens: 3, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 } })).cost)
      .toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite5m: 20, cacheWrite1h: 30 });
    expect((await reply({ input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 50 })).cost).toMatchObject({ cacheWrite5m: 0, cacheWrite1h: 50 });
  });

  it("reports only safe error type and error code from refusals, never message", async () => {
    const send = (status: number, body: BodyInit | null, headers: Record<string, string> = {}, signal = AbortSignal.timeout(1_000)) =>
      createClaude("k", async () => new Response(body, { status, headers })).send("{}", signal);
    expect(await send(400, JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "SECRET_WORDS" } })))
      .toEqual({ ok: false, code: "REQUEST_REFUSED", cost: "NOTHING", retryInMs: null, status: 400, detail: "invalid_request_error" });
    expect(await send(429, JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "SECRET_WORDS", details: { error_code: "enforced_spend_limit_reached" } } })))
      .toEqual({ ok: false, code: "MODEL_LIMIT", cost: "NOTHING", retryInMs: null, status: 429, detail: "rate_limit_error enforced_spend_limit_reached" });
    expect(await send(400, JSON.stringify({ type: "error", error: { type: "Bad-Type", message: "SECRET_WORDS", details: { error_code: "also_bad-code" } } })))
      .toEqual({ ok: false, code: "REQUEST_REFUSED", cost: "NOTHING", retryInMs: null, status: 400 });
    expect(await send(400, JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "x".repeat(2_500) } })))
      .toEqual({ ok: false, code: "REQUEST_REFUSED", cost: "NOTHING", retryInMs: null, status: 400 });
    expect(await send(400, "not json"))
      .toEqual({ ok: false, code: "REQUEST_REFUSED", cost: "NOTHING", retryInMs: null, status: 400 });
    const failingStream = new ReadableStream({ start(controller) { controller.error(new Error("boom")); } });
    expect(await send(500, failingStream))
      .toEqual({ ok: false, code: "MODEL_BUSY", cost: "UNKNOWN", retryInMs: 1_000, status: 500 });
    const hanging = new ReadableStream({ start() {} });
    expect(await send(529, hanging, {}, AbortSignal.timeout(30)))
      .toEqual({ ok: false, code: "MODEL_BUSY", cost: "NOTHING", retryInMs: 1_000, status: 529 });
    // x-should-retry: false stops a second send on 429, 500 and 529.
    expect(await send(429, null, { "retry-after": "1", "x-should-retry": "false" }))
      .toEqual({ ok: false, code: "MODEL_BUSY", cost: "NOTHING", retryInMs: null, status: 429 });
    expect(await send(500, null, { "x-should-retry": "false" }))
      .toEqual({ ok: false, code: "MODEL_BUSY", cost: "UNKNOWN", retryInMs: null, status: 500 });
    expect(await send(529, null, { "x-should-retry": "false" }))
      .toEqual({ ok: false, code: "MODEL_BUSY", cost: "NOTHING", retryInMs: null, status: 529 });
  });

  it("names only safe field paths when a reply does not fit, never values, input keys or unknown block types", async () => {
    const usage = { input_tokens: 1, output_tokens: 2 };
    const send = (body: object) => createClaude("k", async () => new Response(JSON.stringify({
      id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null, usage, ...body,
    }))).send("{}", AbortSignal.timeout(1_000));

    const extra = await send({ content: [{ type: "text", text: "secret_value_word", new_field: "secret_value_word" }] });
    expect(extra).toMatchObject({ ok: false, code: "REQUEST_REFUSED", detail: "content.text.new_field" });
    expect(JSON.stringify(extra)).not.toContain("secret_value_word");

    const badInput = await send({ content: [{ type: "tool_use", id: "toolu_1", name: "whats_available", input: { ["secret_key_inside_input_".repeat(4)]: "secret_value_word" } }] });
    expect(badInput).toMatchObject({ ok: false, code: "REQUEST_REFUSED", detail: "content.tool_use.input" });
    expect(JSON.stringify(badInput)).not.toContain("secret_key");
    expect(JSON.stringify(badInput)).not.toContain("secret_value_word");

    const badType = await send({ content: [{ type: "secret_block_type" }] });
    expect(badType).toMatchObject({ ok: false, code: "REQUEST_REFUSED", detail: "content.type" });
    expect(JSON.stringify(badType)).not.toContain("secret_block_type");

    const wrongModel = await send({ model: "claude-opus-5-6", content: [{ type: "text", text: "{}" }] });
    expect(wrongModel).toMatchObject({ ok: false, code: "REQUEST_REFUSED", detail: "model", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } });

    const many = await send({
      content: [
        { type: "text", text: "a", f_1: 1, f_2: 2, f_3: 3, f_4: 4, f_5: 5, f_6: 6, f_7: 7 },
      ],
    });
    expect(many.ok).toBe(false);
    if (!many.ok) expect(many.detail!.split(" ")).toHaveLength(5);
  });

  it("drops empty and whitespace-only text blocks while keeping thinking blocks intact", async () => {
    const usage = { input_tokens: 1, output_tokens: 2 };
    const send = (content: unknown[], stop_reason = "tool_use") => createClaude("k", async () => new Response(JSON.stringify({
      id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason, stop_sequence: null, usage, content,
    }))).send("{}", AbortSignal.timeout(1_000));

    const thinking = { type: "thinking", thinking: "", signature: "sig" };
    const use = { type: "tool_use", id: "toolu_1", name: "whats_available", input: { about: "ANY" } };
    const reply = await send([thinking, { type: "text", text: "" }, { type: "text", text: " \n\t " }, { type: "text", text: "  ", citations: null }, use]);
    expect(reply).toEqual({ ok: true, stopReason: "tool_use", content: [thinking, use], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } });

    // A blank text block with an unknown field is still refused and named.
    const badBlank = await send([{ type: "text", text: "", new_field: "secret" }, use]);
    expect(badBlank).toMatchObject({ ok: false, code: "REQUEST_REFUSED", detail: "content.text.text content.text.new_field" });
    expect(JSON.stringify(badBlank)).not.toContain("secret");

    // A reply whose only content was blank text is refused.
    const onlyBlank = await send([{ type: "text", text: "  \n " }], "end_turn");
    expect(onlyBlank).toMatchObject({ ok: false, code: "REQUEST_REFUSED", detail: "content" });
  });
});

describe("the names shown", () => {
  const show = (...names: string[]) => [...shownNames(names.map((name, i) => ({ id: String(i), name, username: `user_${i}` }))).values()];

  it.each([
    ["a Cyrillic a", "Ravi", "R\u0430vi"],
    ["a Greek o", "Tom", "T\u03bfm"],
  ])("gives the @username to the one with %s", (_what, latin, other) => {
    expect(show(latin, other)).toEqual([latin, `${other} (@user_1)`]);
  });

  it.each([
    ["I and l", "RavI", "Ravl"], ["i and l", "Ravi", "Ravl"], ["l and 1", "Bill", "Bi11"], ["l and |", "Neil", "Nei|"],
    ["a dotless i", "Ravi", "Rav\u0131"], ["o and 0", "Omar", "0mar"], ["O and 0 inside", "BOB", "B0B"],
    ["an accent", "Rene", "Ren\u00e9"], ["an accent written apart", "Jose", "Jose\u0301"], ["a dotted I", "Ines", "\u0130nes"],
  ])("tells apart two names that differ only by %s, showing each as written", (_what, one, two) => {
    expect(show(one, two)).toEqual([`${one} (@user_0)`, `${two} (@user_1)`]);
  });

  it.each(["\u0930\u0935\u093f \u0936\u0930\u094d\u092e\u093e", "\u0bb0\u0bb5\u0bbf \u0b95\u0bc1\u0bae\u0bbe\u0bb0\u0bcd"])("shows %s whole, with the @username", (name) => {
    expect(show(name)).toEqual([`${name} (@user_0)`]);
  });

  it.each(["Jos\u00e9 N\u00fa\u00f1ez", "Zo\u00eb", "S\u00f8ren O'Brien", "Ada 2"])("shows %s alone as it is", (name) => {
    expect(show(name)).toEqual([name]);
  });

  it("never cuts a @username, only the name before it", () => {
    const username = "abcdefghij_123456789";
    for (const name of ["x".repeat(80), "\u0bb0".repeat(80), `${"y".repeat(59)}@`]) {
      const shown = shownNames([{ id: "a", name, username }, { id: "b", name, username: null }]);
      expect(shown.get("a")!.endsWith(` (@${username})`)).toBe(true);
      expect(shown.get("b")!.endsWith(" (no @username)")).toBe(true);
      for (const text of shown.values()) expect(text.length).toBeLessThanOrEqual(60);
    }
  });
});

describe("the keys for what Sync remembers", () => {
  const keys = `one:${Buffer.alloc(32, 7).toString("base64")}`;

  it("are read with the AI off, before the rest takes them away", () => {
    const env = { AI_TEXT_KEYS: keys };
    const read = memoryKeys(env);
    expect(assistantSettings(env, "postgres://u:p@localhost/db")).toBeNull();
    expect(read.cipher).not.toBeNull();
    expect(read.markKey.equals(memoryKeys({ AI_TEXT_KEYS: keys }).markKey)).toBe(true);
    expect(env.AI_TEXT_KEYS).toBeUndefined();
  });

  it.each([undefined, "", "not a key list"])("leave private words closed with %j, and stop nothing", (value) => {
    const read = memoryKeys(value === undefined ? {} : { AI_TEXT_KEYS: value });
    expect(read.cipher).toBeNull();
    expect(read.markKey).toHaveLength(32);
  });

  it.each([
    ["an admin key", "sk-ant-admin01-SECRET_VALUE"],
    ["a non-ASCII character", "sk-ant-api03-SECRET_é"],
    ["a space", "sk-ant-api03-SECRET KEY"],
    ["a newline", "sk-ant-api03-SECRET\nKEY"],
  ])("refuses %s in ANTHROPIC_API_KEY without echoing any part of it", (_what, badKey) => {
    let caught: Error | null = null;
    try {
      assistantSettings({ AI_ENABLED: "1", ANTHROPIC_API_KEY: badKey, AI_TEXT_KEYS: keys }, "postgres://u:p@localhost/db");
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain("ANTHROPIC_API_KEY");
    expect(caught!.message).not.toContain("SECRET");
  });
});

describe("recorded look-ups from tool calls", () => {
  it("marks look-ups as failed when a tool throws or returns an unvouched result", async () => {
    const turn = {
      id: "t1", kind: "GROUP" as const, place: "GROUP" as const, groupId: "g1", asker: "u1", question: "q",
      names: createTurnNames(newTurnSalt()), clean: (s: string) => s, reads: {} as Reads, searched: [], passages: new Map(), looks: [] as LookRecord[],
    };
    const record: LookRecord = { kind: "GROUP_DEBT", groupId: "g1", span: "ALL", status: "WHOLE", readAt: new Date().toISOString(), count: 0 };
    await callTool({ run: async (t) => { t.looks?.push(record); throw new Error("boom"); } }, turn, { name: "group_money", input: { parts: ["DEBT"] } }, 1_000, AbortSignal.timeout(1_000));
    expect(turn.looks).toHaveLength(1);
    expect(turn.looks[0]?.status).toBe("FAILED");

    await callTool({
      run: async (t) => {
        t.looks?.push({ ...record, kind: "GROUP_PROPOSED_RULES" });
        return { ok: true, facts: [], messages: [], passages: [], people: [{ person: "m_bcdfghjk_b" as never, exact: true }], draft: null, more: false };
      },
    }, turn, { name: "group_rules", input: { part: "PROPOSED", rule: "NONE" } }, 1_000, AbortSignal.timeout(1_000));
    expect(turn.looks).toHaveLength(2);
    expect(turn.looks[1]?.status).toBe("FAILED");
  });
});
