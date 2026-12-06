BEGIN;

-- A pending approval has no signature yet.
ALTER TABLE device_approvals
ALTER COLUMN approval_signature DROP NOT NULL;

-- Store only the hash of the laptop's final challenge.
ALTER TABLE device_approvals
ADD COLUMN IF NOT EXISTS final_challenge_hash BYTEA;

ALTER TABLE device_approvals
ADD COLUMN IF NOT EXISTS final_challenge_expires_at TIMESTAMPTZ;

COMMIT;
