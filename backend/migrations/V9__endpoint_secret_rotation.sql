-- V9: Endpoint webhook signing-secret rotation with optional grace period
--
-- Security design:
--  * Stores the previous signing secret encrypted at rest using AES-256-GCM
--    (`previous_secret_ciphertext`, `previous_secret_iv`, `previous_secret_tag`, `previous_secret_version`)
--    alongside `previous_secret_expires_at` and `secret_rotated_at`.
--  * Allows zero-downtime dual-signing during the configured grace period while
--    allowing immediate invalidation when rotated with gracePeriodSeconds = 0.
--  * Enforces integrity so previous encrypted columns are either ALL NULL or ALL POPULATED.

ALTER TABLE endpoints
    ADD COLUMN IF NOT EXISTS previous_secret_ciphertext TEXT,
    ADD COLUMN IF NOT EXISTS previous_secret_iv TEXT,
    ADD COLUMN IF NOT EXISTS previous_secret_tag TEXT,
    ADD COLUMN IF NOT EXISTS previous_secret_version INT,
    ADD COLUMN IF NOT EXISTS previous_secret_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS secret_rotated_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_endpoints_previous_secret_encryption'
    ) THEN
        ALTER TABLE endpoints ADD CONSTRAINT chk_endpoints_previous_secret_encryption
            CHECK (
                (
                    previous_secret_ciphertext IS NULL
                    AND previous_secret_iv IS NULL
                    AND previous_secret_tag IS NULL
                    AND previous_secret_version IS NULL
                )
                OR
                (
                    previous_secret_ciphertext IS NOT NULL
                    AND previous_secret_iv IS NOT NULL
                    AND previous_secret_tag IS NOT NULL
                    AND previous_secret_version IS NOT NULL
                    AND previous_secret_version = 1
                )
            );
    END IF;
END $$;
