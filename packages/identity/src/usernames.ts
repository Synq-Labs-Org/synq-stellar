/**
 * Usernames. The unique column decides; a hold only keeps a name for one sign-up ceremony, so that nobody makes a
 * passkey for a name that is gone. Every change to one name runs under that name's lock.
 */
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import type { PoolClient } from "pg";
import { normalizeUsername, USERNAME_PATTERN } from "@sync-stellar/schemas";

/** Held names per address at once, so names cannot be locked up. */
export const HOLDS_PER_ADDRESS = 5;
/** After a hold ran out, how long the same address waits before it may hold that name again. */
export const HOLD_PAUSE_MS = 5 * 60_000;

const RESERVED = new Set([
  "abuse", "account", "accounts", "admin", "administrator", "bank", "billing", "contact", "everyone", "help", "helpdesk", "here", "info",
  "mod", "moderator", "noreply", "null", "official", "payments", "root", "sdf", "security", "service", "soroban", "staff", "stellar",
  "support", "sync", "syncstellar", "system", "team", "treasury", "undefined", "verified", "verify", "wallet",
]);
/** Refused as any part of a name split at underscores and digits. */
const CLAIMS = new Set(["admin", "administrator", "helpdesk", "moderator", "official", "security", "stellar", "support"]);
const LETTERS: Record<string, string> = { "0": "o", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" };
/** The words a name may be read as: without its digits, and with them taken as letters. A 1 may stand for i or l. */
function readings(word: string): string[] {
  const mapped = word.replace(/[034578]/g, (d) => LETTERS[d]!);
  const read = (one: string) => mapped.replaceAll("1", one).replace(/[0-9]/g, "");
  return [word, word.replace(/[0-9]/g, ""), read("i"), read("l")];
}
const claims = (words: ReadonlySet<string>, form: string): boolean =>
  words.has(form) || (form.startsWith("sync") && words.has(form.slice(4))) || (form.endsWith("sync") && words.has(form.slice(0, -4)));
/** With every i as an l, for a name whose 1s stand for both at once ("0ff1c1a1"). */
const fold = (word: string): string => word.replaceAll("i", "l");
const FOLDED = new Set([...RESERVED].map(fold));

/** For a name that already matches the pattern. */
export function reservedUsername(name: string): boolean {
  const joined = name.replaceAll("_", "");
  const mixed = fold(readings(joined)[3]!);
  return readings(joined).some((form) => claims(RESERVED, form))
    || (name.includes("1") && claims(FOLDED, mixed))
    // Each part as typed, and the letters between its digits.
    || [...name.split("_").flatMap(readings), ...name.split(/[_0-9]+/)].some((part) => CLAIMS.has(part));
}

/**
 * Letters of other alphabets that look like the Latin letters used by the words below. Only those letters: this is not a
 * list of every confusable. Each is matched as typed and then as a small letter, so a capital is listed only where it
 * looks like something its small form does not (Greek capital upsilon is a Y, the small one a u).
 */
const LOOKALIKES: Record<string, string> = {
  a: "аαɑᴀ", b: "ьвβʙ", c: "сϲƈᴄ", d: "ԁɗᴅ", e: "еεҽɛᴇ", f: "ғϝƒꜰ", h: "һհнʜΗ", i: "іιɪıӏǀ", k: "кκᴋ", l: "ʟɩ", m: "мᴍΜ", n: "ոɴηƞΝ",
  o: "оοօᴏøσ", p: "рρᴘ", r: "гʀᴦ", s: "ѕꜱʂՏ", t: "тτᴛ", u: "υսᴜ", y: "уүʏγყΥ",
};
const LATIN = new Map(Object.entries(LOOKALIKES).flatMap(([latin, others]) => [...others].map((other) => [other, latin] as const)));

/** Letters drawn as emoji (dark circles and squares, flag letters), by where each alphabet starts. Unicode gives them no
 * plain form, unlike the other boxed and circled ones. */
const EMOJI_ALPHABETS = [0x1f150, 0x1f170, 0x1f1e6];
const emojiLetter = (c: string): string => {
  const at = c.codePointAt(0)!;
  const start = EMOJI_ALPHABETS.find((from) => at >= from && at < from + 26);
  return start === undefined ? c : String.fromCharCode(97 + at - start);
};

/** A name as words of small Latin letters where it looks like them: styled and full-width letters, accents and
 * look-alikes are undone. Whatever else separates letters separates words. */
function words(name: string, invisible: "" | " ", symbols: boolean): string[] {
  const read = symbols ? [...name].map(emojiLetter).join("").replaceAll("$", "s") : name;
  const plain = read.normalize("NFKC").normalize("NFD").replace(/[\p{M}\p{Lm}]/gu, "").replace(/\p{Default_Ignorable_Code_Point}|\p{Cf}/gu, invisible);
  return [...plain].map((c) => LATIN.get(c) ?? LATIN.get(c.toLowerCase()) ?? c.toLowerCase()).join("").match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Each way a name may be read: an invisible character joins or parts, and a "$" or emoji letter is a letter or a mark. */
const spellings = (name: string): string[][] =>
  (["", " "] as const).flatMap((invisible) => [words(name, invisible, true), words(name, invisible, false)]);

/** What a whole display name may not be made of. "stellar" alone stays a name; with any other of these it is refused. */
const POSES = ["sync", "stellar", "support", "administrator", "admin", "helpdesk", "moderator", "official", "security", "team", "staff"];
/** Short words that pose only beside Sync or Stellar: "Ai" is a name on its own. */
const BESIDE = ["ai", "assistant", "bot"];
/** What makes one word of "sync" and it a claim ("SyncPay"), while "Syncere" stays a name. */
const WITH_SYNC = new Set([...RESERVED, ...BESIDE, "app", "bank", "billing", "care", "desk", "help", "pay", "payments", "service", "treasury", "wallet"].map(fold));
/** What a group's name may not be made of together with Sync or Stellar. */
const GROUP_POSES = [...POSES, ...BESIDE, "bank", "help", "payments", "wallet"];
const whole = (parts: readonly string[]): RegExp => new RegExp(`^(?:${parts.map(fold).join("|")})+$`);
const POSING = whole(POSES);
const GROUP_POSING = whole(GROUP_POSES);
const ASSISTANT = new RegExp(`^(?:(?:sync|stellar)(?:${BESIDE.map(fold).join("|")})|(?:${BESIDE.map(fold).join("|")})(?:sync|stellar))$`);

/** With i and l taken as one letter, so "OfficiaI" is read for what it shows. */
const forms = (word: string): string[] => readings(word).map(fold);
const readsAsSync = (word: string): boolean => readings(word).includes("sync") || forms(word).some((form) =>
  (form.startsWith("sync") && WITH_SYNC.has(form.slice(4))) || (form.endsWith("sync") && WITH_SYNC.has(form.slice(0, -4))));
const madeOf = (pattern: RegExp, form: string): boolean => pattern.test(form) && form.replaceAll("stellar", "") !== "";
const posesAs = (word: string): boolean => forms(word).some((form) => madeOf(POSING, form) || ASSISTANT.test(form));

/**
 * A display name that would be taken for Sync, its assistant or its staff: any word of it reads as "sync" alone or joined
 * to a word of ours (also spelled out letter by letter), or the whole of it reads as support, an administrator and the
 * like. "You" alone is kept too: lists of members call the reader so. Only for new names.
 */
export function reservedDisplayName(name: string): boolean {
  return spellings(name).some((found) => found.join("").replaceAll("0", "o") === "you" || posesAs(found.join("")) || found.some((_, from) => {
    let run = "";
    for (const word of found.slice(from)) {
      run += word;
      if (readsAsSync(run)) return true;
    }
    return false;
  }));
}

/**
 * A group name that would be taken for a room of ours. Far narrower than for a person: only a name that is Sync or
 * Stellar and nothing but such words, so that "Sunday Sync" and "Stellar friends" stay. Only for new names.
 */
export function reservedGroupName(name: string): boolean {
  return spellings(name).some((found) => forms(found.join("")).some((form) => /sync|stellar/.test(form) && madeOf(GROUP_POSING, form)));
}

/** The name as given, or the refusal. Call it before anything is made for the name. */
export function requireDisplayName(name: string): string {
  if (reservedDisplayName(name)) throw new Refusal("DISPLAY_NAME_RESERVED");
  return name;
}

export function requireGroupName(name: string): string {
  if (reservedGroupName(name)) throw new Refusal("GROUP_NAME_RESERVED");
  return name;
}

/** The normalised name, or the reason it can never be one. */
export function readUsername(typed: string): { name: string; status: "OK" | "INVALID" | "RESERVED" } {
  const name = normalizeUsername(typed);
  return { name, status: !USERNAME_PATTERN.test(name) ? "INVALID" : reservedUsername(name) ? "RESERVED" : "OK" };
}

export function requireUsername(typed: string): string {
  const { name, status } = readUsername(typed);
  if (status !== "OK") throw new Refusal(status === "INVALID" ? "USERNAME_INVALID" : "USERNAME_RESERVED");
  return name;
}

const lock = (client: PoolClient, key: string) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
export const owned = async (db: Pick<Pool, "query">, name: string): Promise<boolean> =>
  Boolean((await db.query("SELECT 1 FROM users WHERE username = $1 UNION ALL SELECT 1 FROM retired_usernames WHERE username = $1", [name])).rowCount);

const before = (now: Date): Date => new Date(now.getTime() - HOLD_PAUSE_MS);

/** A hold by this address that ended within the pause, after at least one before it: that address alone has to wait. */
const waiting = async (db: Pick<Pool, "query">, name: string, addressHash: string, now: Date): Promise<boolean> =>
  Boolean((await db.query(
    "SELECT 1 FROM username_holds WHERE username = $1 AND address_hash = $2 AND expires_at <= $3 AND expires_at > $4 AND holds >= 2",
    [name, addressHash, now, before(now)])).rowCount);

/** Advice only. A name held by someone at another address reads as taken. Only the address that has to wait reads WAIT. */
export async function usernameStatus(pool: Pool, typed: string, addressHash: string, now = new Date()): Promise<"AVAILABLE" | "TAKEN" | "INVALID" | "RESERVED" | "WAIT"> {
  const { name, status } = readUsername(typed);
  if (status !== "OK") return status;
  const held = await pool.query(
    "SELECT 1 FROM username_holds WHERE username = $1 AND address_hash <> $2 AND expires_at > $3 AND NOT released",
    [name, addressHash, now]);
  if (held.rowCount || (await owned(pool, name))) return "TAKEN";
  return (await waiting(pool, name, addressHash, now)) ? "WAIT" : "AVAILABLE";
}

/**
 * Holds a normalised name for one ceremony. The same address may take its own hold over, after a cancelled prompt, but
 * it keeps its first expiry, so that asking again holds nothing for longer. Once that hold has ended it may hold the
 * name once more; after the second in a row it waits. The count starts over after the pause, or when someone else holds it.
 */
export async function holdUsername(pool: Pool, name: string, hold: { challengeId: string; addressHash: string; expiresAt: Date; now: Date }): Promise<void> {
  await withTransaction(pool, async (client) => {
    await lock(client, `holds:${hold.addressHash}`);
    await lock(client, `username:${name}`);
    await client.query("DELETE FROM username_holds WHERE address_hash = $1 AND expires_at <= $2", [hold.addressHash, before(hold.now)]);
    if (await owned(client, name)) throw new Refusal("USERNAME_TAKEN");
    if (await waiting(client, name, hold.addressHash, hold.now)) throw new Refusal("USERNAME_WAIT");
    const others = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM username_holds WHERE address_hash = $1 AND username <> $2 AND expires_at > $3 AND NOT released",
      [hold.addressHash, name, hold.now]);
    if (others.rows[0]!.n >= HOLDS_PER_ADDRESS) throw new Refusal("RATE_LIMITED");
    const held = await client.query(
      `INSERT INTO username_holds AS h (username, challenge_id, address_hash, expires_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (username) DO UPDATE SET challenge_id = $2, address_hash = $3, released = false,
           expires_at = CASE WHEN h.address_hash = $3 AND h.expires_at > $5 THEN h.expires_at ELSE $4 END,
           holds = CASE WHEN h.address_hash <> $3 THEN 1 WHEN h.expires_at > $5 THEN h.holds ELSE h.holds + 1 END
         WHERE h.address_hash = $3 OR h.expires_at <= $5 OR h.released`,
      [name, hold.challengeId, hold.addressHash, hold.expiresAt, hold.now]);
    if (held.rowCount !== 1) throw new Refusal("USERNAME_TAKEN");
  });
}

/** Frees the name for others. The row stays, so that the same address does not start a new window by failing. */
export async function releaseHold(pool: Pool, challengeId: string): Promise<void> {
  await pool.query("UPDATE username_holds SET released = true WHERE challenge_id = $1", [challengeId]);
}

/**
 * Inside the transaction that creates the user. The passkey exists by now, so a name that is gone leaves the account
 * without one (to be chosen later) instead of failing the sign-up. It is gone when a member has it, or when someone
 * holds it past the end of this ceremony, which only a later holder can.
 */
export async function claimHeldUsername(client: PoolClient, userId: string, name: string, ceremonyEnds: Date, now = new Date()): Promise<void> {
  await lock(client, `username:${name}`);
  const claimed = await client.query(
    `UPDATE users SET username = $2 WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM users WHERE username = $2)
       AND NOT EXISTS (SELECT 1 FROM retired_usernames WHERE username = $2)
       AND NOT EXISTS (SELECT 1 FROM username_holds WHERE username = $2 AND NOT released AND expires_at > $3 AND expires_at > $4)`,
    [userId, name, now, ceremonyEnds]);
  if (claimed.rowCount) await client.query("DELETE FROM username_holds WHERE username = $1", [name]);
}

/** For a member who has none. A name cannot be changed. */
export async function setUsername(pool: Pool, userId: string, typed: string, now = new Date()): Promise<void> {
  const name = requireUsername(typed);
  await withTransaction(pool, async (client) => {
    await lock(client, `username:${name}`);
    const current = await client.query<{ username: string | null }>("SELECT username FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId]);
    if (current.rows[0]?.username !== null) throw new Refusal("USERNAME_ALREADY_SET");
    const held = await client.query("SELECT 1 FROM username_holds WHERE username = $1 AND expires_at > $2 AND NOT released", [name, now]);
    if (held.rowCount || (await owned(client, name))) throw new Refusal("USERNAME_TAKEN");
    await client.query("UPDATE users SET username = $2 WHERE id = $1", [userId, name]);
  });
}
