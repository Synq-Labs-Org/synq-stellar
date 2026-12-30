-- The notices no longer name the company that runs the AI service, and say that the service may be changed. That is
-- another meaning, so no earlier yes covers it: a group's yes ends here and is asked for again, and a switch turned on
-- under the older notice counts as never set (ai_person_on compares the versions). One a person turned off stays off.
UPDATE ai_consents SET revoked_at = statement_timestamp(), revoked_reason = 'NOTICE' WHERE revoked_at IS NULL AND notice_version < 3;
UPDATE ai_notice_versions SET version = 3 WHERE scope = 'GROUP';
UPDATE ai_notice_versions SET version = 2 WHERE scope = 'PERSON';
