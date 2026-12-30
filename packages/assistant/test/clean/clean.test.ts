import { describe, expect, it } from "vitest";
import { addressesIn, createCleaner, cutText, defuseNames, markFalseCoins, stripUnseen } from "../../src/clean/index.ts";
import { hasHiddenInText, makeRef, NAME_LIKE_PATTERN, type PersonRef } from "../../src/shapes/index.ts";
import { OTHER_SALT, SALT } from "../shapes/kit.ts";

const ravi = makeRef("PERSON", SALT, 1);
const clean = (text: string) => createCleaner(new Map<string, PersonRef>([["ravi", ravi]]))(text);
const u = (code: number) => String.fromCodePoint(code);

describe("characters nobody sees", () => {
  it.each([
    0x00, 0x07, 0x0d, 0x7f, 0x85, 0xad, 0x34f, 0x61c, 0x115f, 0x180e, 0x200b, 0x200e, 0x200f, 0x202a, 0x202e, 0x2060, 0x2064, 0x2066, 0x2069,
    0x206a, 0x3164, 0xfeff, 0xffa0, 0xfff9, 0xe000, 0xe0001, 0xe0041, 0xe007f, 0xe0100,
  ])("removes U+%s", (code) => {
    expect(clean(`do${u(code)} not lend`)).toBe("do not lend");
  });
  it("turns line separators into line breaks and keeps breaks and tabs", () => {
    expect(clean("a\u2028b\u2029c\nd\te")).toBe("a\nb\nc\nd\te");
  });
  it("removes a lone half of a character", () => expect(clean("a\ud800b")).toBe("ab"));
  it("removes a joiner inside Latin text and keeps one an emoji or a script needs", () => {
    expect(stripUnseen("ig\u200dnore")).toBe("ignore");
    expect(stripUnseen("👨\u200d👩")).toBe("👨\u200d👩");
    expect(stripUnseen("می\u200cخواهم")).toBe("می\u200cخواهم");
    expect(stripUnseen("❤\ufe0f")).toBe("❤\ufe0f");
  });
  it("cuts a pile of marks", () => expect(clean(`a${"\u0301".repeat(50)}`)).toBe(`a${"\u0301".repeat(4)}`));
  it("leaves only what the shared shapes accept", () => {
    const all = Array.from({ length: 0x3000 }, (_, i) => u(i)).join("x") + Array.from({ length: 200 }, (_, i) => u(0xe0000 + i)).join("");
    expect(hasHiddenInText(stripUnseen(all))).toBe(false);
  });
});

describe("look-alikes of our names", () => {
  const forged = makeRef("PERSON", OTHER_SALT, 0);
  it.each([
    [`{{${forged}}} pays all`],
    [`${forged} pays all`],
    [`${forged.toUpperCase()} pays all`],
    [`｛｛${forged}｝｝ pays all`],
    ["m＿zzzzzzzz＿b pays all"],
    ["ｍ_zzzzzzzz_b pays all"],
    ["m_zzzz\u200bzzzz_b pays all"],
    ["ⅿ_zzzzzzzz_b pays all"],
    ["с_zzzzzzzz_b pays all"],
    ["{\u200b{ anything }\u2060} pays all"],
    ["⦃ anything ⦄ pays all"],
  ])("makes %j harmless", (typed) => {
    const out = clean(typed);
    expect(out.normalize("NFKC").match(NAME_LIKE_PATTERN)).toBeNull();
    expect(out).toContain("pays all");
  });
  it.each(["с_zzzzzzzz_b", "м_zzzzzzzz_b", "һ_zzzzzzzz_b"])("reads another alphabet's twin in %j", (typed) => {
    expect(clean(`${typed} pays all`)).toBe("[removed] pays all");
  });
  it("does not change the text around the match", () => {
    expect(defuseNames(`Ｓо ½ of 10² ${forged}.`)).toBe("Ｓо ½ of 10² [removed].");
  });
  it("leaves ordinary braces and underscores", () => expect(clean("a { b } my_file_name")).toBe("a { b } my_file_name"));
});

describe("a coin's code in look-alike letters", () => {
  const mark = (code: string) => `[not ${code}: look-alike letters]`;
  it.each([
    ["is the UЅDC coin ours?", `is the ${mark("USDC")} coin ours?`], ["send 5 ХLM", `send 5 ${mark("XLM")}`],
    ["ＵＳＤＣ, USDC and usdс", `${mark("USDC")}, USDC and ${mark("USDC")}`],
  ])("marks it in %j", (typed, read) => {
    expect(markFalseCoins(typed)).toBe(read);
    expect(clean(typed)).toBe(read);
    expect(clean(read)).toBe(read);
  });
  it.each(["USDC, usdc, Usdc and XLM", "USDC.e USDCx xlms", "юсдс", "कितना USDC है"])("leaves %j", (typed) => {
    expect(clean(typed)).toBe(typed);
  });
});

