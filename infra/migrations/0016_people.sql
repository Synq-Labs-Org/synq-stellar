-- Usernames, photos, contacts, direct chats, group invitations and personal invite links. Members from before this
-- keep a NULL username and stay valid.
ALTER TABLE users ADD COLUMN username text UNIQUE CHECK (username ~ '^[a-z][a-z0-9_]{2,19}$');
ALTER TABLE users ADD COLUMN photo_version int NOT NULL DEFAULT 0;
CREATE TABLE user_photos (user_id uuid PRIMARY KEY REFERENCES users, type text NOT NULL CHECK (type IN ('image/jpeg','image/png','image/webp')),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 102400), updated_at timestamptz NOT NULL DEFAULT now());

-- A name kept for one sign-up ceremony. The address is kept only as a hash.
CREATE TABLE username_holds (username text PRIMARY KEY, challenge_id uuid NOT NULL UNIQUE, address_hash hash32 NOT NULL, expires_at timestamptz NOT NULL);
CREATE INDEX username_holds_address ON username_holds (address_hash);

-- PENDING: both sides see it. HIDDEN: declined or not delivered, seen by the sender only. CLOSED: kept for the daily limit.
CREATE TABLE contact_requests (
  id uuid PRIMARY KEY, sender uuid NOT NULL REFERENCES users, recipient uuid NOT NULL REFERENCES users CHECK (recipient <> sender),
  state text NOT NULL CHECK (state IN ('PENDING','HIDDEN','CLOSED')), created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX contact_requests_open ON contact_requests (sender, recipient) WHERE state IN ('PENDING','HIDDEN');
CREATE UNIQUE INDEX contact_requests_pending_pair ON contact_requests (least(sender, recipient), greatest(sender, recipient)) WHERE state = 'PENDING';
CREATE INDEX contact_requests_recipient ON contact_requests (recipient) WHERE state = 'PENDING';
CREATE INDEX contact_requests_sent ON contact_requests (sender, created_at);
CREATE TABLE contact_declines (decliner uuid NOT NULL REFERENCES users, sender uuid NOT NULL REFERENCES users, declined_at timestamptz NOT NULL,
  PRIMARY KEY (decliner, sender));

-- `a` is the smaller ID of a pair.
CREATE TABLE contacts (a uuid NOT NULL REFERENCES users, b uuid NOT NULL REFERENCES users, since timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (a, b), CHECK (a < b));
CREATE INDEX contacts_b ON contacts (b);
CREATE TABLE blocks (blocker uuid NOT NULL REFERENCES users, blocked uuid NOT NULL REFERENCES users CHECK (blocked <> blocker),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (blocker, blocked));
CREATE INDEX blocks_blocked ON blocks (blocked);

-- Direct chats are not groups: nothing that reads groups, money or preferences reads these.
CREATE TABLE direct_chats (id uuid PRIMARY KEY, a uuid NOT NULL REFERENCES users, b uuid NOT NULL REFERENCES users,
  next_seq bigint NOT NULL DEFAULT 1, read_a bigint NOT NULL DEFAULT 0, read_b bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (a, b), CHECK (a < b));
CREATE INDEX direct_chats_b ON direct_chats (b);
CREATE TABLE direct_messages (chat_id uuid NOT NULL REFERENCES direct_chats, seq bigint NOT NULL, id uuid NOT NULL UNIQUE,
  sender uuid NOT NULL REFERENCES users, body text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000), client_key text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (chat_id, seq), UNIQUE (chat_id, sender, client_key));
CREATE TRIGGER direct_messages_immutable BEFORE UPDATE OR DELETE ON direct_messages FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Each member's own live stream. The text of a message is read from direct_messages, not copied here.
CREATE TABLE member_streams (user_id uuid PRIMARY KEY REFERENCES users, next_seq bigint NOT NULL DEFAULT 1);
CREATE TABLE member_events (user_id uuid NOT NULL REFERENCES users, seq bigint NOT NULL, kind text NOT NULL CHECK (kind IN ('MESSAGE','CHANGE')),
  chat_id uuid, message_seq bigint, occurred_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, seq),
  FOREIGN KEY (chat_id, message_seq) REFERENCES direct_messages (chat_id, seq), CHECK ((kind = 'MESSAGE') = (message_seq IS NOT NULL)));

CREATE TABLE group_invitations (
  id uuid PRIMARY KEY, group_id uuid NOT NULL REFERENCES groups, inviter uuid NOT NULL REFERENCES users, invitee uuid NOT NULL REFERENCES users,
  state text NOT NULL CHECK (state IN ('PENDING','ACCEPTED','DECLINED','WITHDRAWN')), created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX group_invitations_open ON group_invitations (group_id, invitee) WHERE state = 'PENDING';
CREATE INDEX group_invitations_invitee ON group_invitations (invitee) WHERE state = 'PENDING';
CREATE INDEX group_invitations_inviter ON group_invitations (inviter) WHERE state = 'PENDING';

CREATE TABLE invite_links (id uuid PRIMARY KEY, owner uuid NOT NULL REFERENCES users, token_hash hash32 NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX invite_links_live ON invite_links (owner) WHERE revoked_at IS NULL;
CREATE TABLE invite_link_uses (link_id uuid NOT NULL REFERENCES invite_links, user_id uuid NOT NULL REFERENCES users, PRIMARY KEY (link_id, user_id));

-- Links that join a group directly are retired: what was never used stops working.
UPDATE invites SET revoked_at = now() WHERE used_at IS NULL AND revoked_at IS NULL;
