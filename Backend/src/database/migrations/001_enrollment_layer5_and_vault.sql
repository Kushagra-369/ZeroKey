-- ==========================================
-- ZEROKEY MIGRATION 001:
-- Enrollment State Machine, Flow Tokens,
-- Layer 5 (5 Experimental Components),
-- Voice Metadata Extensions, and
-- Crash-Safe Chunked Vault Storage.
--
-- STRICTLY ADDITIVE & IDEMPOTENT.
-- NEVER drops, truncates, or deletes existing rows.
-- ==========================================

BEGIN;

-- 1. Track explicit signup completion on users without affecting existing rows
ALTER TABLE users
ADD COLUMN IF NOT EXISTS enrollment_completed_at TIMESTAMPTZ;

-- 2. Track Layer 2 face/liveness confirmation timestamp on auth_challenges
ALTER TABLE auth_challenges
ADD COLUMN IF NOT EXISTS layer2_verified_at TIMESTAMPTZ;

-- 3. Track Layer 4 voice attempt metadata safely (additive columns only)
ALTER TABLE voice_login_challenges
ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 1;

ALTER TABLE voice_login_challenges
ADD COLUMN IF NOT EXISTS asr_status VARCHAR(30) NOT NULL DEFAULT 'not_configured';

ALTER TABLE voice_login_challenges
ADD COLUMN IF NOT EXISTS antispoof_status VARCHAR(30) NOT NULL DEFAULT 'not_configured';

ALTER TABLE voice_login_challenges
ADD COLUMN IF NOT EXISTS transcript_preview TEXT;

ALTER TABLE voice_login_challenges
ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 4. Short-lived, device-bound, SHA-256-hashed flow/enrollment tokens
-- Never grants a full Vault session.
CREATE TABLE IF NOT EXISTS enrollment_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id UUID NOT NULL,
    token_hash BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    purpose VARCHAR(40) NOT NULL CHECK (
        purpose IN (
            'enrollment_flow',
            'login_flow',
            'voice_enroll',
            'layer5_enroll'
        )
    ),
    challenge_id UUID REFERENCES auth_challenges(id) ON DELETE CASCADE,
    approval_id UUID REFERENCES device_approvals(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (user_id, device_id)
        REFERENCES devices(user_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_enrollment_tokens_user
    ON enrollment_tokens(user_id, device_id, purpose)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_enrollment_tokens_expiry
    ON enrollment_tokens(expires_at);

-- 5. Layer 5 — Five separately enrolled experimental RGB / behavioral components
-- Explicitly labeled experimental; NOT palm-vein or dedicated NIR iris biometrics.
CREATE TABLE IF NOT EXISTS layer5_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    component VARCHAR(40) NOT NULL CHECK (
        component IN (
            'left_palm',
            'right_palm',
            'both_eyes_iris',
            'normal_signature',
            'custom_dynamic_pattern'
        )
    ),
    encrypted_template BYTEA NOT NULL,
    encryption_nonce BYTEA NOT NULL CHECK (octet_length(encryption_nonce) = 12),
    encryption_tag BYTEA NOT NULL CHECK (octet_length(encryption_tag) = 16),
    encryption_key_version VARCHAR(30) NOT NULL DEFAULT 'v1',
    modality_type VARCHAR(50) NOT NULL DEFAULT 'experimental_rgb_or_behavioral',
    is_experimental BOOLEAN NOT NULL DEFAULT TRUE,
    validation_status VARCHAR(30) NOT NULL DEFAULT 'unvalidated',
    feature_version VARCHAR(30) NOT NULL DEFAULT 'v1',
    sample_count INTEGER NOT NULL CHECK (sample_count >= 1),
    status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, component)
);

CREATE INDEX IF NOT EXISTS idx_layer5_creds_user
    ON layer5_credentials(user_id, status);