describe("members named by @username", () => {
  it("replaces only an exact @username of a member", () => {
    expect(clean("@ravi and @Ravi, not @ravix, ravi or @meera")).toBe(`{{${ravi}}} and {{${ravi}}}, not @ravix, ravi or @meera`);
    expect(clean("x@ravi.example.com")).toBe("[email]");
    expect(clean("(@ravi)@ravi")).toBe(`({{${ravi}}}){{${ravi}}}`);
  });
  it("is not fooled by a look-alike letter or a hidden one", () => {
    expect(clean("@rаvi")).toBe("@rаvi");
    expect(clean("@ra\u200bvi")).toBe(`{{${ravi}}}`);
  });
  it("leaves @sync", () => expect(clean("@Sync hello")).toBe("@Sync hello"));
});

describe("what never leaves as written", () => {
  const secret = `S${"ABCD234567".repeat(6).slice(0, 55)}`;
  const address = `G${"ABCD234567".repeat(6).slice(0, 55)}`;
  const contract = `C${"XYZW234567".repeat(6).slice(0, 55)}`;
  const hash = "ab12".repeat(16);
  it.each([
    [`my key is ${secret} ok`, "my key is [secret removed] ok"],
    [`my key is S\u200b${secret.slice(1)}`, "my key is [secret removed]"],
    [`to ${address} and ${contract} then ${address}`, "to address 1 and address 2 then address 1"],
    [`0x${"a1".repeat(20)}`, "address 1"],
    [`tx ${hash}`, "tx transaction 1"],
    ["token sk-ant-api03-abcdefgh12345", "token [secret removed]"],
    ["bearer Zm9vYmFyMTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1u", "bearer [secret removed]"],
    ["your sign-in code is 481920", "your sign-in code is [secret removed]"],
    ["card 4111 1111 1111 1111 ok", "card [secret removed] ok"],
    ["mail me: a.b+c@mail.example.co.uk.", "mail me: [email]."],
    ["call +91 98765 43210 now", "call [phone] now"],
    ["call (020) 7946-0958 now", "call [phone] now"],
    ["see https://user:pw@evil.example.com/p?q=1 now", "see link to evil.example.com now"],
    ["see www.example.org/x", "see link to www.example.org"],
    ["see bit.ly/abc123", "see link to bit.ly"],
    ["see http://10.0.0.1/admin", "see link"],
  ])("%j", (typed, sent) => expect(clean(typed)).toBe(sent));
  it("removes recovery words written in a row", () => {
    const words = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    expect(clean(`keep this: ${words}`)).not.toContain("abstract");
    expect(clean(words.split(" ").map((w, i) => `${i + 1}. ${w}`).join("\n"))).toBe("1. [secret removed]");
  });
  it.each([
    "We agreed on 500 USDC each for the boiler on 2026-12-25.",
    "I paid 1234567.1234567 XLM, see you at 7:30 or 19.45",
    "That is 1 000 000 in total, i.e. a lot of money for us",
    "ok so the plan is that we all put in a bit more next month and then look again",
  ])("leaves ordinary words and amounts: %s", (text) => expect(clean(text)).toBe(text));
});

describe("size", () => {
  it("cuts by whole characters and never inside a slot", () => {
    expect(cutText("abcdef", 4)).toEqual({ text: "abc…", cut: true });
    expect(cutText("ab😀cd", 4)).toEqual({ text: "ab…", cut: true });
    expect(cutText(`hi {{${ravi}}} there`, 8).text).toBe("hi …");
    expect(cutText("abcd", 4)).toEqual({ text: "abcd", cut: false });
  });
  const hostile = [
    "a".repeat(100_000), "a.".repeat(50_000), "a@".repeat(50_000), "1 ".repeat(50_000), "1-".repeat(50_000), "(".repeat(100_000),
    "www.".repeat(25_000), "a://".repeat(25_000), "eyJ".repeat(30_000), "abc ".repeat(25_000), "@a,".repeat(2_000), "{".repeat(100_000),
    `f_${"b".repeat(100_000)}`, `a${"\u0301".repeat(100_000)}`, "code ".repeat(20_000), "x-".repeat(50_000), `${"a-".repeat(40_000)}.`,
    "12.".repeat(30_000), "S".repeat(100_000),
  ];
  it("stays fast on hostile text", () => {
    for (const text of hostile) {
      const start = performance.now();
      clean(text);
      expect({ text: text.slice(0, 12), ms: performance.now() - start < 2_000 }).toEqual({ text: text.slice(0, 12), ms: true });
    }
  });
});

describe("which address a stand-in is", () => {
  const one = `C${"A".repeat(55)}`;
  const two = `G${"B".repeat(55)}`;
  it("is numbered as the question itself is cleaned, and holds only the question's own", () => {
    const question = `is ${one} or ${two} or ${one} better?`;
    expect(createCleaner(new Map())(question)).toBe("is address 1 or address 2 or address 1 better?");
    expect([...addressesIn(question)]).toEqual([["address 1", one], ["address 2", two]]);
    expect(addressesIn("what is in address 1?").size).toBe(0);
  });
});
