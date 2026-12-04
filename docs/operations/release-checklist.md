# HookForge Production Release Checklist

Complete every item before approving a production rollout.

## 1. Security Verification
- [ ] `WEBHOOK_SECRET_ENCRYPTION_KEY` is unique, 32-byte base64/64-hex, and stored in secret manager (never committed).
- [ ] Strong unique `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `GRAFANA_ADMIN_PASSWORD`, and `ACTUATOR_TOKEN` provisioned.
- [ ] `NODE_ENV=production`, `SSRF_ALLOW_LOCAL=false`, `SSRF_ENFORCE_DNS=true` verified.
- [ ] `ALLOWED_ORIGINS` contains explicit HTTPS frontend origin(s) (no `*` wildcard).
- [ ] `TRUST_PROXY` matches deployment topology (`false` if exposed directly; exact hop count / `true` only behind sanitizing TLS proxy).
- [ ] Root `.env.example` typo (`DATABA3SE_PASSWORD`) corrected in operator `.env` / template.
- [ ] `npm audit --omit=dev` passes with 0 vulnerabilities in `backend/` and `frontend/`.

## 2. Integration Verification
- [ ] Backend unit suite passes (`npm run test:unit`).
- [ ] Backend integration & E2E & chaos suites pass against `webhooks_test` (`npm run test:integration`).
- [ ] Frontend test suite passes (`npm test --prefix frontend`).
- [ ] Frontend production build succeeds (`npm run build --prefix frontend`) with `VITE_DEMO_MODE=false`.

## 3. Performance Verification
- [ ] Isolated load suite (`node benchmark/phase8_load_suite.js`) and multi-container scaling suite (`node verification/phase9Step4LoadBenchmark.mjs`) reviewed against expected RPS & latency targets.
- [ ] DB connection budget verified: `replicas * DATABASE_POOL_MAX + migrations + admin_reserve <= PostgreSQL max_connections` (with `DATABASE_STATEMENT_TIMEOUT_MS` & `DATABASE_QUERY_TIMEOUT_MS` configured).
- [ ] Bulk replay batches bounded (`<= 500` UUIDs per request) and `SERVICE_ROLE` (`all`/`api`/`worker`) assigned appropriately for the target deployment topology.

## 4. Infrastructure Verification
- [ ] Backend Docker image builds cleanly (`docker build ./backend`).
- [ ] Production Compose overlay validates cleanly (`docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet`).
- [ ] Frontend static bundle (`frontend/dist/`) deployment target (NGINX/CDN/S3) provisioned with TLS termination and CSP headers.
- [ ] `postgres`, `redis`, and `prometheus` stay strictly on `internal: true` networks with no public host ports.

## 5. Database Backup
- [ ] Pre-release `pg_dump --format=custom` backup captured and encrypted off-host.
- [ ] Backup checksum and restore drill verified against a disposable PostgreSQL database (`webhooks_restore_drill`).

## 6. Migration Readiness
- [ ] Pending SQL migrations reviewed; note that both `V9__endpoint_secret_rotation.sql` and `V9__rbac_audit_and_security_alerts.sql` share the `V9__` prefix and sort deterministically in `migrate.js` (do not rename applied files).
- [ ] Run migrations via one-shot operations profile prior to app rollout:
  `docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile operations run --rm migrate`

## 7. Monitoring Readiness
- [ ] Prometheus target `hookforge` (`app:8080/actuator/prometheus`) is `up`.
- [ ] Prometheus alert rules (`monitoring/prometheus/alerts/hookforge.yml`, 8 rules) are mounted and visible in `/api/v1/rules`.
- [ ] Alertmanager / external alert receiver configured if automated paging is required (not bundled by default).
- [ ] Grafana (`hookforge-overview.json`, 34 panels) loads cleanly behind TLS proxy.

## 8. Rollback Procedure
1. Stop/scale down new `app` container version; re-deploy previous known-good image tag (`docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d`).
2. Verify `GET /health` returns HTTP `200` and dispatcher resumes claiming `PENDING` / `RETRYING` rows.
3. If schema rollback is required, restore pre-release `pg_dump` backup to an isolated recovery instance and validate before switching traffic (do not run destructive `DROP`s on live data without incident lead sign-off).
