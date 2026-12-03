# HookForge Distributed Architecture & Scaling Guide

## 1. Distributed Topology

HookForge supports horizontal scaling across multiple backend instances sharing one **PostgreSQL 16** primary database and one **Redis 7** coordination cluster behind an L7 reverse proxy / load balancer (Nginx, Envoy, ALB, or Cloudflare).

```text
                    ┌─────────────────────────┐
                    │   TLS Load Balancer     │
                    │  (Round-Robin / Least)  │
                    └────┬────────┬───────┬───┘
                         │        │       │
             ┌───────────▼──┐ ┌───▼─────┐ ┌▼────────────┐
             │ App Replica 1│ │Replica 2│ │  Replica 3  │
             │ API + Worker │ │API+Workr│ │ API + Worker│
             └───┬──────┬───┘ └─┬────┬──┘ └──┬──────┬───┘
                 │      │       │    │       │      │
          ┌──────▼──────▼───────▼────▼───────▼──────▼──────┐
          │       Redis 7 (Shared Coordination Store)      │
          │  • Atomic backpressure baselines & slot leases │
          │  • Sliding-window inbound API rate limits      │
          │  • Distributed per-endpoint Lua token buckets  │
          │  • Shared API-key & endpoint cache w/ invalid. │
          └─────────────────────┬──────────────────────────┘
                                │
          ┌─────────────────────▼──────────────────────────┐
          │    PostgreSQL 16 (System of Record & Queue)    │
          │  • FOR UPDATE SKIP LOCKED + LeaseReaper        │
          │  • Per-endpoint strict FIFO seq ordering       │
          │  • Tenant-fair round-robin candidate discovery │
          │  • Fenced attempt/terminal transitions         │
          └────────────────────────────────────────────────┘
```

### Dedicated API vs. Worker Roles (`SERVICE_ROLE`)

Each backend container can run as:
- `SERVICE_ROLE=all` *(default)*: Serves HTTP traffic and runs the background delivery dispatcher.
- `SERVICE_ROLE=api`: Serves HTTP ingestion/management APIs and `/health` without starting the dispatcher loop (scales ingestion horizontally without extra queue polling).
- `SERVICE_ROLE=worker`: Runs background webhook delivery polling/reaping plus `/actuator/*` & `/health` probes.

---

## 2. Distributed Coordination & State Management

### A. Distributed Backpressure (`backpressureService.js`)

- **Primary Coordinated Path (Redis + PostgreSQL)**: Uses cluster-safe hash-tagged Lua reservation scripts (`{hookforge:bp:sys}:*` and `{hookforge:bp:t:<tenantId>}:*`) tracking:
  - Reconciled PostgreSQL baselines (`base`) synced single-flight against `deliveries WHERE state IN ('PENDING','RETRYING')`.
  - Commit sequence monotonicity (`cseq`) so async background baseline syncs never overwrite concurrent commits.
  - Expiring reservation ZSET leases (`res_exp`, `BACKPRESSURE_RESERVATION_TTL_MS`, default `10000ms`) so crashed/aborted processes never permanently leak admitted slots.
  - Managed transaction hooks (`registerTransactionHooks`) releasing uncommitted reservations immediately on rollback or incrementing committed counts on commit.
- **PostgreSQL Degraded Fallback Path**: Eliminates the global advisory-lock ingestion bottleneck via per-tenant advisory locks `(2002, hashtext(tenantId))` inside PostgreSQL `SAVEPOINT`s and acquires global boundary lock `(2001, 0)` only within the saturation safety margin.

### B. Shared Rate Limiting & Caching

- **Inbound API Rate Limits**: Enforced cluster-wide in Redis via atomic ZSET sliding windows (`RedisRateLimitStore`), failing closed in `NODE_ENV=production` when Redis is unavailable.
- **Per-Endpoint Delivery Rate Limits**: Coordinated globally across worker replicas using an atomic fixed-point Redis Lua token bucket (`tb:{endpointId}`), falling back locally at `1 / RATE_LIMIT_DELIVERY_OUTAGE_DIVISOR` (default `2`) when degraded.
- **Shared Auth & Endpoint Caching**: `TenantKeyCache` and `endpointRepository` cache records in Redis and broadcast immediate key deletions on API-key revocation (`DELETE /auth/api-keys/:id`), rotation (`POST /auth/api-keys/:id/rotate`), endpoint secret rotation (`POST /endpoints/:id/rotate-secret`), circuit transitions, and HTTP `410` auto-deactivation (`L1` in-process fallback TTL capped cleanly).

---

## 3. Redis Configuration & Outage Recovery

Key environment variables in `backend/src/config/index.js`:

| Variable | Default | Description |
|---|---|---|
| `REDIS_ENABLED` | Auto | Required `true` in production for shared limits and caches |
| `REDIS_CONNECT_TIMEOUT_MS` | `3000` | Socket connect timeout |
| `REDIS_COMMAND_TIMEOUT_MS` | `3000` | Per-command deadline (prevents worker/request stalls) |
| `REDIS_RECONNECT_BASE_DELAY_MS` | `150` | Initial exponential backoff delay |
| `REDIS_RECONNECT_MAX_DELAY_MS` | `30000` | Max backoff delay with equal jitter (`0.5x–1.0x`) across extended outages |
| `REDIS_CIRCUIT_FAILURE_THRESHOLD` | `5` | Consecutive transport failures before opening Redis health circuit |
| `REDIS_CIRCUIT_COOLDOWN_MS` | `10000` | Half-open probe cooldown |

