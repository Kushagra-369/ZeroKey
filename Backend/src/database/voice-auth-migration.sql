-- ==========================================
-- ZEROKey LAYER 4: VOICE AUTHENTICATION
-- ==========================================

BEGIN;

-- One encrypted speaker template per user.
CREATE TABLE IF NOT EXISTS voice_credentials (
    user_id UUID PRIMARY KEY
        REFERENCES users(id) ON DELETE CASCADE,

    encrypted_embedding BYTEA NOT NULL,
    encryption_nonce BYTEA NOT NULL
        CHECK (octet_length(encryption_nonce) = 12),
    encryption_tag BYTEA NOT NULL
        CHECK (octet_length(encryption_tag) = 16),

    encryption_key_version VARCHAR(30) NOT NULL,
    model_version VARCHAR(100) NOT NULL,

    sample_count INTEGER NOT NULL
        CHECK (sample_count >= 3),

    status VARCHAR(20) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'revoked')),

    enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One-time voice challenge linked to a phone-approved login.
CREATE TABLE IF NOT EXISTS voice_login_challenges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,

    device_id UUID NOT NULL,

    approval_id UUID NOT NULL UNIQUE
        REFERENCES device_approvals(id) ON DELETE CASCADE,

    challenge_text TEXT NOT NULL,
    challenge_hash BYTEA NOT NULL
        CHECK (octet_length(challenge_hash) = 32),

    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,

    verification_score REAL
        CHECK (
            verification_score IS NULL OR
            (verification_score >= -1 AND verification_score <= 1)
        ),

    verified_at TIMESTAMPTZ,

    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'verified', 'failed', 'expired')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    FOREIGN KEY (user_id, device_id)
        REFERENCES devices(user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_voice_challenges_user
    ON voice_login_challenges(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_voice_challenges_expiry
    ON voice_login_challenges(expires_at)
    WHERE consumed_at IS NULL;

COMMIT;
