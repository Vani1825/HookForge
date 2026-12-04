# HookForge Performance & Load Testing Report

## 1. Test Environment & Methodology

- **Execution Date**: 2026-12-04
- **Suite Executed**: `backend/benchmark/phase8_load_suite.js` (10 isolated load, saturation, failure, retry, and DLQ scenarios)
- **Runtime**: Node.js `v25.1.0` on Windows host
- **Isolation Guarantees**:
  - Database: Isolated PostgreSQL 16 (`hookforge-postgres-1`, `webhooks_test` database, `DATABASE_POOL_MAX=20`, port `5434`)
  - Redis: Isolated Redis 7 (`hookforge-redis-1`, DB `1`, key prefix `hookforge_test:`, port `6379`)
  - API & Receiver: Ephemeral local Express API server (`127.0.0.1:0`) and controllable local HTTP webhook receiver (`127.0.0.1:0`)
- **Configured Platform Defaults**:
  - `dispatcherConcurrency`: `50`
  - `dispatcherBatchSize`: `50`
  - `dispatcherPollIntervalMs`: `500`
  - `rateLimitTenantPerWindow`: `100 / 1000ms`
  - `backpressureMaxSystem`: `50000`
  - `backpressureMaxTenant`: `5000`

---

## 2. Scenario Results Summary (Actual Post-Fix Measured Metrics)

| Scenario | Requests / Fan-out | Concurrency | Success Rate | Ingest Throughput (RPS) | Avg Latency (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Drain Time (ms) | Delivery Drain Rate (RPS) | Peak RSS (MB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1. Low Volume Normal** | 40 events (1 ep) | 4 | 100% (40/40) | 33.23 | 59.74 | 59.66 | 81.97 | 103.85 | 1,830 | 21.86 | 136.02 |
| **2. Moderate Concurrent** | 90 events (1 ep) | 10 | 100% (90/90) | 46.31 | 204.66 | 92.31 | 654.76 | 1229.39 | 3,997 | 22.52 | 153.72 |
| **3. Burst Ingestion** | 200 events (1 ep) | 25 | 100% (200/200) | 46.33 | 507.28 | 242.88 | 2079.66 | 2632.37 | 7,874 | 25.40 | 172.14 |
| **4. Sustained High Volume** | 320 events (4 ep) | 20 | 100% (320/320) | **89.66** | — | 216.01 | 305.83 | 353.71 | 5,237 | 61.10 | — |
| **5. Multi-Tenant Concurrent** | 180 events (3 tenants × 2 ep = 360 del) | 18 | 100% (180/180) | 79.14 | 219.64 | 213.54 | 355.96 | 412.25 | 3,557 | **101.21** | 174.91 |
| **6. Slow Destination (200ms)** | 10 events (10 ep = 100 del) | 5 | 100% (10/10) | 33.85 | 127.92 | 137.28 | 175.42 | 182.79 | 2,964 | 33.74 | 198.55 |
| **7. Failed Destination (CB Trip)** | 20 events (5 ep = 100 del) | 5 | 100% (20/20) | 36.52 | 130.09 | 123.61 | 216.12 | 231.76 | — (CB tripped) | — | 225.16 |
| **8. Queue Saturation (Wave 1 / Wave 2)** | 90 + 20 events (50 ep = 5,000 cap) | 15 / 10 | 100% / 50% (`10×202`, `10×429`) | 27.82 / 33.40 | 509.95 / 259.51 | 233.60 / 179.34 | 2487.75 / 551.79 | 2690.61 / 560.37 | — (capped at 5,000) | — | 231.34 |
| **9. Retry-Heavy Workload** | 10 events (5 ep = 50 del, 2 fails → ok) | 5 | 100% (10/10) | 39.45 | 112.28 | 112.75 | 153.33 | 164.92 | 3,186 | — (150 attempts, 66.67% retry) | 231.58 |
| **10. DLQ-Heavy + Bulk Replay** | 15 events (4 ep = 60 del → DEAD → replay) | 5 | 100% (15/15) | 39.43 | 115.18 | 107.76 | 163.89 | 182.70 | 922 (after replay) | — (60/60 recovered) | 230.60 |

---

## 3. Resource, Resilience & Operational Telemetry

- **PostgreSQL Pool (`DATABASE_POOL_MAX=20`)**:
  - Under 25-concurrency burst (`burst_ingestion`), `maxDbPoolTotal` reached `20` and `maxDbPoolWaiting` peaked at `12`; during worker drains across all scenarios, `maxPoolWaiting` remained `0`.
- **Memory & GC Stability**:
  - Process RSS stabilized between `136.02 MB` and `231.58 MB` across all 10 scenarios with healthy V8 heap reclamation (`heapDeltaMb` returned negative `-21.27 MB`, `-3.43 MB` after GC cycles — no unbounded leak observed).
- **Redis Usage**:
  - Active Redis DB 1 memory footprint at suite end: **`1.53M`** (`latencyMs: 1`, `circuitState: CLOSED`).
- **Circuit Breaker Effectiveness (`failed_destination`)**:
  - After 5 consecutive failures per endpoint (`25` total receiver hits across 5 endpoints), all 5 endpoints tripped to `circuit_state = 'OPEN'`, protecting the remaining `90` `PENDING` deliveries from wasting worker capacity.
- **Backpressure & Tenant Quota (`queue_saturation`)**:
  - Wave 1 ingested `4,500` pending deliveries (`90 × 50`). Wave 2 hit the `5,000` per-tenant limit cleanly (`10 × 202` + `10 × 429`), stabilizing exact queue depth at **`5,000 PENDING`** with zero overflow.
- **DLQ & Bulk Replay (`dlq_heavy`)**:
  - `GET /deliveries?state=DEAD&pageSize=100` (60 rows): **`68.12 ms`**.
  - `POST /deliveries/bulk-replay` (60 UUIDs): **`114.93 ms`**, all `60/60` transitioned and drained to `SUCCEEDED` in **`922 ms`**.

---

## 4. Bottlenecks Identified & Recommendations

1. **Single-Endpoint Sequence Allocation Under High Concurrency (`burst_ingestion`)**:
   - When 25 concurrent clients target a **single** endpoint (`p99 = 2,632.37 ms`, `maxDbPoolWaiting = 12`), per-endpoint `FOR UPDATE` locking + strict FIFO head-of-line ordering (`deliveryThroughputRps = 25.40`) serializes sequence allocation and delivery. Across 4 endpoints (`sustained_high_volume`) and multi-tenant workloads (`multi_tenant_concurrent`), ingestion reaches **`89.66 RPS`** (`p99 = 353.71 ms`, vs `100.34 RPS` on baseline) and delivery throughput reaches **`101.21 RPS`** (`360/360` drained cleanly).
   - **Recommendation**: For very high-throughput tenants, distribute events across multiple endpoints or deploy separate `SERVICE_ROLE=api` and `SERVICE_ROLE=worker` instances so polling does not share the API DB pool.
2. **PostgreSQL Pool Sizing in Multi-Replica Deployments**:
   - Ensure `replicas × DATABASE_POOL_MAX + migrations + admin_reserve <= PostgreSQL max_connections`.
