-- Cloud login connection (T-727): where the saved token came from and when it was last renewed.
-- 'manual' = pasted token (refreshed by this Worker), 'cloud' = pulled from Cloud (renewed by Cloud).
ALTER TABLE threads_accounts ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE threads_accounts ADD COLUMN token_refreshed_at TEXT;
