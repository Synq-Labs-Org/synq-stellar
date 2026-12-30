/** Usernames, contact requests, direct chats, group invitations and invite links. Browser-safe. */
import { z } from "zod";
import { lastMessageSchema, seqSchema, timestampSchema, uuidSchema } from "./common.ts";

export const USERNAME_PATTERN = /^[a-z][a-z0-9_]{2,19}$/;
/**
 * A leading @ and ASCII capitals are accepted. Nothing else is folded: lower-casing other letters would turn
 * look-alikes such as the Kelvin sign into ASCII.
 */
export const normalizeUsername = (typed: string): string => typed.replace(/^@/, "").replace(/[A-Z]/g, (c) => c.toLowerCase());

/** What was typed. The server normalises it and decides. */
export const usernameInputSchema = z.string().min(1).max(64);
export const USERNAME_STATUSES = ["AVAILABLE", "TAKEN", "INVALID", "RESERVED", "WAIT"] as const;
export const usernameStatusSchema = z.object({ status: z.enum(USERNAME_STATUSES) });

export const inviteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const profileSchema = z.object({
  userId: uuidSchema,
  username: z.string().nullable(),
  displayName: z.string(),
  /** The photo's version, or null. The image is at /v1/users/:userId/photo?v=<photo>. */
  photo: z.number().int().nonnegative().nullable(),
});
export type Profile = z.infer<typeof profileSchema>;
export const setUsernameRequestSchema = z.strictObject({ username: usernameInputSchema });

export const PHOTO_MAX_BYTES = 100 * 1024;
export const PHOTO_SIZE = 256;
export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
/** Plain base64 of a 256 x 256 JPEG, PNG or WebP of at most 100 KB. The type is read from the bytes. */
export const setPhotoRequestSchema = z.strictObject({ image: z.string().min(1).max(Math.ceil(PHOTO_MAX_BYTES / 3) * 4 + 4) });

/**
 * The button a card shows: NONE is Add, REQUESTED, INCOMING is Accept, CONTACT is Message, BLOCKED is Unblock.
 * SELF has no button.
 */
export const RELATIONS = ["NONE", "REQUESTED", "INCOMING", "CONTACT", "BLOCKED", "SELF"] as const;
export type Relation = (typeof RELATIONS)[number];
export const personSchema = profileSchema.extend({
  relation: z.enum(RELATIONS),
  /** Set when relation is REQUESTED (to cancel) or INCOMING (to accept, decline or block). */
  requestId: uuidSchema.nullable(),
  /** Set when there is a direct chat with this person, open or closed. */
  chatId: uuidSchema.nullable(),
});
export type Person = z.infer<typeof personSchema>;
export const personResponseSchema = z.object({ person: personSchema });

/** A contact as the list of contacts shows one. */
export const contactSchema = personSchema.extend({
  /** When the two became contacts. Always sent. Optional only so that an answer without it still reads. */
  since: timestampSchema.optional(),
  /** The groups both are active members of now, by name. Never a group the caller is not in. Always sent. */
  sharedGroups: z.array(z.object({ id: uuidSchema, name: z.string() })).optional(),
});
export type Contact = z.infer<typeof contactSchema>;

const count = z.number().int().nonnegative();
export const contactRequestSchema = z.object({ requestId: uuidSchema, person: personSchema, createdAt: timestampSchema });
export const groupInvitationSchema = z.object({
  invitationId: uuidSchema, groupId: uuidSchema, groupName: z.string(), person: personSchema, createdAt: timestampSchema,
  /** After this a waiting invitation reads as withdrawn. */
  expiresAt: timestampSchema.optional(),
  /** Set for a euro group only: what its coin's issuer can do is said before joining. */
  holds: z.literal("EURC_ONLY").optional(),
});
export const chatSummarySchema = z.object({
  chatId: uuidSchema,
  person: personSchema,
  /** False once either side can no longer write. What was said stays readable. */
  open: z.boolean(),
  unread: count,
  lastSeq: seqSchema,
  lastAt: timestampSchema.nullable(),
  /** Always sent. Optional only so that an answer without it still reads. */
  lastMessage: lastMessageSchema.nullable().optional(),
});
export const peopleSchema = z.object({
  contacts: z.array(contactSchema),
  incoming: z.array(contactRequestSchema),
  outgoing: z.array(contactRequestSchema),
  /** Invitations to join a group, waiting for the caller. `person` is who invited. */
  invitations: z.array(groupInvitationSchema),
  /** Invitations the caller sent that still wait. `person` is who was invited. */
  sentInvitations: z.array(groupInvitationSchema),
  blocked: z.array(personSchema),
  chats: z.array(chatSummarySchema),
  unread: z.object({ messages: count, requests: count }),
  /** Where to start the live stream so that nothing after this answer is missed. */
  cursor: seqSchema,
});
export type People = z.infer<typeof peopleSchema>;

/** The other person's user ID. Not named `userId`: no request may carry a field that could read as who is acting. */
export const personRequestSchema = z.strictObject({ personId: uuidSchema });
export const acceptRequestResponseSchema = z.object({ chatId: uuidSchema });

export const chatMessageSchema = z.object({
  id: uuidSchema, chatId: uuidSchema, seq: seqSchema, senderId: uuidSchema, text: z.string(), sentAt: timestampSchema,
  /** Its sender took the words back; `text` says so. */
  erased: z.literal(true).optional(),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;
export const chatPageSchema = z.object({ messages: z.array(chatMessageSchema), cursor: seqSchema, open: z.boolean() });
export type ChatPage = z.infer<typeof chatPageSchema>;
export const readChatRequestSchema = z.strictObject({ seq: seqSchema });

/** MESSAGE carries a direct message. CHANGE says that GET /v1/people would now answer differently. */
export const peopleEventSchema = z.object({
  seq: seqSchema, kind: z.enum(["MESSAGE", "CHANGE"]), message: chatMessageSchema.nullable(), occurredAt: timestampSchema,
});
export type PeopleEvent = z.infer<typeof peopleEventSchema>;
export const peopleEventPageSchema = z.object({ events: z.array(peopleEventSchema), cursor: seqSchema });

export const invitationResponseSchema = z.object({ invitationId: uuidSchema });

export const INVITE_LINK_DAYS = 7;
export const INVITE_LINK_PEOPLE = 20;
const inviteLink = z.object({ expiresAt: timestampSchema, used: count, maxUses: count });
export const inviteLinkSchema = z.object({ link: inviteLink.nullable() });
/** The token is given once and only its hash is kept. */
export const createdInviteLinkSchema = inviteLink.extend({ token: inviteTokenSchema });
