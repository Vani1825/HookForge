# HookForge API Documentation & Webhook Integration Guide

## 1. Authentication & Security Model

HookForge supports two authentication mechanisms:

1. **Workspace API Keys** (server-to-server ingestion & automation):
   - `Authorization: Bearer <whkey_...>` or `X-Api-Key: <whkey_...>`
   - Stored as SHA-256 hashes in `api_keys` (and legacy `tenants.api_key_hash`); revoked managed keys are immediately rejected (`401`) and generate a security alert.
2. **Browser Sessions** (SaaS dashboard):
   - `HttpOnly`, `SameSite=Lax` cookie (`hookforge_session`, `Secure` in production) plus `hookforge_workspace_id` / `X-Tenant-Id` workspace selector.
   - Cookie-authenticated state-changing requests (`POST`, `PATCH`, `PUT`, `DELETE`) enforce CSRF origin/Fetch-Metadata verification (`middleware/csrfProtection.js`).

Every API response includes an `X-Request-ID` correlation header.

---

## 2. REST API Endpoints

### Authentication, Workspaces & API Keys (`/auth`, `/api/v1/auth`, `/api/auth`)

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/auth/register` | Public (rate-limited) | Register user, create default workspace, issue initial `whkey_` (shown once) & session cookie |
| `POST` | `/auth/login` | Public (rate-limited) | Authenticate with email/password and set session cookies |
| `POST` | `/auth/logout` | Session | Revoke server-side session and clear cookies |
| `GET` | `/auth/me` | Session | Restore current user profile and authorized workspaces |
| `POST` | `/auth/switch-workspace` | Session | Switch active workspace (`{ workspaceId }`) |
| `POST` | `/auth/password-reset/request` | Public (rate-limited) | Request single-use password reset token |
| `POST` | `/auth/password-reset/confirm` | Public (rate-limited) | Complete password reset and revoke sessions |
| `GET` | `/auth/api-keys` | Session + RBAC | List workspace API keys (prefixes & metadata only; hashes never returned) |
| `POST` | `/auth/api-keys` | Session + RBAC | Create new API key (`rawApiKey` shown once) |
| `POST` | `/auth/api-keys/:id/rotate` | Session + RBAC | Atomically revoke old key and issue replacement (`rawApiKey` shown once) |
| `DELETE` | `/auth/api-keys/:id` | Session + RBAC | Revoke an API key |
| `GET` | `/auth/members` | Session + RBAC | List workspace members & roles |
| `POST` | `/auth/members` | Session + RBAC | Invite/add workspace member (`ADMIN`, `DEVELOPER`, `MEMBER`, `VIEWER`) |
| `PATCH` | `/auth/members/:id` | Session + RBAC | Update member role |
| `DELETE` | `/auth/members/:id` | Session + RBAC | Remove workspace member |

### Endpoints (`/endpoints`)

| Method | Path | Description |
|---|---|---|
| `POST` | `/endpoints` | Create endpoint (`url`, optional `rateLimitRps`, `templateId`, custom `retryStrategy`/`retryMaxAttempts`/`retryBaseDelayMs`/`retryMaxDelayMs`/`retryBackoffMultiplier`). Returns one-time `secret` (`whsec_...`). |
| `GET` | `/endpoints` | List tenant endpoints (secrets never returned) |
| `GET` | `/endpoints/:id` | Get single endpoint (secrets never returned) |
| `PATCH` | `/endpoints/:id` | Update `url`, `active`, `rateLimitRps`, or custom retry policy |
| `DELETE` | `/endpoints/:id` | Deactivate/remove endpoint |
| `POST` | `/endpoints/:id/rotate-secret` | Rotate signing secret with optional `gracePeriodSeconds` (`0..604800`, default `86400`). Returns new `secret` once. |
| `POST` | `/endpoints/test` / `POST` | `/endpoints/:id/test` | Send an SSRF-checked diagnostic test webhook |

### Events (`/events`)

| Method | Path | Description |
|---|---|---|
| `POST` | `/events` | Ingest JSON object event. Requires `Idempotency-Key` header. Returns `202` (`duplicate: false`) for new events, `200` (`duplicate: true`, `deliveriesEnqueued: 0`) for replays, or `429` (`Retry-After`) under rate/queue-capacity limits. |
| `GET` | `/events` | List tenant events (paginated) |
| `GET` | `/events/:id` | Get single event |
| `GET` | `/events/:id/deliveries` | List deliveries created for an event |

### Deliveries & DLQ (`/deliveries`)

| Method | Path | Description |
|---|---|---|
| `GET` | `/deliveries` | List/filter deliveries (`state`, `endpointId`, `eventId`, `statusCode`, date range, search `q`, pagination) |
| `GET` | `/deliveries/:id` | Get delivery diagnostics, attempt history, event & endpoint metadata |
| `GET` | `/deliveries/:id/attempts` | List attempt records for a delivery |
| `GET` | `/deliveries/:id/logs` | Get structured chronological diagnostic logs for a delivery |
| `POST` | `/deliveries/schedule` (`POST /deliveries/scheduled`) | Schedule a future delivery (`scheduledAt`, `endpointId`, `payload` or `eventId`) |
| `GET` | `/deliveries/scheduled` / `GET /deliveries/scheduled/:id` | List or inspect scheduled deliveries |
| `POST` | `/deliveries/:id/cancel` (`DELETE /deliveries/:id`) | Cancel a `SCHEDULED` or `PENDING` delivery |
| `POST` | `/deliveries/:id/replay` | Replay a `DEAD` delivery (`DEAD -> PENDING`, resets `attempt_count = 0`) |
| `POST` | `/deliveries/bulk-replay` | Replay multiple `DEAD` delivery UUIDs (`deliveryIds`) |
| `POST` | `/deliveries/:id/resend` | Resend a `DEAD`, `SUCCEEDED`, or `CANCELLED` delivery (`{ immediate: true|false }`) |

### Templates, Metrics, Audit, Security & Health

- **Templates**: `POST /templates`, `GET /templates`, `GET /templates/:id`, `PATCH/PUT /templates/:id`, `DELETE /templates/:id`, `POST|GET /templates/:id/apply`, `POST /templates/:id/create-endpoint`
- **Metrics**: `GET /metrics`, `GET /metrics/overview`, `GET /metrics/timeseries`, `GET /metrics/distribution`, `GET /metrics/endpoints`, `GET /metrics/workers`, `GET /metrics/queue`, `GET /metrics/prometheus`
- **Audit & Security**: `GET /audit-logs` (`/api/v1/audit-logs`), `GET /security/alerts`, `GET /security/summary`, `PATCH /security/alerts/:id/acknowledge`, `PATCH /security/alerts/:id/resolve`
- **Health & Actuator**: `GET /health` (`200` when `up`, `503` when DB/configured Redis/worker pool is degraded or down), `GET /actuator/health` (liveness), `GET /actuator/prometheus` (network/token protected)

---

## 3. Webhook Integration & Signature Verification Guide

### Outbound Headers Sent by HookForge

Every webhook `POST` includes:

- `Content-Type: application/json`
- `X-Webhook-Id: <delivery-uuid>` (stable across retries; use for receiver deduplication)
- `X-Webhook-Timestamp: <unix-seconds>`
- `X-Webhook-Signature: t=<unix-seconds>,v1=<hex-hmac>` (or `t=<ts>,v1=<primary>,v1=<previous>` during a rotation grace period)

### Verifying Signatures (Node.js Example)

Verify against the **exact raw UTF-8 request body** before JSON parsing, check timestamp freshness (e.g., `<= 300s` skew), and use `crypto.timingSafeEqual` against all `v1=` signatures:

```js
import crypto from 'node:crypto';

