# HookForge Bug Fix & Change Control Log

All defects discovered during the full-project audit, automated regression testing, UI verification, and infrastructure validation campaign are documented below.

---

## Summary

| Defect ID | Module | Severity | Status | Summary |
|---|---|---|---|---|
| **DEF-001** | Root Environment Template | Medium | **Fixed** | Typo `DATABA3SE_PASSWORD` in `.env.example` |
| **DEF-002** | Frontend Test Isolation | Medium | **Fixed** | 4 frontend suites (15 tests) failed when `frontend/.env` set `VITE_DEMO_MODE=false` |
| **DEF-003** | Prometheus / Metrics Routes | Low | **Fixed** | Unchecked `.catch()` on `metricsService.getQueueMetrics(null)` threw when non-Promise/undefined returned |
| **DEF-004** | Local `.env` Config Drift | Medium | **Resolved** | Synced `backend/.env` `DATABASE_PASSWORD` and `WEBHOOK_SECRET_ENCRYPTION_KEY` with authoritative root `.env`; native integration tests and DB checks pass |
| **DEF-005** | Grafana Persisted Volume Auth | Low | **Resolved** | Reset admin password via `grafana cli admin reset-admin-password --password-from-stdin` without deleting `grafana_data`; API & datasource health verified |
| **DEF-006** | Backend Dev Dependency Advisories | Low | **Resolved** | Upgraded `vitest` (`^3.2.4` -> `^4.1.12`) and added `nodemon` `minimatch` override (`^11.0.10`), bringing `npm audit` to `0` vulnerabilities |
| **DEF-007** | Hardcoded Dev/Script Keys | Medium | **Resolved** | Removed hardcoded dev/audit keys in `backend/benchmark/scenarios.js` & `backend/scripts/run-audit.js` and cleared stale `VITE_API_KEY` in `frontend/.env` |

---

## Detailed Defect Records

### DEF-001 — Environment Template Typo (`DATABA3SE_PASSWORD`)

- **Affected Module**: Root Configuration Template (`.env.example`)
- **Severity**: Medium
- **Reproduction Steps**:
  1. Copy `.env.example` to `.env` for a fresh host/Docker deployment.
  2. Start backend host processes expecting `DATABASE_PASSWORD`.
- **Expected Behavior**: `.env.example` defines `DATABASE_PASSWORD`.
- **Actual Behavior**: Line 26 of `.env.example` defined `DATABA3SE_PASSWORD=replace-with-strong-postgres-password`.
- **Root Cause**: Typographical error in `.env.example`.
- **Files Modified**: `.env.example`
- **Fix Implemented**: Corrected `DATABA3SE_PASSWORD` to `DATABASE_PASSWORD`.
- **Verification**: Verified via file inspection and `backend/scripts/validate-config.js`.

---

### DEF-002 — Frontend Test Suite Failure Under `VITE_DEMO_MODE=false`

- **Affected Module**: Frontend Vitest Suites (`schedulingAndBulkReplay.test.tsx`, `customRetryPolicies.test.tsx`, `endpointTesting.test.tsx`, `webhookTemplates.test.tsx`, `authPages.test.tsx`)
- **Severity**: Medium
- **Reproduction Steps**:
  1. Ensure `frontend/.env` has `VITE_DEMO_MODE=false` (standard live-API configuration).
  2. Run `cd frontend && npx vitest run --maxWorkers=2`.
- **Expected Behavior**: Unit/component suites testing `mockStore` behavior via `<AppProvider>` resolve to `demo` mode deterministically and pass.
- **Actual Behavior**: `beforeEach` called `localStorage.clear()`, causing `resolveInitialAppMode()` in `frontend/src/utils/appMode.ts` to read `VITE_DEMO_MODE=false` from `frontend/.env` and boot `<AppProvider>` in `live` mode against mocked no-op `apiClient` stubs (15 failing tests across 4 files, plus 1 baseline failure in `authPages.test.tsx`).
- **Root Cause**: Test `beforeEach` blocks cleared `localStorage` without explicitly opting into `'demo'` mode (`localStorage.setItem('hookforge_app_mode', 'demo')`).
- **Files Modified**:
  - `frontend/src/test/schedulingAndBulkReplay.test.tsx`
  - `frontend/src/test/customRetryPolicies.test.tsx`
  - `frontend/src/test/endpointTesting.test.tsx`
  - `frontend/src/test/webhookTemplates.test.tsx`
  - `frontend/src/test/authPages.test.tsx`
