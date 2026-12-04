# HookForge Security Audit Report

**Scope**: Defensive security audit of HookForge backend, frontend, authentication, authorization, tenant isolation, SSRF, cryptography, HTTP hardening, and dependency supply chain.

---

## Executive Summary

No unmitigated Critical, High, or Medium security vulnerabilities remain in the HookForge application code, dependency trees, or local workspace configuration (`npm audit` and `npm audit --omit=dev`: **0 vulnerabilities** in both `backend/` and `frontend/`). All previously noted devDependency advisories, local `.env` credential drift, Grafana admin password mismatch, and hardcoded script/benchmark API keys have been resolved and verified.

---

## Security Control Verification Matrix

| Security Area | Control / Mechanism Tested | Result | Evidence / Notes |
|---|---|---|---|
| **Authentication Bypass** | `apiKeyAuth` & `sessionAuth` on protected routes | **PASS** | Missing/empty/malformed Bearer & `X-Api-Key` headers return `401` with `WWW-Authenticate: Bearer realm="HookForge"`; `/metrics/prometheus` unauthenticated returns `401`; `/actuator/*` enforced by `actuatorAuth` in production. |
| **Authorization / RBAC** | `requirePermission`, `requireRole` (`OWNER`, `ADMIN`, `DEVELOPER`, `VIEWER`) | **PASS** | Tested in `rbac.test.js`, `rbacAndSecurityRoutes.test.js`, `phase1Security.test.js`. `VIEWER` blocked (`403`) on mutations; privilege escalation (`ADMIN` promoting to `OWNER` or modifying `OWNER`) blocked. |
| **Cross-Tenant Isolation** | `enforceTenantIsolation` + tenant-scoped SQL queries | **PASS** | Cross-tenant `tenantId` tampering in params/query/body returns `403`; cross-tenant `GET/PATCH/DELETE` on endpoints, events, deliveries, templates, replays returns `404` or empty list (`verify-e2e.js` Scenario 8, `phase8E2E.integration.test.js`). |
| **Password Hashing & Non-Enumeration** | `bcryptjs` (10 rounds) + dummy constant-time compare + generic `401` | **PASS** | `authService.js` performs dummy `bcrypt.compare` when user is missing/suspended; login returns generic `401 Invalid email or password`; frontend `mapAuthError` maps all `401`s to `"Unable to sign in"` without revealing account existence. |
| **Password Reset Security** | SHA-256 hashed single-use tokens, 1h TTL, session revocation | **PASS** | `POST /auth/password-reset/request` never discloses `resetToken` in HTTP response and returns generic confirmation; `confirm` revokes all active user sessions. |
| **Session Security & CSRF** | `HttpOnly`, `SameSite=Lax` (`Secure` in prod) + `csrfProtection` | **PASS** | Tested in `csrfAndErrors.test.js` & `phase8E2E.integration.test.js`. Cookie-authenticated `POST/PUT/PATCH/DELETE` blocks `sec-fetch-site: cross-site`, untrusted `Origin`/`Referer`, and form content types (`403`). |
| **API Key Storage & Revocation** | SHA-256 hash storage (`api_keys`, `tenants`) + instant revocation | **PASS** | Raw `whkey_` shown once on creation/rotation; revoked keys immediately rejected (`401`) and trigger `REVOKED_KEY_USAGE` security alerts (`apiKeyAuth` checks `managedKey.revoked` before legacy fallback). |
| **SSRF Protection** | `ssrf.js` + `httpWebhookSender.js` connection pinning | **PASS** | Blocks `localhost`, `.local`/`.internal` suffixes, RFC 1918 (`10.x`, `172.16.x`, `192.168.x`), `127.0.0.0/8`, `169.254.0.0/16` metadata, IPv6 loopback/ULA/link-local, DNS resolution to private IPs, and cross-origin redirect secret leakage (`CROSS_ORIGIN_STRIPPED_HEADERS`). |
| **SQL Injection** | Parameterized `$1, $2...` `pg` queries across all repositories | **PASS** | Dynamic filters/sorting (`deliveryRepository`, `eventRepository`) use whitelisted column maps and bound parameters only. |
| **XSS & Content Handling** | React JSX escaping + `JsonViewer` text rendering + API CSP | **PASS** | Verified in `phase5AuditFixes.test.tsx`; API sets `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`. |
| **Request Body Size Limits** | `express.json({ limit: config.ingest.maxPayloadBytes })` + service check | **PASS** | Default `262144` bytes (256 KB); >256 KB returns `413 Payload Too Large` (`errorHandler.test.js`, `verify-e2e.js` / `events.test.js`). |
| **Rate Limiting & Brute-Force Protection** | `authRateLimiter`, `authEndpointRateLimiter`, `tenantRateLimiter`, `healthRateLimiter` | **PASS** | Pre-body IP rate limiting + account-body/email throttling + `Retry-After` headers + `429` responses verified (`rateLimiter.test.js`, `phase1Security.test.js`). |
| **HMAC-SHA256 Signing & Replay** | `hmacSha256Signer.js` (`t=<unix>,v1=<hex>`) + `crypto.timingSafeEqual` | **PASS** | Timing-safe comparison (`timingSafeEqual`), 300s timestamp tolerance window, raw UTF-8 body signing, dual-signature `signWithRotation` during grace period, rejection of expired/tampered payloads. |
| **Secret Encryption at Rest** | AES-256-GCM (`secretEncryption.js`) with 12B IV, 16B tag, version AAD | **PASS** | Canonical base64/hex key validation, AAD version binding (`v1`), fail-closed on tampered tag/IV/ciphertext/version (`secretEncryption.test.js`). |
| **Log & Error Redaction** | `redaction.js` + `errorHandler.js` + frontend `authErrorMapper.ts` | **PASS** | Masks authorization headers, tokens, passwords, Redis URLs, and 5xx stack traces in production; frontend auth screens strip all raw error codes. |
| **CORS & Security Headers** | `corsMiddleware` + `securityHeaders` | **PASS** | Production forbids `*` CORS origins; sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `Strict-Transport-Security` in production. |
| **Dependency Audit (`npm audit`)** | `npm audit` and `npm audit --omit=dev` on `backend/` and `frontend/` | **PASS** | `frontend/`: **0** total vulnerabilities. `backend/` `--omit=dev` & full dev tree: **0** vulnerabilities (`vitest@^4.1.12` + `nodemon` `minimatch@^11.0.10` override applied). |
| **Credential & Secret Hygiene** | `.gitignore`, `.env` tracking, script/benchmark/frontend env key scan, rotation | **PASS** | `.env`, `backend/.env`, `frontend/.env` excluded via `.gitignore` and untracked in Git; hardcoded keys removed from `benchmark/scenarios.js`, `scripts/run-audit.js`, and stale `frontend/.env`; `WEBHOOK_SECRET_ENCRYPTION_KEY` verified decrypting persisted endpoints (`1/1`); API key rotation/revocation & dual-signing secret rotation verified. |