export function verifyHookForgeSignature(rawBody, signatureHeader, secrets, toleranceSec = 300) {
  if (!signatureHeader) return false;
  const parts = Object.create(null);
  const v1Sigs = [];

  for (const item of signatureHeader.split(',')) {
    const [k, v] = item.trim().split('=');
    if (k === 't') parts.t = Number(v);
    if (k === 'v1' && v) v1Sigs.push(v.toLowerCase());
  }

  if (!Number.isInteger(parts.t) || v1Sigs.length === 0) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - parts.t) > toleranceSec) return false;

  const secretList = Array.isArray(secrets) ? secrets : [secrets];
  for (const secret of secretList.filter(Boolean)) {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${parts.t}.${rawBody}`)
      .digest('hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    for (const candidate of v1Sigs) {
      const candBuf = Buffer.from(candidate, 'hex');
      if (candBuf.length === expectedBuf.length && crypto.timingSafeEqual(candBuf, expectedBuf)) {
        return true;
      }
    }
  }
  return false;
}
```

### Zero-Downtime Secret Rotation

1. Call `POST /endpoints/:id/rotate-secret` with `{ "gracePeriodSeconds": 86400 }`.
2. HookForge immediately dual-signs deliveries with both the new secret and the previous secret until `previousSecretExpiresAt`.
3. Add the new secret to your receiver's accepted list alongside the old secret, deploy, and remove the old secret after the grace window expires.
4. For emergency compromise, rotate with `{ "gracePeriodSeconds": 0 }` to immediately stop signing with the old secret.
