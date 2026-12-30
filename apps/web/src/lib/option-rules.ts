/**
 * An option card's "Fill the form" link into the group's rules form.
 * The address holds only `turnId.cardRef.place`. The rules page posts once with an empty body and idempotency key,
 * takes the reference out of the address immediately upon settling, checks groupId/mode/rulesHash and runs `fillRules`
 * whole or not at all. Nothing here proposes, signs, or sends. What a person has already typed is never overwritten.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { AssetTermsDto } from "@sync-stellar/schemas";
import { ApiFailure, failureOf, limited, sessionLost } from "./api.ts";
import { draftFrom, fillRules, type Draft, type RuleChange } from "./asset-groups-rules.ts";
import type { Mode } from "./asset-groups.ts";

const OPTION_PARAM = /\?option=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(k_[bcdfghjklmnpqrstvwxz]{8}_[bcdfghjklmnpqrstvwxz]{1,4})\.([0-3])$/i;

export interface OptionRef {
  readonly turnId: string;
  readonly cardRef: string;
  readonly place: number;
  readonly raw: string;
}

export interface OptionToken extends OptionRef {
  readonly nonce: number;
}

const fromOption = z.literal("option");
const coinSchema = z.enum(["USDC", "XLM"]);
const fillChangeSchema = z.union([
  z.strictObject({ rule: z.enum(["maxAction", "maxPeriodSpend", "agentBudget"]), coin: coinSchema, atoms: z.string(), from: fromOption }),
  z.strictObject({ rule: z.literal("minLiquidBps"), coin: coinSchema, bps: z.int().min(0).max(10_000), from: fromOption }),
  z.strictObject({ rule: z.literal("poolShareBps"), coin: coinSchema, pool: z.string(), bps: z.int().min(0).max(10_000), from: fromOption }),
  z.strictObject({ rule: z.literal("agentDays"), days: z.int().min(1).max(366), from: fromOption }),
]);

/** Matches `apps/api/src/assistant/press.ts` `pressedSchema`. */
export const pressedSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    groupId: z.uuid(),
    coin: coinSchema,
    mode: z.enum(["USDC_ONLY", "XLM_ONLY", "MIXED"]),
    rulesHash: z.string().nullable(),
    name: z.string(),
    worst: z.string(),
    morePower: z.boolean(),
    changes: z.array(fillChangeSchema),
  }),
  z.strictObject({ ok: z.literal(false), reason: z.string(), sentence: z.string() }),
]);
export type PressedOption = z.infer<typeof pressedSchema>;
export type PressedOk = Extract<PressedOption, { ok: true }>;

export function optionHref(groupId: string, turnId: string, cardRef: string, place: number): string {
  return `#/g/${encodeURIComponent(groupId)}/mandate?option=${turnId}.${cardRef}.${place}`;
}

export function optionRefIn(hash: string): OptionRef | null {
  const match = OPTION_PARAM.exec(hash);
  if (!match) return null;
  const [, turnId, cardRef, placeStr] = match;
  return { turnId: turnId!, cardRef: cardRef!, place: Number(placeStr), raw: `${turnId}.${cardRef}.${placeStr}` };
}

const ANY_OPTION = /\?option=[^/]*$/;
export const BAD_OPTION = "This link does not point to an option, so nothing was filled in.";

/**
 * Whether the page was reached by a link that names an option no card can have: a made-up place, or a cut-off address.
 * Nothing is asked of the server for it, and it is taken out of the address once it has been noticed.
 */
export function useBadOption(ready: boolean): boolean {
  const [bad, setBad] = useState(false);
  useEffect(() => {
    if (!ready) return;
    const look = () => {
      if (optionRefIn(location.hash)) return setBad(false);
      if (!ANY_OPTION.test(location.hash)) return;
      setBad(true);
      history.replaceState(history.state, "", `${location.pathname}${location.search}${location.hash.replace(ANY_OPTION, "")}`);
    };
    look();
    addEventListener("hashchange", look);
    return () => removeEventListener("hashchange", look);
  }, [ready]);
  return bad;
}

/** Takes the reference out of the address without adding a history entry, so reload and going back do not ask again. */
export function forgetOptionRef(ref: OptionRef): void {
  const current = optionRefIn(location.hash);
  if (current?.raw === ref.raw) {
    history.replaceState(history.state, "", `${location.pathname}${location.search}${location.hash.replace(OPTION_PARAM, "")}`);
  }
}

/** One in-flight request per option reference so StrictMode double-mounts only POST once. Cleared when settled. */
const onTheWay = new Map<string, Promise<PressedOption>>();

function postOption(ref: OptionRef): Promise<PressedOption> {
  const path = `/v1/assistant/turns/${encodeURIComponent(ref.turnId)}/options/${encodeURIComponent(`${ref.cardRef}.${ref.place}`)}`;
  return limited(path, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "idempotency-key": crypto.randomUUID(),
    },
    credentials: "same-origin",
    cache: "no-store",
    body: "{}",
  }, async (response) => {
    if (!response.ok) {
      const failure = await failureOf(response);
      if (failure.code === "SESSION_EXPIRED" || failure.code === "UNAUTHENTICATED") sessionLost();
      throw failure;
    }
    const parsed = pressedSchema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ApiFailure("UNREACHABLE", response.status);
    return parsed.data;
  });
}

function pressOnce(ref: OptionRef): Promise<PressedOption> {
  let pending = onTheWay.get(ref.raw);
  if (!pending) {
    pending = postOption(ref);
    onTheWay.set(ref.raw, pending);
    const done = () => { onTheWay.delete(ref.raw); };
    pending.then(done, done);
  }
  return pending;
}

