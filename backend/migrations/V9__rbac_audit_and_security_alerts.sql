-- V9: RBAC, Audit Logging, and Security Alerts
--
-- Features:
--  * Update workspace_memberships to officially support 'DEVELOPER' role in addition to 'OWNER', 'ADMIN', 'MEMBER', 'VIEWER'.
--  * `audit_logs` table for immutable security-sensitive action recording with tenant scoping.
--  * `security_alerts` table for tracking suspicious activity (brute-force, unauthorized spikes, revoked keys).

-- 1. Update workspace_memberships role check constraint to support DEVELOPER
DO $$
BEGIN
    -- Check if existing constraint exists and alter it
    IF EXISTS (
        SELECT 1
        FROM information_schema.table_constraints
        WHERE constraint_name = 'workspace_memberships_role_check'
          AND table_name = 'workspace_memberships'
    ) THEN
        ALTER TABLE workspace_memberships DROP CONSTRAINT workspace_memberships_role_check;
    END IF;

    ALTER TABLE workspace_memberships
        ADD CONSTRAINT workspace_memberships_role_check
        CHECK (role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'MEMBER', 'VIEWER'));
END $$;

-- 2. Audit Logs Table
CREATE TABLE IF NOT EXISTS audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_id UUID NULL,
    actor_email VARCHAR(255) NULL,
    actor_type VARCHAR(50) NOT NULL DEFAULT 'USER' CHECK (actor_type IN ('USER', 'API_KEY', 'SYSTEM')),
    action VARCHAR(100) NOT NULL,
    resource_type VARCHAR(100) NOT NULL,
    resource_id VARCHAR(255) NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('SUCCESS', 'FAILURE')),
    details JSONB NULL,
    ip_address VARCHAR(45) NULL,
    user_agent TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_created
    ON audit_logs (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_action
    ON audit_logs (action);

CREATE INDEX IF NOT EXISTS idx_audit_logs_resource
    ON audit_logs (resource_type, resource_id);

-- 3. Security Alerts Table
CREATE TABLE IF NOT EXISTS security_alerts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    alert_type VARCHAR(100) NOT NULL,
    severity VARCHAR(20) NOT NULL DEFAULT 'MEDIUM' CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    title VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ACKNOWLEDGED', 'RESOLVED')),
    occurrence_count INT NOT NULL DEFAULT 1,
    metadata JSONB NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMPTZ NULL,
    resolved_by UUID NULL REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_security_alerts_tenant_status
    ON security_alerts (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_alerts_dedup
    ON security_alerts (tenant_id, alert_type, status);