- **Fix Implemented**: Added `localStorage.setItem('hookforge_app_mode', 'demo')` in `beforeEach` for the `mockStore`-backed suites (preserving live-mode tests in `phase6AuthAndErrors.test.tsx` and production `VITE_DEMO_MODE=false` enforcement).
- **Regression Test & Verification**: Re-ran `npx vitest run --maxWorkers=2` in `frontend/` — **30/30 files passed, 364/364 tests passed**.

---

### DEF-003 — Unsafe `.catch()` on `metricsService.getQueueMetrics(null)` in Prometheus Routes

- **Affected Module**: `backend/src/routes/actuator.js`, `backend/src/routes/metrics.js`
- **Severity**: Low
- **Reproduction Steps**:
  1. Call `GET /actuator/prometheus` or `GET /metrics/prometheus` when `metricsService.getQueueMetrics` returns `undefined` or a synchronous value (observed in `prometheusMetrics.test.js` logs as `Cannot read properties of undefined (reading 'catch')`).
- **Expected Behavior**: Route safely treats missing/non-Promise queue metrics as unavailable (`hookforge_queue_metrics_available 0`) without throwing a `TypeError`.
- **Actual Behavior**: Calling `.catch(() => null)` directly on `metricsService.getQueueMetrics(null)` threw a `TypeError` caught by the outer try/catch, emitting debug noise and skipping `queueMetricsAvailable.set(0)`.
- **Root Cause**: Assumed `metricsService.getQueueMetrics(null)` always returned a native Promise.
- **Files Modified**:
  - `backend/src/routes/actuator.js`
  - `backend/src/routes/metrics.js`
  - `backend/test/metrics/prometheusMetrics.test.js`
- **Fix Implemented**: Wrapped calls in `Promise.resolve(metricsService.getQueueMetrics(null)).catch(() => null)`.
- **Regression Test**: Added `'handles undefined/non-Promise return from getQueueMetrics safely without throwing'` in `backend/test/metrics/prometheusMetrics.test.js`.
- **Verification**: Verified via `backend/test/metrics/prometheusMetrics.test.js` and full backend regression suite.

---

### DEF-004 — Local `.env` vs `backend/.env` Database Password & Encryption Key Drift

- **Affected Module**: Host Environment Configuration (`.env` vs `backend/.env`)
- **Severity**: Medium
- **Reproduction Steps**:
  1. Run `cd backend && npm run test:integration` directly without shell env overrides while Docker PostgreSQL uses root `.env` `POSTGRES_PASSWORD`.
