-- V10: Phase 9 Scalability & Query Performance Indexes
--
-- Features:
--  * Partial composite index for fast due-delivery batch claiming per endpoint (`PENDING`/`RETRYING`).
--  * Partial index for active endpoints by tenant (skips deactivated endpoints).
--  * Partial index for endpoint-scoped DLQ (`DEAD`) queries and sorting.
--  * Timestamp index on delivery_attempts(started_at DESC) for fast 5m rate window metrics.

CREATE INDEX IF NOT EXISTS idx_deliveries_endpoint_due
    ON deliveries (endpoint_id, next_attempt_at, seq)
    WHERE state IN ('PENDING', 'RETRYING');

CREATE INDEX IF NOT EXISTS idx_endpoints_active_tenant_id
    ON endpoints (tenant_id, id)
    WHERE active = true;

CREATE INDEX IF NOT EXISTS idx_deliveries_dead_endpoint
    ON deliveries (endpoint_id, updated_at DESC)
    WHERE state = 'DEAD';

CREATE INDEX IF NOT EXISTS idx_delivery_attempts_started_at
    ON delivery_attempts (started_at DESC);
