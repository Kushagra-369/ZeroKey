
BEGIN;

-- ==========================================
-- 1. USERS
-- ==========================================

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    display_name VARCHAR(100) NOT NULL,

    status VARCHAR(20) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'suspended', 'disabled')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- ==========================================
-- 2. DEVICES
-- ==========================================

CREATE TABLE IF NOT EXISTS devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,

    device_name VARCHAR(100) NOT NULL,

    device_public_key TEXT NOT NULL,

    key_algorithm VARCHAR(30) NOT NULL
        CHECK (key_algorithm IN ('Ed25519', 'ECDSA-P256')),

    device_status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (device_status IN ('pending', 'active', 'revoked')),

    registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ,

    UNIQUE (user_id, id),
    UNIQUE (device_public_key)
);


-- ==========================================
-- 3. AUTHENTICATION CHALLENGES
-- ==========================================

CREATE TABLE IF NOT EXISTS auth_challenges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,

    device_id UUID NOT NULL,

    challenge_hash BYTEA NOT NULL
        CHECK (octet_length(challenge_hash) = 32),

    purpose VARCHAR(30) NOT NULL
        CHECK (purpose IN ('login', 'device_registration', 'vault_unlock')),

    expires_at TIMESTAMPTZ NOT NULL,

    consumed_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    FOREIGN KEY (user_id, device_id)
        REFERENCES devices(user_id, id)
        ON DELETE CASCADE
);


-- ==========================================
-- 4. DEVICE APPROVALS
-- ==========================================

CREATE TABLE IF NOT EXISTS device_approvals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    challenge_id UUID NOT NULL
        REFERENCES auth_challenges(id) ON DELETE CASCADE,

    approver_device_id UUID NOT NULL
        REFERENCES devices(id) ON DELETE CASCADE,

    approval_signature BYTEA NOT NULL,

    approval_status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (approval_status IN ('pending', 'approved', 'rejected', 'expired')),

    approved_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (challenge_id, approver_device_id)
);


-- ==========================================
-- 5. VAULTS
-- ==========================================

CREATE TABLE IF NOT EXISTS vaults (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL UNIQUE
        REFERENCES users(id) ON DELETE CASCADE,

    ciphertext BYTEA NOT NULL,

    nonce BYTEA NOT NULL
        CHECK (octet_length(nonce) = 12),

    encryption_algorithm VARCHAR(30) NOT NULL DEFAULT 'AES-256-GCM'
        CHECK (encryption_algorithm = 'AES-256-GCM'),

    key_version INTEGER NOT NULL DEFAULT 1
        CHECK (key_version > 0),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- ==========================================
-- 6. VAULT KEY ENVELOPES
-- ==========================================

CREATE TABLE IF NOT EXISTS vault_key_envelopes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    vault_id UUID NOT NULL
        REFERENCES vaults(id) ON DELETE CASCADE,

    device_id UUID NOT NULL
        REFERENCES devices(id) ON DELETE CASCADE,

    encrypted_vault_key BYTEA NOT NULL,

    wrapping_algorithm VARCHAR(40) NOT NULL,

    key_version INTEGER NOT NULL DEFAULT 1
        CHECK (key_version > 0),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (vault_id, device_id, key_version)
);


-- ==========================================
-- 7. AUTHENTICATION EVENTS
-- ==========================================

CREATE TABLE IF NOT EXISTS auth_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID
        REFERENCES users(id) ON DELETE SET NULL,

    device_id UUID
        REFERENCES devices(id) ON DELETE SET NULL,

    event_type VARCHAR(40) NOT NULL,

    result VARCHAR(20) NOT NULL
        CHECK (result IN ('success', 'failure', 'blocked')),

    details JSONB NOT NULL DEFAULT '{}'::jsonb,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- ==========================================
-- INDEXES
-- ==========================================

CREATE INDEX IF NOT EXISTS idx_devices_user
    ON devices(user_id);

CREATE INDEX IF NOT EXISTS idx_challenges_user
    ON auth_challenges(user_id);

CREATE INDEX IF NOT EXISTS idx_challenges_expiry
    ON auth_challenges(expires_at);

CREATE INDEX IF NOT EXISTS idx_approvals_challenge
    ON device_approvals(challenge_id);

CREATE INDEX IF NOT EXISTS idx_vault_envelopes_device
    ON vault_key_envelopes(device_id);

CREATE INDEX IF NOT EXISTS idx_auth_events_user_date
    ON auth_events(user_id, created_at DESC);

COMMIT;
