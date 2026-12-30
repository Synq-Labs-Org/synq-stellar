-- How many times in a row one address has held this name. The pause starts from the second.
ALTER TABLE username_holds ADD COLUMN holds int NOT NULL DEFAULT 1;
