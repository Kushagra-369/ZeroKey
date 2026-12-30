-- ==========================================
-- ZEROKEY MIGRATION 003:
-- Layer 5 — 5-Factor Independent Biometric Recognition
--
-- Factors:
--   1. left_eye   (Daugman 1D Log-Gabor IrisCode + Periocular 2D Gabor)
--   2. right_eye  (Daugman 1D Log-Gabor IrisCode + Periocular 2D Gabor)
--   3. left_palm  (Competitive Code 6-orientation 2D Gabor + Ordinal phase)
--   4. right_palm (Competitive Code 6-orientation 2D Gabor + Ordinal phase)
--   5. signature  (Multivariate DTW kinematic + conditional real pen pressure)
--
-- STRICTLY ADDITIVE & IDEMPOTENT.
-- Preserves all existing user rows & legacy templates untouched,
-- while marking legacy weak RGB/behavioral rows `is_legacy = TRUE`
-- so they can NEVER be accepted as authoritative login credentials.
--
-- DO NOT execute automatically; apply manually to PostgreSQL.
-- ==========================================

BEGIN;

-- 1. Extend layer5_credentials with algorithm, quality, AAD, and legacy flags
ALTER TABLE layer5_credentials
ADD COLUMN IF NOT EXISTS algorithm_version VARCHAR(64);

ALTER TABLE layer5_credentials
ADD COLUMN IF NOT EXISTS quality_score REAL;

ALTER TABLE layer5_credentials
ADD COLUMN IF NOT EXISTS is_legacy BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE layer5_credentials
ADD COLUMN IF NOT EXISTS is_authoritative BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE layer5_credentials
ADD COLUMN IF NOT EXISTS aad_version VARCHAR(20);

ALTER TABLE layer5_credentials
ADD COLUMN IF NOT EXISTS has_real_pressure BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE layer5_credentials
DROP CONSTRAINT IF EXISTS layer5_credentials_component_check;

ALTER TABLE layer5_credentials
ADD CONSTRAINT layer5_credentials_component_check CHECK (
    component IN (
        'left_eye',
        'right_eye',
        'left_palm',
        'right_palm',
        'signature',
        -- Legacy identifiers kept solely so historical rows remain readable
        'both_eyes_iris',
        'normal_signature',
        'custom_dynamic_pattern'
    )
);

-- Quarantine ALL legacy weak v1 RGB / behavioral credentials (never delete data!)
UPDATE layer5_credentials
SET is_legacy = TRUE,
    is_authoritative = FALSE,
    validation_status = 'legacy_disabled'
WHERE (
    component IN ('both_eyes_iris', 'normal_signature', 'custom_dynamic_pattern')
    OR feature_version IS NULL
    OR feature_version = 'v1'
)
AND is_legacy = FALSE;

-- 2. Extend layer5_login_verifications for strict challenge binding, lockout, and liveness
ALTER TABLE layer5_login_verifications
ADD COLUMN IF NOT EXISTS challenge_id UUID REFERENCES auth_challenges(id) ON DELETE CASCADE;

ALTER TABLE layer5_login_verifications
ADD COLUMN IF NOT EXISTS verification_method VARCHAR(64);

ALTER TABLE layer5_login_verifications
ADD COLUMN IF NOT EXISTS is_authoritative BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE layer5_login_verifications
ADD COLUMN IF NOT EXISTS liveness_status VARCHAR(40);

ALTER TABLE layer5_login_verifications
ADD COLUMN IF NOT EXISTS quality_score REAL;

ALTER TABLE layer5_login_verifications
ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 5;

ALTER TABLE layer5_login_verifications
ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;

ALTER TABLE layer5_login_verifications
ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;

ALTER TABLE layer5_login_verifications
DROP CONSTRAINT IF EXISTS layer5_login_verifications_component_check;

ALTER TABLE layer5_login_verifications
ADD CONSTRAINT layer5_login_verifications_component_check CHECK (
    component IN (
        'left_eye',
        'right_eye',
        'left_palm',
        'right_palm',
        'signature',
        'both_eyes_iris',
        'normal_signature',
        'custom_dynamic_pattern'
    )
);

ALTER TABLE layer5_login_verifications
DROP CONSTRAINT IF EXISTS layer5_login_verifications_status_check;

ALTER TABLE layer5_login_verifications
ADD CONSTRAINT layer5_login_verifications_status_check CHECK (
    status IN ('pending', 'verified', 'failed', 'expired', 'locked')
);

ALTER TABLE layer5_login_verifications
DROP CONSTRAINT IF EXISTS layer5_login_verifications_max_attempts_check;

ALTER TABLE layer5_login_verifications
ADD CONSTRAINT layer5_login_verifications_max_attempts_check CHECK (
    max_attempts >= 1
);

-- Ensure historical verification rows are never treated as authoritative
UPDATE layer5_login_verifications
SET is_authoritative = FALSE
WHERE component IN ('both_eyes_iris', 'normal_signature', 'custom_dynamic_pattern')
   OR verification_method IS NULL;

CREATE INDEX IF NOT EXISTS idx_layer5_verifications_factor_lookup
    ON layer5_login_verifications(approval_id, component, status)
    WHERE consumed_at IS NULL;

-- 3. Persistent sample-hash ledger for cross-challenge replay prevention
--    (Stores SHA-256 hex digests ONLY — never raw biometric images or trajectories.)
CREATE TABLE IF NOT EXISTS layer5_used_sample_hashes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    component VARCHAR(40) NOT NULL CHECK (
        component IN ('left_eye', 'right_eye', 'left_palm', 'right_palm', 'signature')
    ),
    sample_sha256 CHAR(64) NOT NULL,
    purpose VARCHAR(20) NOT NULL CHECK (purpose IN ('enroll', 'login')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, component, sample_sha256)
);

CREATE INDEX IF NOT EXISTS idx_layer5_sample_hashes_lookup
    ON layer5_used_sample_hashes(user_id, component, created_at DESC);

COMMIT;
