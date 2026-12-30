/**
 * The facts behind "Who can see this" (apps/web/src/views/who-sees/words.ts). One test for each fact a line rests on.
 * A failure means a screen now says something untrue: change the named line, then the test.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOTICE, OWN_NOTICE } from "../../apps/api/src/assistant/notice.ts";
import { explorerTx } from "../../apps/web/src/lib/network.ts";
import {
  acceptGroupInvitation, acceptRequest, createGroup, inviteToGroup, listMembers, listPeople, postDirectMessage, postMessage,
  readDirectMessages, readEvents, removeContact, sendRequest,
} from "../../packages/conversation/src/index.ts";
import { routerArguments, type PaymentIntent } from "../../packages/payments/src/index.ts";
import { ASSETS } from "../../packages/registry/src/index.ts";
import { createDatabase, type TestDatabase } from "../integration/ai-retrieval/database.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const sources = (folder: string): { path: string; text: string }[] => readdirSync(join(ROOT, folder), { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.includes("node_modules"))
  .map((file) => ({ path: `${folder}/${file}`, text: read(`${folder}/${file}`) }));
/** One public function of a contract, from its name to the brace that closes it. */
const contractFn = (path: string, name: string): string => new RegExp(`pub fn ${name}\\([\\s\\S]*?\\n    \\}`).exec(read(path))?.[0] ?? "";

let db: TestDatabase;
let ravi = "", ada = "", noor = "";
const person = async (name: string): Promise<string> => {
  const id = randomUUID();
  await db.pool.query("INSERT INTO users (id, display_name, network_id, username, smart_account) VALUES ($1, $2, $3, $4, $5)",
    [id, name, "0".repeat(64), name.toLowerCase(), `C${randomBytes(40).toString("hex").toUpperCase().replace(/[0189]/g, "A").slice(0, 55)}`]);
  return id;
};
const contacts = async (a: string, b: string): Promise<string> => {
  const asked = await sendRequest(db.pool, a, b);
  return (await acceptRequest(db.pool, b, (await listPeople(db.pool, b)).incoming.find((r) => r.person.userId === a)?.requestId ?? asked.requestId!)).chatId;
};
const said = (events: Awaited<ReturnType<typeof readEvents>>["events"]) => events.flatMap((e) => (e.kind === "MESSAGE" ? [(e.payload as { text: string }).text] : []));

let group = "", chat = "", invited: Awaited<ReturnType<typeof listPeople>>;
beforeAll(async () => {
  db = await createDatabase();
  [ada, ravi, noor] = [await person("Ada"), await person("Ravi"), await person("Noor")];
  chat = await contacts(ada, ravi);
  await contacts(ada, noor);
  group = (await createGroup(db.pool, ada, { name: "Lisbon trip" })).id;
  await inviteToGroup(db.pool, ada, group, ravi);
  await acceptGroupInvitation(db.pool, ravi, (await listPeople(db.pool, ravi)).invitations[0]!.invitationId);
  await postMessage(db.pool, ada, group, { clientKey: "before-noor-1", text: "written before Noor joined" });
  await inviteToGroup(db.pool, ada, group, noor);
  invited = await listPeople(db.pool, noor);
}, 60_000);
afterAll(async () => { await db?.drop(); });

