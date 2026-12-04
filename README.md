# HookForge

HookForge is an event-driven webhook delivery platform built with Node.js, Express, PostgreSQL 16, Redis 7, React/Vite/TypeScript, Prometheus, and Grafana.

## Core Capabilities

- **Idempotent Event Ingestion & Fan-Out**: Atomic PostgreSQL event persistence (`UNIQUE (tenant_id, idempotency_key)`), monotonic per-endpoint sequence allocation, and advisory-lock distributed backpressure (`429 Retry-After`).
- **Reliable Asynchronous Delivery**: Worker pool claiming with `FOR UPDATE SKIP LOCKED`, 30s leases, `LeaseReaper` crash recovery, stale-worker attempt fencing, and per-endpoint strict FIFO ordering.
- **Resilience & Security**: AES-256-GCM encrypted signing secrets with zero-downtime dual-secret rotation, HMAC-SHA256 signatures, SSRF DNS-pinned outbound delivery, per-endpoint circuit breakers & token-bucket rate limiters, `Retry-After` honoring on HTTP 429, RBAC, audit logs, security alerts, and fail-closed production Redis rate limiting.
- **Observability**: Structured Pino logs with `X-Request-ID` correlation, Prometheus `/actuator/prometheus` metrics + alert rules, and provisioned Grafana dashboards.

## Documentation

- [Installation, Local Development & Production Deployment Guide](./docs/operations/deployment-and-setup.md)
- [Distributed Architecture, Scaling, Redis, Worker & Pool Sizing Guide](./docs/operations/scaling-and-architecture.md)
- [API Reference & Webhook Integration Guide](./docs/api/api-and-webhooks.md)
- [Load Testing, Failure Recovery & Troubleshooting Guide](./docs/operations/load-testing-and-recovery.md)
- [Backup & Recovery Procedures](./docs/operations/backup-recovery.md)
- [Production Release Checklist](./docs/operations/release-checklist.md)
