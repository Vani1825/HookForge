# Production backup and recovery

## Database backups

Use the PostgreSQL provider's managed backup facility where available. Otherwise,
run `pg_dump --format=custom` from an authorized operations host against the
production database. Supply the connection through the organization's secret
manager or a protected `PGPASSFILE`; do not put passwords in shell history or
backup command arguments. Encrypt each backup before transfer and keep a copy
outside the production account and region. Restrict access and set a retention
period that matches the service's approved recovery point objective (RPO).

Record the backup timestamp, database version, application release, and schema
migration version alongside the encrypted artifact. Never restore over the live
database during a recovery drill.

## Redis

Redis is configured with append-only persistence and a named Compose volume in
the supplied deployment. Treat it as operational state, not the authoritative
delivery record: PostgreSQL owns delivery state and retry scheduling. If Redis
is lost, restore from the provider snapshot/AOF process if available, then
verify the rate-limit and cache behavior after reconnect. Do not delete or
recreate the production Redis volume as a recovery shortcut.

## Restore drill

1. Select a recent encrypted backup and verify its checksum and decryption
   procedure using controlled credentials.
2. Restore it into a new, isolated PostgreSQL instance with network access
   limited to the recovery team.
3. Verify schema migrations, tenant/workspace counts, endpoint records, and
   delivery state using approved aggregate checks that do not print secrets.
4. Start an isolated HookForge release against that database and validate
   readiness, queue processing, and a controlled test endpoint.
5. Record elapsed recovery time and observed data loss against the approved
   RTO/RPO. Do not redirect production traffic until the incident lead approves.

Set and review numeric RTO/RPO targets with the service owner before relying on
this procedure. Compose volumes are persistence, not backups.

## Production rollout and migrations

Production app containers start without applying migrations. Before rolling out
an application release, inspect the migration plan and run the one-shot service
using the production Compose overlay:

```sh
docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile operations run --rm migrate
```

Review the migration output and health before starting or scaling application
instances. This command is intentionally not run as part of this code change.
Keep the migration process coordinated with the database backup and rollback
plan for the release.

## Capacity planning

The default PostgreSQL pool maximum is 20 per backend process. Budget total
connections as `backend replicas × DATABASE_POOL_MAX + migrations + admin and
monitoring reserve`, and keep the result below PostgreSQL's configured
connection limit with operating headroom. Configure worker concurrency and
replica count against observed database capacity; do not assume the per-process
defaults are a cluster-wide limit.
