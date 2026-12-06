BEGIN;

CREATE TABLE IF NOT EXISTS device_pairing_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL,
    laptop_device_id UUID NOT NULL,

    challenge_hash BYTEA NOT NULL
        CHECK (octet_length(challenge_hash) = 32),

    pairing_token_hash BYTEA,

    phone_device_id UUID,

    phone_device_name VARCHAR(100),
    phone_public_key TEXT,
    phone_key_algorithm VARCHAR(30),

    phone_proof_signature BYTEA,

    pairing_status VARCHAR(20) NOT NULL DEFAULT 'challenge_issued'
        CHECK (
            pairing_status IN (
                'challenge_issued',
                'qr_ready',
                'phone_scanned',
                'completed',
                'expired',
                'rejected'
            )
        ),

    expires_at TIMESTAMPTZ NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,

    FOREIGN KEY (user_id, laptop_device_id)
        REFERENCES devices(user_id, id)
        ON DELETE CASCADE,

    FOREIGN KEY (user_id, phone_device_id)
        REFERENCES devices(user_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pairing_user
    ON device_pairing_requests(user_id);

CREATE INDEX IF NOT EXISTS idx_pairing_expiry
    ON device_pairing_requests(expires_at);

CREATE INDEX IF NOT EXISTS idx_pairing_status
    ON device_pairing_requests(pairing_status);

COMMIT;