describe("a group", () => {
  it("shows the invited its name, and no chat before joining", async () => {
    expect(invited.invitations.map((i) => i.groupName), "words.ts, group().foot: 'Someone invited sees the name'").toEqual(["Lisbon trip"]);
    await expect(readEvents(db.pool, noor, group), "words.ts, join(): the chat is read only after joining").rejects.toThrow();
  });

  it("gives a new member the chat from before they joined", async () => {
    await acceptGroupInvitation(db.pool, noor, invited.invitations[0]!.invitationId);
    expect(said((await readEvents(db.pool, noor, group)).events),
      "words.ts, MEMBERS, ALONE, join() 'You read the earlier chat; later members read yours' and ask().foot").toContain("written before Noor joined");
  });

  it("gives every member the others' names and addresses", async () => {
    const members = await listMembers(db.pool, noor, group);
    const account = (await db.pool.query<{ smart_account: string }>("SELECT smart_account FROM users WHERE id = $1", [ada])).rows[0]!.smart_account;
    expect(members.find((m) => m.userId === ada), "words.ts, MEMBERS 'and your address', join() 'Get your name and address'")
      .toMatchObject({ displayName: "Ada", smartAccount: account });
  });

  it("keeps the chat readable by Sync", async () => {
    const stored = await db.pool.query<{ text: string }>("SELECT payload->>'text' AS text FROM chat_events WHERE group_id = $1 AND kind = 'MESSAGE'", [group]);
    expect(stored.rows.map((r) => r.text), "words.ts, group() and join(): 'it can read the chat'").toContain("written before Noor joined");
  });

  it("puts members' shares and the vault's money where anyone can read them", () => {
    for (const name of ["valuation", "shares", "holders"]) {
      const body = contractFn("contracts/asset-vault/src/lib.rs", name);
      expect(body, `words.ts, group() 'Anyone' line: ${name} was not found`).not.toBe("");
      expect(body, `words.ts, group() 'Anyone' line: ${name} now asks for permission`).not.toContain("require_auth");
    }
  });

  it("puts no name and no chat on the ledger", () => {
    for (const contract of ["asset-vault", "asset-mandate", "payment-router", "group-vault", "mandate"]) {
      expect(read(`contracts/${contract}/src/lib.rs`), `words.ts, 'Not names or chat': ${contract} now takes a text`).not.toMatch(/\b(name|display_name|message|note)\s*:\s*(String|soroban_sdk::String)/);
    }
  });
});

describe("a payment", () => {
  const address = (letter: string): string => `C${letter.repeat(55)}`;
  const hex = (letter: string): string => letter.repeat(64);
  const intent = {
    intentId: hex("1"), expiresLedger: 10, fee: { assetId: "USDC", atoms: "1", mode: "USDC" },
    terms: { kind: "PAYMENT", payer: { address: address("A") }, recipient: { address: address("B") }, amountAtoms: "250000000", reference: hex("9") },
  };

  it("carries both addresses and the amount to the contract, and no name, note or reference", () => {
    const usdc = ASSETS.find((a) => a.symbol === "USDC")!.id;
    const args = routerArguments({ ...intent, fee: { ...intent.fee, assetId: usdc }, terms: { ...intent.terms, inputAssetId: usdc } } as unknown as PaymentIntent);
    const written = JSON.stringify(args);
    const line = "words.ts, payment() 'Anyone' line: 'both addresses … Not your names'";
    expect(written, line).toContain(address("A"));
    expect(written, line).toContain(address("B"));
    expect(written, line).toContain("250000000");
    expect(written, line).not.toContain(hex("9"));
    expect(args, line).toHaveLength(5);
  });

  it("is announced by the router with both addresses and the amount, and nothing that names anybody", () => {
    const event = /pub struct Settled \{[\s\S]*?\n\}/.exec(read("contracts/payment-router/src/lib.rs"))?.[0] ?? "";
    const fields = [...event.matchAll(/pub (\w+):/g)].map((m) => m[1]);
    expect(fields, "words.ts, payment() 'Anyone' line").toEqual(["action", "actor", "id", "member", "to", "asset", "amount", "fee_token", "fee", "shares"]);
  });

  it("signed by a linked wallet may carry no memo", () => {
    expect(read("apps/web/src/lib/walletSend.ts"), "words.ts, payment() wallet 'Not your names'").toContain('zero("it carries a memo")');
  });

  it("links to a ledger page on a site that is not Sync's", () => {
    expect(new URL(explorerTx("a".repeat(64))!).hostname, "words.ts, payment() and deposit(): 'Opening it shows that site your internet address'").toBe("stellar.expert");
  });
});

describe("contacts", () => {
  it("keeps direct chat readable by Sync and by both after a contact is removed", async () => {
    await postDirectMessage(db.pool, ada, chat, { clientKey: "direct-message-1", text: "only between us" });
    const stored = await db.pool.query<{ body: string }>("SELECT body FROM direct_messages WHERE chat_id = $1", [chat]);
    expect(stored.rows.map((r) => r.body), "words.ts, contact(): 'it can read this chat'").toEqual(["only between us"]);
    await removeContact(db.pool, ada, ravi);
    expect((await readDirectMessages(db.pool, ravi, chat)).messages.map((m) => m.text),
      "words.ts, contact().foot: 'Removing … does not take back old messages'").toEqual(["only between us"]);
  });

  it("puts nothing about who is a contact on the ledger", () => {
    const folders = readdirSync(join(ROOT, "contracts"), { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(ROOT, "contracts", d.name, "src/lib.rs")));
    expect(folders.length).toBeGreaterThan(8);
    for (const { name } of folders) {
      expect(read(`contracts/${name}/src/lib.rs`), `words.ts, contact() 'Not that you are contacts': ${name}`).not.toMatch(/fn \w*(contact|friend)/i);
    }
  });
});

