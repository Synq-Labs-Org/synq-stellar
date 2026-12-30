/**
 * A form filled by asking, as a page reads it. The address holds only a reference; the values are asked for once, after
 * which the reference is taken out of the address. Filling is all that happens: nothing here submits, proposes, signs or
 * saves, and what a person has begun to type is never written over.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { assistantDraftPath, assistantDraftSchema, type AssistantDraft, type FormDraftKind } from "@sync-stellar/schemas";
import { ApiFailure, failureOf, limited, sessionLost } from "./api.ts";

/** How long a draft lasts, as the server has it (`LIMITS.draftMinutes`); a test holds the two together. */
export const DRAFT_MINUTES = 15;

const REFERENCE = /\?draft=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export const draftRefIn = (hash: string): string | null => REFERENCE.exec(hash)?.[1] ?? null;

/** The page whose form a card opens, or null for what has none. */
export function draftHref(what: "RULES" | "PAYMENT" | "REQUEST" | "DEPOSIT" | "SWAP", groupId: string, ref: string): string | null {
  const path = { RULES: `g/${groupId}/mandate`, DEPOSIT: `g/${groupId}/funding`, PAYMENT: "wallet/send", REQUEST: "wallet/ask", SWAP: null }[what];
  return path === null ? null : `#/${path}?draft=${ref}`;
}

/** Another person's words, or one's own read back: one line, with nothing unseen that could reorder what is around it. */
export const oneLine = (text: string): string => text.replace(/[\s\p{Zl}\p{Zp}]+/gu, " ").replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "").trim();

/** One read for each reference, however often a page is drawn while it is on its way. */
const onTheWay = new Map<string, Promise<AssistantDraft>>();

function fetchDraft(ref: string): Promise<AssistantDraft> {
  return limited(assistantDraftPath(ref), { method: "GET", headers: { accept: "application/json" }, credentials: "same-origin", cache: "no-store" }, async (response) => {
    if (!response.ok) {
      const failure = await failureOf(response);
      if (failure.code === "SESSION_EXPIRED" || failure.code === "UNAUTHENTICATED") sessionLost();
      throw failure;
    }
    const parsed = assistantDraftSchema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success || parsed.data.ref !== ref) throw new ApiFailure("UNREACHABLE", response.status);
    return parsed.data;
  });
}

function readOnce(ref: string): Promise<AssistantDraft> {
  let reading = onTheWay.get(ref);
  if (!reading) {
    reading = fetchDraft(ref);
    onTheWay.set(ref, reading);
    // Once answered it is not kept: asking again is the server's to answer, and it says an action's draft was used.
    const done = () => { onTheWay.delete(ref); };
    reading.then(done, done);
  }
  return reading;
}

/** Takes the reference out of the address, adding nothing to the history, so that going back cannot ask again. */
export function forgetDraftRef(ref: string): void {
  if (draftRefIn(location.hash) === ref) history.replaceState(history.state, "", `${location.pathname}${location.search}${location.hash.replace(REFERENCE, "")}`);
}

/** The reference this page was opened with. Kept when it leaves the address; a newer one takes its place. */
export function useDraftRef(): string | null {
  const [ref, setRef] = useState(() => draftRefIn(location.hash));
  useEffect(() => {
    const moved = () => { const next = draftRefIn(location.hash); if (next) setRef(next); };
    addEventListener("hashchange", moved);
    return () => removeEventListener("hashchange", moved);
  }, []);
  return ref;
}

export type DraftRead =
  | { state: "none" }
  | { state: "reading" }
  | { state: "failed" }
  | { state: "read"; draft: AssistantDraft };

export function useDraftRead(ref: string | null): DraftRead {
  const [answered, setAnswered] = useState<{ ref: string; read: DraftRead } | null>(null);
  useEffect(() => {
    if (!ref) return;
    let live = true;
    const settle = (read: DraftRead) => {
      if (!live) return;
      forgetDraftRef(ref);
      setAnswered({ ref, read });
    };
    readOnce(ref).then((draft) => settle({ state: "read", draft }), () => settle({ state: "failed" }));
    return () => { live = false; };
  }, [ref]);
  if (!ref) return { state: "none" };
  return answered?.ref === ref ? answered.read : { state: "reading" };
}

/** What became of the filling, for the one line a form says about it. */
export type FillNote =
  /** `moved`: the rules changed after a form was filled and typed over, so what it holds needs looking at. */
  | { state: "none" | "reading" | "filled" | "partly" | "nothing" | "started" | "failed" | "changed" | "moved" }
  /** The server's sentence. */
  | { state: "gone"; sentence: string };

export type OpenDraft<K extends FormDraftKind> = Extract<AssistantDraft, { status: "OPEN"; kind: K }>;
/** What a form did with a draft. `failed`: something in it does not fit, so nothing was touched. */
export type Applied = "filled" | "partly" | "nothing" | "failed" | "changed";

/**
 * Puts a draft into a form, once. `apply` is called only for an open draft of the form's own kind and group, once
 * `ready` says the form has what it needs, and only while the person has changed nothing: `touched` says they have.
 */
export function useFilling<K extends FormDraftKind>({ read, kind, groupId, ready = true, apply }: {
  read: DraftRead; kind: K;
  /** The group whose page this is; left out where the form belongs to no group. */
  groupId?: string;
  ready?: boolean;
  apply: (draft: OpenDraft<K>) => Applied;
}): { note: FillNote; touched: () => void } {
  const dirty = useRef(false);
  const done = useRef<object | null>(null);
  const [note, setNote] = useState<FillNote | null>(null);
  const draft = read.state === "read" ? read.draft : null;
  useEffect(() => {
    if (!draft || !ready || done.current === draft) return;
    done.current = draft;
    if (draft.kind !== kind || (groupId !== undefined && draft.groupId !== groupId)) return setNote({ state: "failed" });
    if (draft.status === "GONE") return setNote({ state: "gone", sentence: draft.sentence });
    if (dirty.current) return setNote({ state: "started" });
    setNote({ state: apply(draft as OpenDraft<K>) });
  }, [draft, ready]);
  const touched = useCallback(() => { dirty.current = true; }, []);
  const before: FillNote = { state: read.state === "none" ? "none" : read.state === "failed" ? "failed" : "reading" };
  return { note: note ?? before, touched };
}
