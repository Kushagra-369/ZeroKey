-- ==========================================
-- ZEROKEY MIGRATION 002:
-- Layer 4 Replacement — Internal TOTP Authenticator (RFC 6238)
--
-- STRICTLY ADDITIVE & IDEMPOTENT.
-- Preserves existing voice_credentials and voice_login_challenges tables
-- untouched until TOTP passes full end-to-end testing.
-- DO NOT execute automatically; apply manually to PostgreSQL.
-- ==========================================

BEGIN;

-- 1. Pending TOTP enrollment sessions (never overwrites an active credential until confirmed)
CREATE TABLE IF NOT EXISTS totp_enrollments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id UUID NOT NULL,
    setup_token_hash BYTEA NOT NULL UNIQUE CHECK (octet_length(setup_token_hash) = 32),
    encrypted_secret BYTEA NOT NULL,
    encryption_nonce BYTEA NOT NULL CHECK (octet_length(encryption_nonce) = 12),
    encryption_tag BYTEA NOT NULL CHECK (octet_length(encryption_tag) = 16),
    encryption_key_version VARCHAR(30) NOT NULL DEFAULT 'v1',
    digits SMALLINT NOT NULL DEFAULT 6 CHECK (digits = 6),
    period_seconds SMALLINT NOT NULL DEFAULT 30 CHECK (period_seconds = 30),
    algorithm VARCHAR(10) NOT NULL DEFAULT 'SHA1' CHECK (algorithm = 'SHA1'),
    issuer VARCHAR(64) NOT NULL DEFAULT 'ZeroKey',
    account_label VARCHAR(120) NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'confirmed', 'expired', 'failed')
    ),
    expires_at TIMESTAMPTZ NOT NULL,
    confirmed_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (user_id, device_id)
        REFERENCES devices(user_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_totp_enrollments_user_status
    ON totp_enrollments(user_id, device_id, status);

CREATE INDEX IF NOT EXISTS idx_totp_enrollments_expiry
    ON totp_enrollments(expires_at)
    WHERE consumed_at IS NULL;

-- 2. Active encrypted TOTP credential per user (one active secret per user)
CREATE TABLE IF NOT EXISTS totp_credentials (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    encrypted_secret BYTEA NOT NULL,
    encryption_nonce BYTEA NOT NULL CHECK (octet_length(encryption_nonce) = 12),
    encryption_tag BYTEA NOT NULL CHECK (octet_length(encryption_tag) = 16),
    encryption_key_version VARCHAR(30) NOT NULL DEFAULT 'v1',
    digits SMALLINT NOT NULL DEFAULT 6 CHECK (digits = 6),
    period_seconds SMALLINT NOT NULL DEFAULT 30 CHECK (period_seconds = 30),
    algorithm VARCHAR(10) NOT NULL DEFAULT 'SHA1' CHECK (algorithm = 'SHA1'),
    issuer VARCHAR(64) NOT NULL DEFAULT 'ZeroKey',
    account_label VARCHAR(120) NOT NULL,
    -- Atomic RFC 6238 replay protection: only time-steps strictly greater than last_used_step are accepted
    last_used_step BIGINT,
    status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_verified_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Per-approval Layer 4 TOTP login verification tracking & attempt limits
CREATE TABLE IF NOT EXISTS totp_login_verifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id UUID NOT NULL,
    approval_id UUID NOT NULL UNIQUE REFERENCES device_approvals(id) ON DELETE CASCADE,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
    matched_step BIGINT,
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'verified', 'locked', 'expired')
    ),
    verified_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ,
    last_attempt_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (user_id, device_id)
        REFERENCES devices(user_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_totp_login_user_date
    ON totp_login_verifications(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_totp_login_approval_status
    ON totp_login_verifications(approval_id, status);

COMMIT;
