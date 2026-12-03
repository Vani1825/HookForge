# HookForge Load Testing, Failure Recovery & Troubleshooting Guide

## 1. Load-Testing Guide

HookForge ships a native Node.js high-resolution load engine (`backend/benchmark/`) with zero external tool dependencies.

### Standard Benchmark CLI (Read & Cache Paths)

```sh
cd backend
node benchmark/cli.js --help
node benchmark/cli.js --scenario=health --requests=50 --concurrency=5 --url=http://127.0.0.1:8081
node benchmark/cli.js --scenario=cold_vs_warm_cache --key=<API_KEY>
```

### Full 10-Scenario Isolated End-to-End Load Suite (Phase 8)

Runs against the isolated `webhooks_test` database, isolated Redis `DB=1` (`hookforge_test:` prefix), and local ephemeral mock receivers—never targeting the development database or external destinations:

```sh
cd backend
node benchmark/phase8_load_suite.js
```

Outputs `backend/benchmark/results/phase8_load_report.json` with p50/p90/p95/p99 latencies, RPS, DB pool saturation (`totalCount`, `waitingCount`), worker utilization, Redis memory, CPU, and Node heap/RSS metrics across:
1. Low-volume normal traffic
2. Moderate concurrent traffic
3. Burst ingestion
4. Sustained multi-tenant high volume
5. Multi-tenant concurrent ingestion
6. Slow destinations
7. Failed destinations
8. Queue saturation (`429` backpressure)
9. Retry-heavy workloads
10. DLQ listing & bulk replay

---

## 2. Failure Recovery Guide

### PostgreSQL Outage / Restart
- **Behavior**: `/health` returns HTTP `503` (`checks.database.status: "down"`). `POST /events` returns HTTP `500` without acknowledging unpersisted events. `transaction()` rolls back incomplete mutations and discards broken clients (`client.release(true)`).
- **Recovery**: Once PostgreSQL returns, `pg-pool` automatically evicts broken idle connections and opens new ones on demand; `/health` transitions back to `200`.

### Redis Outage / Network Partition
- **Behavior**:
  - In **production** (`NODE_ENV=production` & `REDIS_ENABLED=true`): `RedisRateLimitStore` **fails closed** (throws `'Distributed rate limiting is temporarily unavailable'` rather than silently degrading to unsafe per-process memory). `/health` reports HTTP `503` (`checks.redis.status: "down"`).
  - In **non-production**: `RedisRateLimitStore` falls back to `MemoryRateLimitStore`.
- **Recovery**: Note that `config/redis.js` `calculateRetryDelay` stops reconnecting after 10 consecutive failed attempts (~8.25s). If Redis experiences an outage longer than ~8.25s, restart the backend container after Redis is healthy so a fresh `ioredis` connection is established.

### Worker Crash / Stuck `IN_FLIGHT` Deliveries
- **Behavior**: Claimed deliveries carry a `lease_until` timestamp (30s). If a worker crashes mid-delivery, `LeaseReaper` (`recoverExpiredLeasesBatch`) runs periodically (`DISPATCHER_REAPER_INTERVAL`, default `60s`) with `FOR UPDATE SKIP LOCKED`, transitioning expired `IN_FLIGHT` deliveries to `RETRYING` (with `next_attempt_at = LEAST($1, now())`) or `DEAD` once `attempt_count + 1 >= maxAttempts`.
- **Stale-Worker Fencing**: Late-finishing workers attempting `markTerminal` or `releaseLease` fail the `WHERE state = 'IN_FLIGHT' AND lease_until >= now() AND attempt_count = $expected` fence and return `null`.

### Destination Outages (`5xx`, `429`, Timeouts, Malformed HTTP)
- `5xx` / timeouts / `ECONNREFUSED` / parse errors -> `RETRY`, exponential jitter backoff, increments endpoint `consecutive_failures` toward `CIRCUIT_FAILURE_THRESHOLD` (`5`), tripping circuit `OPEN` for `CIRCUIT_OPEN_DURATION` (`1m`).
- `429 Too Many Requests` -> `RATE_LIMITED`, honors `Retry-After` header (seconds or HTTP-date, capped by `retryMaxDelayMs`) without falsely counting against `5xx` circuit breaker thresholds.
- `410 Gone` -> `ENDPOINT_GONE`, marks delivery `DEAD`.

---

## 3. Backup & Restore Instructions

See [backup-recovery.md](./backup-recovery.md) for full `pg_dump --format=custom`, encrypted retention, and isolated restore-drill procedures. Never restore over the live database and never delete production Docker volumes (`docker compose down -v` must not be run on production/dev data).

---

## 4. Troubleshooting Guide

| Symptom | Likely Cause | Diagnostic / Resolution |
|---|---|---|
| `/health` returns `503` with `worker.status: "down"` | Dispatcher stopped or not running | Check backend logs for startup/DB errors; verify process is not in `SIGTERM` shutdown |
| `/health` returns `503` with `redis.status: "down"` | Redis unreachable or exhausted 10 reconnect attempts | Check `redis` container health (`redis-cli ping`); restart `app` if Redis outage exceeded ~8.25s |
| `429` on `POST /events` with `queue_capacity_exceeded` | Tenant (`5000`) or system (`50000`) pending backlog saturated | Inspect `GET /metrics/queue` and slow/failing endpoints; pause or drain backlogged endpoints |
| Prometheus shows `rules: []` | Prometheus container started before alerts volume mount was added to `docker-compose.yml` | Recreate Prometheus (`docker compose up -d prometheus`) and verify `/api/v1/rules` |
| `Docker` backend build or startup fails on env validation | Missing `WEBHOOK_SECRET_ENCRYPTION_KEY`, weak DB/Redis password, or `ALLOWED_ORIGINS='*'` in production | Run `npm run config:validate` or `docker compose -f docker-compose.yml -f docker-compose.prod.yml config` |
| `403 Forbidden` on dashboard mutations | Cross-origin mismatch or missing `ALLOWED_ORIGINS` | Verify `Origin` matches `ALLOWED_ORIGINS` and `VITE_API_BASE_URL` |
