BEGIN;

CREATE TABLE IF NOT EXISTS device_login_qr_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    approval_id UUID NOT NULL UNIQUE
        REFERENCES device_approvals(id) ON DELETE CASCADE,
    token_hash BYTEA NOT NULL
        CHECK (octet_length(token_hash) = 32),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_login_qr_expiry
    ON device_login_qr_requests(expires_at);

COMMIT;