- **Expected Behavior**: `backend/.env` matches root `.env` credentials so backend scripts, migrations, and isolated integration suites connect cleanly.
- **Actual Behavior**: `backend/.env` had drifted `DATABASE_PASSWORD` and `WEBHOOK_SECRET_ENCRYPTION_KEY` values relative to root `.env`, causing `password authentication failed for user "webhooks"`.
- **Root Cause**: Uncommitted local `backend/.env` was not synchronized with root `.env`.
- **Resolution / Impact**: Updated host `backend/.env` `DATABASE_PASSWORD` and `WEBHOOK_SECRET_ENCRYPTION_KEY` to match root `.env` (`hookforge-app-1` already verified decrypting existing DB secrets with root `.env`'s key). Verified `npm run config:validate` and native `npm run test:integration` (`5/5` files, `35/35` tests passed) plus intact live row counts (`endpoints: 1`, `tenants: 2`, `users: 4`, `events: 1`, `deliveries: 1`).

---

### DEF-005 — Existing `grafana_data` Volume Admin Password Mismatch

- **Affected Module**: Docker Monitoring Volume (`grafana_data`)
- **Severity**: Low
- **Reproduction Steps**:
  1. Query `http://127.0.0.1:3001/api/datasources` using current root `.env` `GRAFANA_ADMIN_PASSWORD`.
- **Expected Behavior**: Grafana API accepts `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD` from `.env`.
- **Actual Behavior**: Grafana returned an auth error (`Invalid username or password`) because Grafana only initializes `GF_SECURITY_ADMIN_PASSWORD` on first creation of `grafana_data`.
- **Resolution / Impact**: Reset Grafana admin password cleanly using `docker exec -i hookforge-grafana-1 grafana cli admin reset-admin-password --password-from-stdin` piped from root `.env` (preserving `grafana_data` volume and provisioning). Verified authenticated responses (`200 OK`) for `/api/datasources` (`Prometheus`, `uid: hookforge-prometheus`), `/api/search?query=HookForge` (`HookForge Platform Overview`), and `/api/datasources/uid/hookforge-prometheus/health` (`status: "OK"`).

---

### DEF-006 — Backend Dev Dependency Security Advisories (`vitest`, `nodemon`/`minimatch`)

- **Affected Module**: `backend/package.json`, `backend/package-lock.json`
- **Severity**: Low (Dev/Test tooling only)
- **Reproduction Steps**:
  1. Run `cd backend && npm audit`.
- **Expected Behavior**: `0` vulnerabilities across both runtime and dev dependencies.
- **Actual Behavior**: Flagged `vitest@3.x` / `tinypool` / `@vitest/mocker` (critical/moderate) and `nodemon@3.1.14` transitive `minimatch@10.2.6` (2 moderate advisories).
- **Files Modified**: `backend/package.json`, `backend/package-lock.json`
- **Fix Implemented**: Upgraded `vitest` to `^4.1.12` and added scoped override `"overrides": { "nodemon": { "minimatch": "^11.0.10" } }` (keeping `eslint`'s `minimatch@3.1.5` untouched).
- **Verification**: Verified `npm audit` (`0 vulnerabilities`), `npm audit --omit=dev` (`0 vulnerabilities`), `nodemon` rule matching, `eslint .` (`0` errors), and full backend suite (`85/85` files, `1,157/1,157` tests passed on Vitest `4.1.12`).

---

### DEF-007 — Hardcoded Dev/Script API Keys & Stale Frontend `.env` Key

- **Affected Module**: `backend/benchmark/scenarios.js`, `backend/scripts/run-audit.js`, `frontend/.env`
- **Severity**: Medium
- **Reproduction Steps**:
  1. Inspect source scripts and untracked dev `.env` files for static API key literals.
- **Expected Behavior**: Scripts read credentials from environment variables or prompt/fail safely; frontend `.env` carries no embedded static `VITE_API_KEY`.
- **Actual Behavior**: `scenarios.js` contained a hardcoded `whkey_...` fallback (also stale in `frontend/.env`), and `run-audit.js` contained `wh_dev_test_key_*` literals.
- **Files Modified**: `backend/benchmark/scenarios.js`, `backend/scripts/run-audit.js`, `frontend/.env` (untracked)
- **Fix Implemented**: Replaced hardcoded key literals with `process.env.BENCHMARK_API_KEY || process.env.DEV_API_KEY || ''` and `process.env.AUDIT_TENANT_A_KEY || ''` / `AUDIT_TENANT_B_KEY || ''`, and cleared `VITE_API_KEY=` in `frontend/.env` (keeping `WEBHOOK_SECRET_ENCRYPTION_KEY` unchanged so persisted DB secrets remain decryptable).
- **Verification**: Repository key scan confirmed 0 hardcoded keys in `backend/src`, `backend/scripts`, `backend/benchmark`, and `frontend/.env`; Vitest & Vite build verified passing.

---

## Previously Completed Auth & UI Enhancements (Same Session)

In addition to the QA/fix work above, the following approved UI & authentication improvements were completed and regressed:
- `frontend/src/utils/authErrorMapper.ts`, `frontend/src/components/auth/AuthAlert.tsx`, `frontend/src/components/auth/AuthLayout.tsx`
- `frontend/src/pages/LoginPage.tsx` (split-screen `1100x650` layout on `#F3F4F6` background with `#ECEFF4` frame, sanitized `401` error mapping, inline validation, password visibility toggle, zero academic branding)
- `frontend/src/pages/RegisterPage.tsx`, `frontend/src/pages/ForgotPasswordPage.tsx`, `frontend/src/pages/LandingPage.tsx`, `frontend/src/components/AuthGuard.tsx`, `frontend/src/pages/NotFoundPage.tsx`, `frontend/src/App.tsx`, `frontend/src/api/auth.ts`, `frontend/src/api/client.ts`
