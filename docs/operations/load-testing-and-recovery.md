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

Outputs `backend/benchmark/results/phase8_load_report.json` (or custom path via `BENCHMARK_REPORT_PATH`) with p50/p90/p95/p99 latencies, RPS, DB pool saturation (`totalCount`, `waitingCount`), worker utilization, Redis memory, CPU, and Node heap/RSS metrics across:
1. Low-volume normal traffic
2. Moderate concurrent traffic
3. Burst ingestion
4. Sustained multi-tenant high volume
5. Multi-tenant concurrent ingestion
6. Slow destinations
7. Failed destinations
8. Queue saturation (`429` backpressure)
9. Retry-heavy workloads
10. DLQ listing & bulk replay (max `500` UUIDs per batch)

### Multi-Container Scaling Verification & Load Benchmark (Phase 9)

Runs an isolated ephemeral 8-container Compose stack (`docker-compose.scale-test.yml` under `-p hookforge_scale_test` with `app-1`, `app-2`, `app-3`, `nginx-lb`, `postgres_test`, `redis_test`, `mock-receiver`, and `prometheus_test`—never touching dev containers or volumes):

```sh
docker compose -p hookforge_scale_test -f docker-compose.scale-test.yml up -d --build
node backend/verification/phase9Step4MultiContainer.mjs
node backend/verification/phase9Step4LoadBenchmark.mjs
docker compose -p hookforge_scale_test -f docker-compose.scale-test.yml down
```

---

## 2. Failure Recovery Guide

### PostgreSQL Outage / Restart / Pause
- **Behavior**: `/health` enforces a bounded `2500ms` database probe timeout (`DB_HEALTH_PROBE_TIMEOUT_MS`) and returns HTTP `503` promptly if PostgreSQL freezes or drops connections (`checks.database.status: "down"`). Active statements respect `DATABASE_STATEMENT_TIMEOUT_MS` (`15000ms`) and `DATABASE_QUERY_TIMEOUT_MS` (`20000ms`). `transaction()` rolls back incomplete mutations, invokes post-rollback cache/reservation cleanup hooks, and discards broken clients (`client.release(true)`).
- **Recovery**: Once PostgreSQL returns, `pg-pool` automatically evicts broken idle connections and opens fresh connections on demand; `/health` recovers to HTTP `200`.

### Redis Outage / Network Partition
- **Behavior**:
  - In **production** (`NODE_ENV=production` & `REDIS_ENABLED=true`): `RedisRateLimitStore` **fails closed** (`503` rather than unsafe local limits), distributed backpressure fails over safely to PostgreSQL per-tenant/boundary-locked checks, and outbound token buckets degrade locally using `1 / RATE_LIMIT_DELIVERY_OUTAGE_DIVISOR` (default half rate). `/health` reports HTTP `503` (`checks.redis.status: "down"`).
  - In **non-production**: `RedisRateLimitStore` falls back cleanly to bounded `MemoryRateLimitStore`.
- **Recovery**: `config/redis.js` `calculateRetryDelay` executes capped exponential backoff with equal jitter (`150ms` base up to `30s` max delay) indefinitely until shutdown, recreating dead clients automatically on `'end'`. No container restart is required after transient or extended Redis outages.

### Worker Crash / Stuck `IN_FLIGHT` Deliveries
- **Behavior**: Claimed deliveries carry a `30s` lease (`lease_until`). If a replica crashes mid-delivery (`SIGKILL`), `LeaseReaper` runs across surviving replicas with `FOR UPDATE OF d SKIP LOCKED`, drains up to 10 bounded batches per tick, and respects each endpoint's `retry_max_attempts` (`COALESCE(e.retry_max_attempts, $3)`), transitioning expired leases to `RETRYING` or `DEAD`.
- **Stale-Worker Fencing & Shutdown**: `outcomeHandler.js` persists state transitions (`markTerminal` / `releaseLease` with `requireInFlight: true` and `expectedAttemptCount`) inside a PostgreSQL transaction **before** writing `delivery_attempts` or deactivating endpoints, preventing aborted/stale workers from overwriting newer delivery state or polluting attempt history. Graceful shutdown (`15s` dispatcher drain) propagates `AbortSignal` to in-flight outbound HTTP sockets before releasing fenced leases.

### Destination Outages (`5xx`, `429`, Timeouts, `410 Gone`)
- `5xx` / timeouts / `ECONNREFUSED` / parse errors -> `RETRY`, exponential jitter backoff, increments endpoint `consecutive_failures` toward `CIRCUIT_FAILURE_THRESHOLD` (`5`), tripping circuit `OPEN` for `CIRCUIT_OPEN_DURATION` (`1m`). `OPEN` circuits are excluded from `findDueEndpoints` until `circuit_until <= now()`.
- `429 Too Many Requests` -> `RATE_LIMITED`, honors `Retry-After` header (seconds or HTTP-date, capped by `retryMaxDelayMs`) without counting against `5xx` circuit breaker thresholds.
- `410 Gone` -> `ENDPOINT_GONE`, transactionally marks delivery `DEAD`, records attempt, deactivates the endpoint (`active = false`), and invalidates its Redis cache entries post-commit.

---

## 3. Backup & Restore Instructions

See [backup-recovery.md](./backup-recovery.md) for full `pg_dump --format=custom`, encrypted retention, and isolated restore-drill procedures. Never restore over the live database and never delete production/dev Docker volumes (`docker compose down -v` must not be run on dev/prod data).

---

## 4. Troubleshooting Guide

| Symptom | Likely Cause | Diagnostic / Resolution |
|---|---|---|
| `/health` returns `503` with `worker.status: "down"` | Dispatcher stopped or not running (or `SERVICE_ROLE=api`) | Verify `SERVICE_ROLE` and backend startup logs; confirm process is not draining `SIGTERM` |
| `/health` returns `503` with `redis.status: "down"` | Redis unreachable (`hookforge_dependency_up{dependency="redis"} == 0`) | Check `redis` health (`redis-cli ping`); replicas auto-reconnect via exponential backoff without restart |
| `429` on `POST /events` with `queue_capacity_exceeded` | Tenant (`5000`) or system (`50000`) pending backlog saturated | Monitor `hookforge_queue_reservation_failures_total` & `GET /metrics/queue`; drain or pause failing endpoints |
| High `hookforge_db_pool_waiting` | Under-sized DB pool across replicas or slow downstream queries | Check `replicas * DATABASE_POOL_MAX <= PostgreSQL max_connections`; inspect `SERVICE_ROLE=api` vs `worker` split |
| Prometheus shows `rules: []` | Prometheus container started before alerts volume mount was added | Recreate Prometheus (`docker compose up -d prometheus`) and verify `/api/v1/rules` |
| `403 Forbidden` on dashboard mutations | Cross-origin mismatch or missing `ALLOWED_ORIGINS` | Verify `Origin` matches `ALLOWED_ORIGINS` and `VITE_API_BASE_URL` |