/** The option reference this page was opened with; a new hashchange (even for the same option) bumps `nonce`. */
let nextNonce = 1;
export function useOptionRef(): OptionToken | null {
  const [token, setToken] = useState<OptionToken | null>(() => {
    if (typeof location === "undefined") return null;
    const found = optionRefIn(location.hash);
    return found ? { ...found, nonce: nextNonce++ } : null;
  });
  useEffect(() => {
    const moved = () => {
      const found = optionRefIn(location.hash);
      if (found) setToken({ ...found, nonce: nextNonce++ });
    };
    addEventListener("hashchange", moved);
    return () => removeEventListener("hashchange", moved);
  }, []);
  return token;
}

export type OptionRead =
  | { state: "none" }
  | { state: "reading" }
  | { state: "failed" }
  | { state: "read"; pressed: PressedOption };

export function useOptionRead(token: OptionToken | null): OptionRead {
  const [answered, setAnswered] = useState<{ nonce: number; read: OptionRead } | null>(null);
  useEffect(() => {
    if (!token) return;
    let live = true;
    const settle = (read: OptionRead) => {
      if (!live) return;
      forgetOptionRef(token);
      setAnswered({ nonce: token.nonce, read });
    };
    pressOnce(token).then(
      (pressed) => settle({ state: "read", pressed }),
      () => settle({ state: "failed" }),
    );
    return () => { live = false; };
  }, [token]);
  if (!token) return { state: "none" };
  return answered?.nonce === token.nonce ? answered.read : { state: "reading" };
}

export interface OptionMeta {
  readonly coin: PressedOk["coin"];
  readonly name: string;
  readonly worst: string;
  readonly morePower: boolean;
  readonly hash: string | null;
}

export type OptionNoteState =
  | { state: "none" | "reading" | "filled" | "failed" | "mismatch" | "changed" | "moved" }
  | { state: "refused"; sentence: string }
  | { state: "ask"; option: OptionMeta; onReplace: () => void; onKeep: () => void };

export interface OptionAsked {
  note: OptionNoteState;
  filled: OptionMeta | null;
}

/**
 * Validates and applies a pressed option to the rules form.
 * Checks `groupId`, `mode`, `rulesHash`, and runs `fillRules` whole or not at all.
 * Never overwrites a form the person has typed into: asks first.
 */
export function useOptionFill({ read, groupId, mode, from, now, ready = true, put }: {
  read: OptionRead;
  groupId: string;
  mode: Mode;
  from: AssetTermsDto | null;
  now: number;
  ready?: boolean;
  put: (values: Draft) => void;
}): { asked: OptionAsked; touched: () => void; reset: () => void } {
  const dirty = useRef(false);
  const handled = useRef<object | null>(null);
  const [filled, setFilled] = useState<OptionMeta | null>(null);
  const [pending, setPending] = useState<{ meta: OptionMeta; values: Draft } | null>(null);
  const [note, setNote] = useState<OptionNoteState | null>(null);
  const hash = from?.hash ?? null;
  const hashRef = useRef(hash);
  hashRef.current = hash;

  const pressed = read.state === "read" ? read.pressed : null;

  useEffect(() => {
    if (!pressed || !ready || handled.current === pressed) return;
    handled.current = pressed;
    setPending(null);

    if (!pressed.ok) {
      setFilled(null);
      setNote({ state: "refused", sentence: pressed.sentence });
      return;
    }

    if (pressed.groupId !== groupId || pressed.mode !== mode || pressed.rulesHash !== hash) {
      setFilled(null);
      setNote({ state: "mismatch" });
      return;
    }

    let values: Draft;
    try {
      values = fillRules({ mode, terms: from, now }, pressed.changes as readonly RuleChange[]).draft;
    } catch {
      setFilled(null);
      setNote({ state: "failed" });
      return;
    }

    const meta: OptionMeta = { coin: pressed.coin, name: pressed.name, worst: pressed.worst, morePower: pressed.morePower, hash };
    if (dirty.current) {
      setPending({ meta, values });
      setNote({ state: "none" });
      return;
    }

    put(values);
    setFilled(meta);
    setNote({ state: "filled" });
  }, [pressed, ready, groupId, mode, hash, from, now, put]);

  // Same rule as `lib/draft-rules.ts`: if rules change while the filled form is open,
  // reset when untouched and warn when typed over.
  useEffect(() => {
    if (!filled || filled.hash === hash) return;
    if (dirty.current) {
      setNote({ state: "moved" });
      return;
    }
    put(draftFrom(from));
    setFilled(null);
    setNote({ state: "changed" });
  }, [hash, filled, from, put]);

  const onReplace = useCallback(() => {
    if (!pending) return;
    if (pending.meta.hash !== hashRef.current) {
      setPending(null);
      setFilled(null);
      setNote({ state: "mismatch" });
      return;
    }
    put(pending.values);
    setFilled(pending.meta);
    setPending(null);
    setNote({ state: "filled" });
  }, [pending, put]);

  const onKeep = useCallback(() => {
    setPending(null);
    setNote({ state: "none" });
  }, []);

  const touched = useCallback(() => { dirty.current = true; }, []);
  const reset = useCallback(() => {
    dirty.current = false;
    handled.current = null;
    setFilled(null);
    setPending(null);
    setNote(null);
  }, []);

  const resolvedNote: OptionNoteState = pending
    ? { state: "ask", option: pending.meta, onReplace, onKeep }
    : note ?? { state: read.state === "none" ? "none" : read.state === "failed" ? "failed" : "reading" };

  return { asked: { note: resolvedNote, filled }, touched, reset };
}
