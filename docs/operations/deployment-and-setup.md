# HookForge Installation, Development & Production Deployment Guide

## 1. Prerequisites

- **Node.js**: `^22.13.0 || ^24.0.0` (verified on Node `v24.22.1`; see `.node-version` / `.nvmrc`)
- **npm**: `>= 10`
- **Docker & Docker Compose** (PostgreSQL 16, Redis 7, Prometheus `v2.51.0`, Grafana `10.4.1`)

## 2. Installation

```sh
git clone https://github.com/Vani1825/HookForge.git
cd HookForge

# Install backend and frontend dependencies
npm install --prefix backend
npm install --prefix frontend
```

Copy example environment templates (never commit `.env` files):

```sh
cp .env.example .env
cp frontend/.env.example frontend/.env
```

> **Note on `.env.example`**: Ensure `DATABASE_PASSWORD` is spelled `DATABASE_PASSWORD` (verify your local `.env` does not copy any pre-existing typo in `.env.example`).

Generate a strong 32-byte AES-256-GCM encryption key for webhook secrets:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Assign it to `WEBHOOK_SECRET_ENCRYPTION_KEY` in `.env`.

## 3. Local Development Guide

### Start Infrastructure (PostgreSQL, Redis, Prometheus, Grafana)

```sh
docker compose up -d
```

`docker-compose.override.yml` automatically binds development ports to loopback (`127.0.0.1`):

| Service | Host Port | Container Port | Notes |
|---|---|---|---|
| Backend API (`app`) | `8080` / `8081` | `8080` | Runs `migrate.js`, `seed.js` (non-prod), `server.js` |
| PostgreSQL (`postgres`) | `5434` | `5432` | DB `webhooks` |
| Redis (`redis`) | `6379` | `6379` | Append-only persistence (`--appendonly yes`) |
| Prometheus (`prometheus`) | `9090` | `9090` | Scrapes `app:8080/actuator/prometheus` every 15s |
| Grafana (`grafana`) | `3001` | `3000` | Provisioned Prometheus datasource & overview dashboard |

### Run Backend & Frontend Locally (Host)

```sh
# Validate configuration without printing secrets
npm run config:validate

# Apply SQL migrations & optional development seed
npm run db:migrate
npm run db:seed

# Start backend dev server (nodemon)
npm run dev

# Start frontend Vite dev server (http://localhost:5173)
npm run dev:frontend
```

### Run Tests Locally (Isolated Test Database `webhooks_test`)

Vitest automatically resolves an isolated `webhooks_test` database via `backend/test/setup/testDbEnv.js` and `backend/test/setup/ensureTestDatabase.js`, and isolates Redis keys to `REDIS_DB=1` with `REDIS_KEY_PREFIX=hookforge_test:`:

```sh
# Backend unit tests (no DB required)
npm run test:unit

# Backend integration + E2E + chaos tests (requires PostgreSQL; uses webhooks_test)
npm run test:integration

# End-to-end acceptance script (uses webhooks_test)
npm run test:e2e

# Frontend unit & component tests
npm test --prefix frontend
```

## 4. Production Deployment Guide

Production deployments use `docker-compose.yml` combined with `docker-compose.prod.yml`.

### Key Production Hardening Enforced by `docker-compose.prod.yml`

- `NODE_ENV=production`, `SSRF_ALLOW_LOCAL=false`, `SSRF_ENFORCE_DNS=true`
- Required environment interpolation (`ALLOWED_ORIGINS`, `REDIS_PASSWORD`, `POSTGRES_PASSWORD`, `GRAFANA_ADMIN_PASSWORD`, `WEBHOOK_SECRET_ENCRYPTION_KEY`)
- `app` runs with `read_only: true`, `tmpfs: [/tmp]`, `cap_drop: [ALL]`, `no-new-privileges:true`, `mem_limit: 512m`, `pids_limit: 256`
- `postgres`, `redis`, and `prometheus` stay strictly on `internal: true` Docker networks with **no host ports**
- `app` (`127.0.0.1:${BACKEND_PORT:-8080}:8080`) and `grafana` (`127.0.0.1:${GRAFANA_PORT:-3001}:3000`) bind to loopback for TLS reverse-proxy termination (NGINX, Caddy, ALB, or Cloudflare)
- `app` starts directly with `node src/server.js` (does **not** auto-run migrations or seeds)

### Controlled Production Rollout Steps

1. Validate production environment and Compose interpolation:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet
   ```
2. Take a verified PostgreSQL backup before applying migrations (see [backup-recovery.md](./backup-recovery.md)).
3. Run the one-shot migration job:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile operations run --rm migrate
   ```
