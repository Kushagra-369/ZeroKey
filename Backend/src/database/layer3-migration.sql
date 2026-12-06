BEGIN;

-- Track successful Layer 1 verification
ALTER TABLE auth_challenges
ADD COLUMN IF NOT EXISTS device_verified_at TIMESTAMPTZ;

-- Store phone approval signature only after approval
ALTER TABLE device_approvals
ALTER COLUMN approval_signature DROP NOT NULL;

-- Short-lived final laptop challenge
ALTER TABLE device_approvals
ADD COLUMN IF NOT EXISTS final_challenge_hash BYTEA;

ALTER TABLE device_approvals
ADD COLUMN IF NOT EXISTS final_challenge_expires_at TIMESTAMPTZ;

COMMIT;
