# Checkpoint dev-21df9a64 (2026-12-01)

Backend checkpoint. Temporary ID, not a developer ID. Based on `fix/web/my-permissions-fixtures` @ dc189f4 (already contained in `refactor/api` @ 96fa8da).

## Merged into refactor/api this cycle
#71 Prisma clients, #73 typecheck, #76 Redis service and test timeout, #78 stale test fakes, #74 web fixtures for entitlements.
API CI: 1819 of 1819 tests pass. Web typecheck: 32 older errors remain (report-only job).

## Open work preserved on its own branches (not in this PR)
- #52 `feat/api/platform-users-list` @ b090845 (open, unmerged)
- #53 `feat/api/letterhead-and-school-billing` @ 8f2bbf4 (open, unmerged)
- #75 `fix/deps/production-audit` @ bed8a31 (HOLD)

## Remaining
Fix the 32 web errors by cluster; web build and runtime check for #75; CI Postgres service; refresh #52 and #53 and run their DB tests; #53 outstanding checks (Supabase 5 MB limit, real multipart upload, real billing-history call, PDF rendering).