4. Build and start the production stack:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
   ```
5. Build and host `frontend/` static assets (`npm run build --prefix frontend` -> `frontend/dist/`) behind your TLS reverse proxy or CDN, routing `/api` or API origin via `VITE_API_BASE_URL`. (Note: `frontend/` does not currently ship a dedicated Dockerfile.)
6. Verify `/health` returns HTTP `200`, Prometheus targets are `up`, and Grafana is reachable over TLS proxy.

## 5. Environment Variable Reference

### Backend (`backend/src/config/index.js`)

| Variable | Default (Non-Prod) | Production Policy / Notes |
|---|---|---|
| `NODE_ENV` | `development` | `development \| test \| production \| staging` |
| `SERVICE_ROLE` | `all` | `all \| api \| worker` (dedicated API vs worker container scaling) |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | HTTP listen port and bind address |
| `DATABASE_URL` | Built from discrete vars | Optional `postgres://` or `postgresql://` URI |
| `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME` | `localhost`, `5434`, `webhooks` | Required in production unless `DATABASE_URL` set; weak passwords rejected |
| `DATABASE_POOL_MAX`, `DATABASE_STATEMENT_TIMEOUT_MS`, `DATABASE_QUERY_TIMEOUT_MS` | `20`, `15000`, `20000` | Pool size (`replicas * poolMax + 15 <= Postgres max_connections`) and server/client query timeouts |
| `DATABASE_APPLICATION_NAME` | `hookforge` | Reported in `pg_stat_activity` |
| `DATABASE_SSL` | `false` | `false \| true/require \| no-verify` |
| `REDIS_ENABLED` | Auto (`true` if host/url set) | Must be reachable when enabled in production (fail-closed rate limiting) |
| `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB`, `REDIS_KEY_PREFIX` | `localhost`, `6379`, `db=0`, `hookforge:` | Strong `REDIS_PASSWORD` required in production when enabled |
| `REDIS_CONNECT_TIMEOUT_MS`, `REDIS_COMMAND_TIMEOUT_MS` | `3000`, `3000` | Redis connection and command timeouts |
| `REDIS_RECONNECT_BASE_DELAY_MS`, `REDIS_RECONNECT_MAX_DELAY_MS`, `REDIS_CIRCUIT_FAILURE_THRESHOLD`, `REDIS_CIRCUIT_COOLDOWN_MS` | `150`, `30000`, `5`, `10000` | Exponential jitter reconnect backoff & connection circuit breaker |
| `CACHE_TTL_ENDPOINT`, `CACHE_TTL_ENDPOINTS_LIST`, `CACHE_TTL_ANALYTICS` | `300`, `300`, `60` | Redis cache TTLs in seconds |
| `WEBHOOK_SECRET_ENCRYPTION_KEY` | — | **Required in production**: 32-byte base64 or 64-hex AES-256-GCM key |
| `ALLOWED_ORIGINS` | Localhost dev origins | **Required in production** (`*` forbidden) |
| `TRUST_PROXY` | `false` | Set `true` or hop count only behind a sanitizing reverse proxy |
| `ACTUATOR_TOKEN` / `ACTUATOR_ALLOW_PUBLIC` | `null` / `false` | Bearer/`X-Actuator-Token` or private/loopback network restriction |
| `SSRF_ALLOW_LOCAL` / `SSRF_ENFORCE_DNS` / `SSRF_ALLOW_TEST_HOSTS` | `false` / `true` / `""` | Production forbids `SSRF_ALLOW_LOCAL` and `SSRF_ALLOW_TEST_HOSTS` and enforces `SSRF_ENFORCE_DNS=true` |
| `INGEST_MAX_PAYLOAD_BYTES` | `262144` (256 KB) | Max JSON body size |
| `BACKPRESSURE_ENABLED`, `BACKPRESSURE_MAX_PENDING_SYSTEM`, `BACKPRESSURE_MAX_PENDING_TENANT`, `BACKPRESSURE_RETRY_AFTER_SECONDS`, `BACKPRESSURE_CACHE_TTL_MS`, `BACKPRESSURE_RESERVATION_TTL_MS`, `BACKPRESSURE_RECONCILE_INTERVAL_MS` | `true`, `50000`, `5000`, `30`, `500`, `10000`, `500` | Distributed Redis + PG reconciled capacity reservation & degraded fallback quotas |
| `RETRY_MAX_ATTEMPTS`, `RETRY_BASE_DELAY`, `RETRY_MAX_DELAY` | `8`, `5s`, `1h` | Default exponential-jitter retry policy |
| `DISPATCHER_POLL_INTERVAL`, `DISPATCHER_BATCH_SIZE`, `DISPATCHER_WORKER_CONCURRENCY`, `DISPATCHER_LEASE_MARGIN`, `DISPATCHER_REAPER_INTERVAL` | `1s`, `50`, `50`, `30s`, `60s` | Worker pool & lease recovery tunables |
| `RATE_LIMIT_DELIVERY_OUTAGE_DIVISOR` | `2` | Divides local fallback token-bucket rate during production Redis outages |
| `CIRCUIT_FAILURE_THRESHOLD`, `CIRCUIT_OPEN_DURATION` | `5`, `1m` | Per-endpoint circuit breaker |
| `HTTP_CONNECT_TIMEOUT`, `HTTP_READ_TIMEOUT`, `HTTP_RESPONSE_MAX_BYTES` | `3s`, `10s`, `1048576` | Outbound webhook delivery limits (`max attempt = 13s`, shutdown drain `15s`) |
| `RATE_LIMIT_AUTH_FAIL_*`, `RATE_LIMIT_AUTH_ENDPOINT_*`, `RATE_LIMIT_AUTH_ACCOUNT_FAIL_*`, `RATE_LIMIT_TENANT_*`, `RATE_LIMIT_HEALTH_*` | `10/60s`, `20/60s`, `10/60s`, `100/1s`, `30/60s` | Inbound distributed rate limiters |
| `AUTH_CACHE_ENABLED`, `AUTH_CACHE_TTL_MS`, `AUTH_CACHE_MAX_ENTRIES` | `true`, `60000`, `10000` | Auth cache controls (shared via Redis + bounded local cache) |

### Frontend (`frontend/.env.example`)

| Variable | Default | Description |
|---|---|---|
| `VITE_API_BASE_URL` | `http://localhost:8081` | Backend API base URL |
| `VITE_DEMO_MODE` | `false` | Enable offline mock store (`false` for production) |
| `VITE_API_KEY` | `""` | Optional static API key (prefer session login in production) |
