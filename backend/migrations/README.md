# HookForge Database Migration Convention

## Naming Standard

All SQL migrations in `backend/migrations/` MUST follow:

```text
V<version>__<snake_case_description>.sql
```

Rules:
1. `<version>` is a strictly monotonically increasing positive integer (`10`, `11`, `12`, ...).
2. Prefix numbers MUST be unique for every new migration starting at `V10__`. `backend/scripts/migrate.js` sorts migrations numerically by `<version>` (not ASCII lexicographically, so `V10__` runs after `V9__`) and rejects duplicate version prefixes `>= 10`.
3. Never rename or edit a migration that has already been applied (`schema_migrations` tracks applied filenames verbatim by `name`).
4. Write idempotent DDL (`CREATE INDEX IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, guarded `DO $$ ... END $$;` constraint checks) so re-runs and partial-schema recovery remain safe.

## Historical Note on `V9__`

Two migrations share the `V9__` prefix from earlier phases and have already been applied to existing environments:
- `V9__endpoint_secret_rotation.sql`
- `V9__rbac_audit_and_security_alerts.sql`

Do NOT rename those applied files (renaming would break existing `schema_migrations` records). All subsequent migrations start at `V10__` and enforce unique numeric prefixes going forward.