-- 6. Layer 5 per-login verification tracking (ALL 5 components required per approval)
CREATE TABLE IF NOT EXISTS layer5_login_verifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id UUID NOT NULL,
    approval_id UUID NOT NULL REFERENCES device_approvals(id) ON DELETE CASCADE,
    component VARCHAR(40) NOT NULL CHECK (
        component IN (
            'left_palm',
            'right_palm',
            'both_eyes_iris',
            'normal_signature',
            'custom_dynamic_pattern'
        )
    ),
    challenge_hash BYTEA CHECK (challenge_hash IS NULL OR octet_length(challenge_hash) = 32),
    challenge_prompt TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    verification_score REAL CHECK (
        verification_score IS NULL OR
        (verification_score >= -1 AND verification_score <= 1)
    ),
    threshold_used REAL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'verified', 'failed', 'expired')
    ),
    expires_at TIMESTAMPTZ NOT NULL,
    verified_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (approval_id, component),
    FOREIGN KEY (user_id, device_id)
        REFERENCES devices(user_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_layer5_verifications_approval
    ON layer5_login_verifications(approval_id, status);

-- 7. Vault Items (passwords, secure notes, key secrets, chunked encrypted files)
CREATE TABLE IF NOT EXISTS vault_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vault_id UUID NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_type VARCHAR(20) NOT NULL CHECK (
        item_type IN ('password', 'secure_note', 'key_secret', 'file')
    ),
    encrypted_metadata BYTEA NOT NULL,
    metadata_nonce BYTEA NOT NULL CHECK (octet_length(metadata_nonce) = 12),
    metadata_tag BYTEA NOT NULL CHECK (octet_length(metadata_tag) = 16),
    encrypted_payload BYTEA,
    payload_nonce BYTEA CHECK (payload_nonce IS NULL OR octet_length(payload_nonce) = 12),
    payload_tag BYTEA CHECK (payload_tag IS NULL OR octet_length(payload_tag) = 16),
    encryption_key_version VARCHAR(30) NOT NULL DEFAULT 'v1',
    storage_state VARCHAR(30) NOT NULL DEFAULT 'committed' CHECK (
        storage_state IN (
            'staging',
            'committed',
            'deleting',
            'deleted',
            'failed_staging',
            'failed_disk_full',
            'quarantined'
        )
    ),
    integrity_status VARCHAR(20) NOT NULL DEFAULT 'ok' CHECK (
        integrity_status IN ('ok', 'missing', 'corrupted', 'unverified')
    ),
    total_size BIGINT NOT NULL DEFAULT 0 CHECK (total_size >= 0),
    chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
    sha256_ciphertext BYTEA CHECK (sha256_ciphertext IS NULL OR octet_length(sha256_ciphertext) = 32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_vault_items_user_state
    ON vault_items(user_id, item_type, storage_state);

-- 8. Chunked Encrypted Filesystem Metadata
CREATE TABLE IF NOT EXISTS vault_item_chunks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    item_id UUID NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    storage_rel_path TEXT NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    nonce BYTEA NOT NULL CHECK (octet_length(nonce) = 12),
    auth_tag BYTEA NOT NULL CHECK (octet_length(auth_tag) = 16),
    sha256_chunk BYTEA NOT NULL CHECK (octet_length(sha256_chunk) = 32),
    state VARCHAR(20) NOT NULL DEFAULT 'staging' CHECK (
        state IN ('staging', 'committed', 'deleting', 'deleted', 'missing', 'corrupted')
    ),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (item_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_vault_chunks_item
    ON vault_item_chunks(item_id, chunk_index);

-- 9. Non-destructive reconciliation log (REPORT_ONLY by default)
CREATE TABLE IF NOT EXISTS vault_reconciliation_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id UUID NOT NULL,
    issue_type VARCHAR(50) NOT NULL,
    item_id UUID,
    chunk_index INTEGER,
    storage_path TEXT,
    expected_sha256 TEXT,
    actual_sha256 TEXT,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    resolution_status VARCHAR(30) NOT NULL DEFAULT 'reported',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vault_recon_run
    ON vault_reconciliation_log(run_id, created_at DESC);

COMMIT;
