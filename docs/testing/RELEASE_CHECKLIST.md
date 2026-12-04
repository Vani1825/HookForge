# HookForge Release Readiness Checklist

## 1. Build Readiness
- [x] Frontend TypeScript compilation (`tsc -b`) and Vite production bundle (`npm run build --prefix frontend`) pass cleanly.
- [x] Frontend `oxlint` passes (`0` warnings, `0` errors across 120 files).
- [x] Backend ESLint (`npm run lint --prefix backend`) passes (`0` errors; 16 non-blocking unused-var warnings in benchmark/test files).
- [x] Backend runtime configuration validator (`npm run config:validate --prefix backend`) succeeds.
- [x] Production Compose overlay (`docker compose config --quiet`) validates cleanly.

## 2. Test Readiness
- [x] Backend unit suite (`78` files, `1,106` tests) verified passing.
- [x] Backend integration & chaos suites (`phase8E2E`, `phase8Chaos`, `circuitBreakerPostgres`, `multiInstanceBackpressure`, `distributedCoordination`, `phase9Step3Operational`, `health`) verified passing against isolated `webhooks_test` DB and Redis DB `1`.
- [x] Backend E2E acceptance suite (`npm run test:e2e`, 8/8 scenarios) verified passing.
- [x] Frontend full regression suite (`30` files, `364/364` tests) verified passing.
- [x] Live browser verification (`1440x900`, `1280x800`, `375x812`) on `/login`, `/register`, `/forgot-password`, `/landing` passed with `0` React/JS console errors.

## 3. Security Readiness
- [x] `npm audit` and `npm audit --omit=dev` report **0** vulnerabilities in both `backend/` and `frontend/`.
- [x] `WEBHOOK_SECRET_ENCRYPTION_KEY` reconciled across root `.env` & `backend/.env` (AES-256-GCM with AAD version binding); verified decrypting existing DB secrets (`1/1`) without key regeneration.
- [x] SSRF protections (private IPv4/IPv6, loopback, metadata IPs, DNS rebinding pinning, cross-origin redirect header stripping) verified.
- [x] CSRF protection (`csrfProtection.js`), CORS origin restrictions, security headers, RBAC (`OWNER/ADMIN/DEVELOPER/VIEWER`), tenant isolation, API key rotation/revocation, and HMAC-SHA256 timing-safe verification verified.
- [x] Frontend auth UI strips all raw backend codes (`[unauthorized]`, `forbidden`, `internal server error`, stack traces) and preserves non-enumeration; stale `VITE_API_KEY` cleared from `frontend/.env` and hardcoded dev keys removed from scripts/benchmarks.
- [x] **Deployment Target Configuration Note**: Target production deployments use `NODE_ENV=production`, `ACTUATOR_TOKEN` (when scraping outside `monitoring_internal`), explicit HTTPS `ALLOWED_ORIGINS` (never `*`), and verified `TRUST_PROXY`.

## 4. Database Readiness
- [x] `hookforge-postgres-1` (PostgreSQL 16) healthy (`pg_isready` passing).
- [x] Host `backend/.env` `DATABASE_PASSWORD` and `WEBHOOK_SECRET_ENCRYPTION_KEY` reconciled with root `.env` (`DEF-004` resolved); native `npm run config:validate` and `npm run test:integration` pass cleanly while preserving all live rows (`endpoints: 1`, `tenants: 2`, `users: 4`, `events: 1`, `deliveries: 1`).
- [x] All migrations (`V1` through `V10`, including dual `V9__*` files sorted deterministically by `migrate.js`) verified (`11/11` in `webhooks` and `webhooks_test`).
- [x] Indexes, foreign keys, unique idempotency constraints (`(tenant_id, idempotency_key)`), transactional rollback, and row-level locking (`FOR UPDATE SKIP LOCKED`) verified.

## 5. Infrastructure & Monitoring Readiness
- [x] All 5 Docker Compose services (`app`, `postgres`, `redis`, `prometheus`, `grafana`) running and healthy (`docker ps`).
- [x] `GET /health` returns HTTP `200` (`database: up`, `redis: up`, `worker: up` with 50 active workers).
- [x] Prometheus (`localhost:9090`) active target `hookforge` (`app:8080/actuator/prometheus`) is `up` with 0 scrape errors and 8 alert rules loaded.
- [x] Grafana (`localhost:3001`) `/api/health` is `ok` (`v10.4.1`), admin password reconciled (`DEF-005` resolved), authenticated `/api/datasources` (`Prometheus`), `/api/search?query=HookForge` (`HookForge Platform Overview`), and datasource Prometheus connectivity check all return HTTP `200` / `OK`.

## 6. Backup & Recovery Readiness
- [x] Backup and restore drill procedure documented in [backup-recovery.md](file:///e:/Projects/HookForge/docs/operations/backup-recovery.md).
- [x] Isolated PostgreSQL backup and restore drill executed end-to-end (`pg_dump --format=custom`, `51,449` bytes, SHA-256 verified, restored cleanly to `webhooks_restore_drill`, `15/15` tables and exact row counts verified, drill DB/dump cleaned up, `webhooks` untouched).

## 7. Non-Blocking Deployment Notes
- No open functional, security, dependency (`0` audit advisories), configuration, or operational blockers remain in the HookForge codebase.
- Alertmanager external receiver / off-host scheduled backup cron remain standard production infrastructure integrations configured per hosting environment.
