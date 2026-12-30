-- Waiting invitations end after 7 days. A released or renewed username hold is remembered. Live events are forgotten
-- after a time, and each stream remembers how far, so that a client behind that point is told to reload.
ALTER TABLE group_invitations ADD COLUMN expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days';
ALTER TABLE username_holds ADD COLUMN released boolean NOT NULL DEFAULT false;
ALTER TABLE member_streams ADD COLUMN pruned_to bigint NOT NULL DEFAULT 0;
CREATE INDEX member_events_age ON member_events (occurred_at);