---

## Findings & Recommendations

1. **Dev-Only Dependency Advisories (`backend/package.json`) — Resolved**:
   - Upgraded `vitest` to `^4.1.12` and added scoped override `"nodemon": { "minimatch": "^11.0.10" }`; both `npm audit` and `npm audit --omit=dev` report **0 vulnerabilities**.
2. **Hardcoded Dev/Audit API Keys & `.env` Sync — Resolved**:
   - Removed hardcoded `whkey_` / `wh_dev_` literals from `backend/benchmark/scenarios.js` and `backend/scripts/run-audit.js`, cleared stale `VITE_API_KEY` from `frontend/.env`, aligned `backend/.env` with root `.env`, and reset Grafana's volume password via `grafana cli`.
3. **Same Idempotency Key with Differing Payload — Informational**:
   - `eventIngestService.ingest()` deduplicates strictly on `(tenant_id, idempotency_key)` via `ON CONFLICT DO NOTHING` and returns `200` with the original event without rejecting mismatched payloads (`409`). Documented as expected contract behavior; if strict payload-hash enforcement is desired in the future, store a SHA-256 payload digest on `events`.
4. **Target Production Deployment Settings — Standard Go-Live Configuration**:
   - On the target production host (outside local Docker Compose verification), set `NODE_ENV=production`, `ACTUATOR_TOKEN` (or confine scraping to `monitoring_internal`), explicit HTTPS `ALLOWED_ORIGINS`, and verify `TRUST_PROXY` matches proxy topology.