Reconnect handling uses **unbounded lifetime exponential backoff with equal jitter** capped at `30s` (stopping only on explicit shutdown) and automatic client recreation on unexpected `'end'` events. Observed multi-container recovery after stopping and restarting Redis recovers all replicas automatically to HTTP `200` `/health` without container restarts.

---

## 4. Worker Configuration & Shutdown Alignment

| Variable | Default | Notes |
|---|---|---|
| `SERVICE_ROLE` | `all` | `all` \| `api` \| `worker` |
| `DISPATCHER_POLL_INTERVAL` | `1s` | Candidate poll frequency |
| `DISPATCHER_BATCH_SIZE` | `50` | Max endpoints / due items claimed per poll |
| `DISPATCHER_WORKER_CONCURRENCY` | `50` | Max concurrent outbound HTTP workers per replica |
| `DISPATCHER_LEASE_MARGIN` | `30s` | `IN_FLIGHT` lease window before eligible for reaper recovery |
| `DISPATCHER_REAPER_INTERVAL` | `60s` | `LeaseReaper` scan cadence (drains up to 10 batches/tick, honoring per-endpoint `retry_max_attempts`) |
| `HTTP_CONNECT_TIMEOUT` | `3s` | Outbound TCP/TLS connect deadline |
| `HTTP_READ_TIMEOUT` | `10s` | Outbound socket read deadline (`max attempt = 13s`) |

### Graceful Shutdown Timeout Budget

- Outbound HTTP max attempt duration = `HTTP_CONNECT_TIMEOUT (3s) + HTTP_READ_TIMEOUT (10s) = 13s`.
- Dispatcher drain timeout = `15s` (`DEFAULT_STOP_TIMEOUT_MS`), triggering `AbortSignal` (`deliveryAbortContext`) at `14.5s` to destroy stalled outbound sockets and execute lease-fenced `releaseLease` without burning retry attempts.
- Server forced exit timeout = `20s` (closing DB pool and Redis **only after** HTTP server and dispatcher drain complete).
- Docker container `stop_grace_period` = `25s`.

---

## 5. Database Pool Sizing & Query Optimization

- Every backend process opens a `pg.Pool` of up to `DATABASE_POOL_MAX` connections (default `20`).
- **Required PostgreSQL `max_connections` formula**:

  $$\text{max\_connections} \ge (\text{Replicas} \times \text{DATABASE\_POOL\_MAX}) + \text{Admin/Migration Reserve} \;(\ge 15)$$

  Example: 3 replicas × 20 (`60`) + 15 admin/monitoring reserve → configure PostgreSQL `max_connections >= 100` (default PostgreSQL is `100`; scale-test uses `200`).
- **Timeouts (`config/database.js`)**:
  - `DATABASE_STATEMENT_TIMEOUT_MS` (default `15000ms`): Aborts runaway PostgreSQL queries cleanly inside the server.
  - `DATABASE_QUERY_TIMEOUT_MS` (default `20000ms`): Client-side socket query timeout guarding against frozen PostgreSQL nodes.
  - `DB_HEALTH_PROBE_TIMEOUT_MS` (`2500ms` in `/health`): Fails fast with HTTP `503` if PostgreSQL stops responding.
- **Scalability Indexes (`V10__phase9_scalability_indexes.sql`)**:
  - `idx_deliveries_endpoint_due` `(endpoint_id, next_attempt_at, seq) WHERE state IN ('PENDING', 'RETRYING')`
  - `idx_endpoints_active_tenant_id` `(tenant_id, id) WHERE active = true`
  - `idx_deliveries_dead_endpoint` `(endpoint_id, updated_at DESC) WHERE state = 'DEAD'`
  - `idx_delivery_attempts_started_at` `(started_at DESC)`
- **Fair Tenant Scheduling & Bulk DLQ Replay**:
  - `findDueEndpoints` uses `ROW_NUMBER() OVER (PARTITION BY tenant_id ORDER BY earliest_due ASC, id ASC)` and excludes `OPEN` circuits with future `circuit_until`.
  - `bulkReplayDeliveries` validates a max batch size of `500` UUIDs and executes a single transactional set-based update with deterministic row locking (`ORDER BY d.id ASC FOR UPDATE OF d`).

---

## 6. Observed Multi-Container Scaling Results (`phase9_step4_scaling_report.json`)

Measured against isolated Docker Compose containers (`postgres_test`, `redis_test`, `nginx-lb`, `mock-receiver`, and 1–3 `app` containers; identical workload of 6 tenants × 4 endpoints = 240 `POST /events` @ concurrency 48 -> 960 outbound webhook deliveries + 100 DEAD bulk replay):

| Metric | 1 Replica | 2 Replicas | 3 Replicas |
|---|---:|---:|---:|
| Ingest Throughput (`POST /events`) | `10.84 req/s` | `65.90 req/s` | `88.77 req/s` |
| Ingest p50 Latency | `3351.68 ms` | `638.37 ms` | `410.81 ms` |
| Ingest p95 Latency | `9547.52 ms` | `1390.11 ms` | `910.84 ms` |
| End-to-End 960-Delivery Drain Time | `30.79 s` | `8.49 s` | `7.95 s` |
| End-to-End Delivery Rate | `31.18 /s` | `113.14 /s` | `120.74 /s` |
| Bulk Replay Latency (100 DEAD IDs) | `58.47 ms` | `68.90 ms` | `32.66 ms` |
| Peak DB Pool Connections (`total` / `waiting`) | `20` / `34` | `40` / `17` | `60` / `16` |
| Memory RSS per App Container | `178.16 MB` | `162–226 MB` | `110–236 MB` |
