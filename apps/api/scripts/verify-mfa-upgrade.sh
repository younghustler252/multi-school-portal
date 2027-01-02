#!/usr/bin/env bash
# Upgrade path for the platform MFA migration (#225): apply every OTHER migration with `prisma migrate deploy` (the state of
# refactor/modules before authentication was integrated), add data, then deploy the MFA migration on top and run the auth suites
# against that upgraded database. Disposable local PostgreSQL only: it drops and recreates the database `core_test`.
set -euo pipefail
cd "$(dirname "$0")/.."

ADMIN="${TEST_DATABASE_URL:?TEST_DATABASE_URL is required}"
case "$ADMIN" in
  *@localhost:5432/schoolos_test|*@127.0.0.1:5432/schoolos_test) ;;
  *) echo "Refusing: TEST_DATABASE_URL must be the local disposable schoolos_test database." >&2; exit 2 ;;
esac
UPGRADE="${ADMIN%/*}/core_test"
MFA=20261229000000_platform_mfa
aside="$(mktemp -d)"
restore() { if [ -d "$aside/$MFA" ]; then mv "$aside/$MFA" "prisma/migrations/$MFA"; fi; }
trap restore EXIT

q() { psql "$UPGRADE" -v ON_ERROR_STOP=1 -qtAc "$1"; }
deploy() { DATABASE_URL="$UPGRADE" PUBLIC_DATABASE_URL="$UPGRADE" npm run prisma:migrate:deploy:public; }
applied() { q 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL'; }

psql "$ADMIN" -v ON_ERROR_STOP=1 -qc 'DROP DATABASE IF EXISTS core_test WITH (FORCE)' -c 'CREATE DATABASE core_test'

echo "== 1. Baseline: all migrations except $MFA"
mv "prisma/migrations/$MFA" "$aside/"
deploy
before="$(applied)"
last="$(q 'SELECT max(migration_name) FROM _prisma_migrations')"
[ "$(q "SELECT count(*) FROM _prisma_migrations WHERE migration_name = '$MFA'")" = 0 ]
[ "$(q "SELECT to_regclass('\"UserMfa\"') IS NULL")" = t ]
q "INSERT INTO \"User\" (id, email, \"passwordHash\", \"updatedAt\") VALUES ('upgrade-probe', 'upgrade-probe@example.test', 'not-a-login', now())"

echo "== 2. Upgrade: add $MFA"
restore
deploy
after="$(applied)"
[ "$after" = "$((before + 1))" ]
[ "$(q "SELECT count(*) FROM _prisma_migrations WHERE migration_name = '$MFA' AND finished_at IS NOT NULL")" = 1 ]
[ "$(q 'SELECT count(*) FROM "PlatformSecurityState"')" = 1 ]
[ "$(q "SELECT count(*) FROM \"User\" WHERE id = 'upgrade-probe'")" = 1 ]
echo "::notice title=MFA upgrade path::baseline $before migrations (newest $last), then $after with $MFA; existing data kept"

run() {
  DATABASE_URL="$UPGRADE" TEST_DATABASE_URL="$UPGRADE" PUBLIC_DATABASE_URL="$UPGRADE" TENANT_DATABASE_URL="$UPGRADE" \
    npx tsx --import ./tests/setup/env.ts --test --test-timeout=120000 --test-reporter=spec "$@"
}
totals() { grep -E '^ℹ (tests|pass|fail|cancelled|skipped) ' "$1" | tr '\n' ' '; }

echo "== 3. MFA suite on a copy of the upgraded database"
MFA_TEST_TEMPLATE_DB=core_test run tests/auth/platform-mfa.db.test.ts 2>&1 | tee "$aside/mfa.log"
echo "== 4. Auth suites and rate limits against the upgraded database"
mapfile -t suites < <(ls tests/auth/*.test.ts tests/infrastructure/rate-limit-separation.test.ts | grep -v platform-mfa.db)
run "${suites[@]}" 2>&1 | tee "$aside/auth.log"
echo "::notice title=MFA upgrade path tests::MFA suite: $(totals "$aside/mfa.log")| auth suites: $(totals "$aside/auth.log")"