describe("Sync's AI", () => {
  const AI = ["apps/api/src/assistant", "packages/assistant/src"];

  it("has no way to read a direct chat", async () => {
    const line = "words.ts, contact(): 'Does not read this chat'";
    for (const role of ["sync_ai", "sync_ai_owner"]) {
      const { rows } = await db.pool.query<{ may: boolean }>("SELECT has_table_privilege($1, 'direct_messages', 'SELECT') OR has_any_column_privilege($1, 'direct_messages', 'SELECT') AS may", [role]);
      expect(rows[0]!.may, line).toBe(false);
    }
    expect(AI.flatMap(sources).length).toBeGreaterThan(30);
    for (const file of AI.flatMap(sources)) expect(file.text, `${line}: ${file.path}`).not.toMatch(/direct_messages|DirectMessage/);
  });

  it("reads in a group only the words of members who said yes", async () => {
    await db.pool.query("INSERT INTO ai_consents (group_id, user_id, notice_version) VALUES ($1, $2, $3)", [group, ravi, NOTICE.version]);
    await postMessage(db.pool, ravi, group, { clientKey: "ravi-after-yes", text: "Ravi said yes first" });
    await postMessage(db.pool, noor, group, { clientKey: "noor-no-yes-1", text: "Noor never said yes" });
    const { rows } = await db.pool.query<{ text: string }>("SELECT text FROM ai_readable_messages WHERE group_id = $1", [group]);
    expect(rows.map((r) => r.text), "words.ts, groupAi(), ask() and join(): 'words of members who said yes'").toEqual(["Ravi said yes first"]);
  });

  it("is asked only by a person's own request", () => {
    const starts = sources("apps/api/src").flatMap((file) => [...file.text.matchAll(/turns\.(askPrivately|catchMeUp|forMessage|understand)\(/g)].map((m) => `${file.path}:${m[1]}`));
    expect(starts.sort(), "words.ts, 'Only when asked' and 'Only if … asks': something else now starts a question").toEqual([
      "apps/api/src/assistant/index.ts:forMessage", "apps/api/src/assistant/routes.ts:askPrivately", "apps/api/src/assistant/routes.ts:catchMeUp",
    ]);
  });

  it("is an outside service that may keep what it is sent", () => {
    for (const notice of [NOTICE, OWN_NOTICE]) {
      expect(notice.lines.join(" "), "words.ts: 'An outside AI service … may keep them'").toMatch(/sent to an outside AI service.*may keep/);
    }
  });

  it("shows a private question to its asker alone, sealed with a key Sync holds", () => {
    const turns = read("packages/assistant/src/postgres/turns.ts");
    expect(turns, "words.ts, ask() 'Nothing' for the others").toContain("(t.kind = 'GROUP' OR (t.asker = $1 AND m.joined_at <= t.created_at))");
    expect(turns, "words.ts, ask() 'Sync … It can read both'").toContain("cipher.open(value, row.id");
  });
});

describe("money from another chain", () => {
  it("waits in a contract that names the account it is for", () => {
    expect(contractFn("contracts/deposit-receiver/src/lib.rs", "__constructor"), "words.ts, cross(): 'Anyone can link that wallet to your Sync address'").toContain("member: Address");
    expect(read("apps/web/src/lib/invoiceArrivals.ts"), "words.ts, cross(): the personal receiver pays the member's own account").toContain("s.payee !== terms.account");
  });
});

describe("no other screen says the opposite", () => {
  it("nothing claims that nobody but you sees a private question: Sync can read it and an outside AI service may", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const root = new URL("../../apps/web/src/", import.meta.url).pathname;
    const wrong = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f))
      .filter((f) => /Nobody sees (that )?you asked|Only you see this/.test(readFileSync(root + f, "utf8")));
    expect(wrong).toEqual([]);
  });
});
