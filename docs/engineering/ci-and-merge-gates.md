# CI and merge gates

This document defines the minimum merge safeguards for the SchoolOS integration and production branches.

## PostgreSQL-backed API CI

The blocking `api` job in `.github/workflows/ci.yml` provisions disposable PostgreSQL 16 and Redis 7 services. It:

1. Installs the locked workspace dependencies.
2. Verifies that `TEST_DATABASE_URL` points to a database whose name contains `test`.
3. Generates both Prisma clients and checks that generated output matches the committed clients.
4. Applies public-schema migrations with `prisma migrate deploy`.
5. Runs the API typecheck.
6. Runs the API test suite with `TEST_DATABASE_URL` set, enabling tests that create and drop temporary tenant schemas.

The database-backed test helper applies the tenant migration SQL to isolated `test_school_*` schemas. It does not run tenant migrations against the shared public schema. The CI database is disposable and contains no production credentials or data.

A green API job is not proof that every production migration path is safe. Existing-school migration rollout, tenant migration runner behavior, backup/restore, and production connection settings remain separate release checks.

## Required GitHub branch rules

GitHub branch protection is repository configuration; it is not activated by committing this document or workflow. A repository administrator must configure and verify these rules in **Settings → Rules → Rulesets** (or the equivalent branch protection settings).

### `refactor/modules` — integration branch

- Require pull requests; do not allow direct pushes.
- Require the `api` status check from the CI workflow.
- Require the branch to be up to date before merging.
- Require conversation resolution.
- Block force pushes and branch deletion.
- Do not require the web or dependency-audit jobs as merge gates yet: they are explicitly advisory in the current workflow and must not be represented as passing quality gates.

### `main` — production branch

Apply all integration-branch rules, and additionally:
- Require at least one approval from someone other than the pull-request author.
- Dismiss stale approvals when new commits are pushed.
- Do not allow bypass for routine contributors; keep any administrator bypass explicit and exceptional.

Do not configure a required check by guessing its display name. Select the `api` job check reported by a successful run of this workflow and verify that a deliberately failing API run blocks a test PR before relying on the rule.

## Operational verification after enabling rules

- Open a test PR targeting `refactor/modules` and confirm the API check is required.
- Confirm the database-backed suites execute (not skip) in the CI log.
- Confirm a failing API check prevents merging.
- Confirm direct pushes, force pushes, and deletion are rejected by the rules.
- Record the ruleset name and enabled target branches in the repository's release operations notes.

## Current limitations

- Web tests/typecheck/lint/build and dependency audit remain advisory because their jobs currently use `continue-on-error`. Promote them only after their existing baselines are resolved and the checks are consistently reliable.
- This PR updates workflow code and documents the required GitHub settings. It cannot enable repository branch protection through a Git commit. The settings step must be completed by a repository administrator.
