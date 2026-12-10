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

## Web and dependency-audit CI

The `web` job runs the web tests, typecheck, lint and production build. The `audit` job runs `npm audit --omit=dev --audit-level=high`. Neither job uses `continue-on-error` (removed under R0.4, issue #103), so a failure in either fails the workflow run.

The audit result depends on the advisory database at the time of the run. A newly published high or critical advisory can fail a pull request that did not touch dependencies. Fix or upgrade the dependency; do not make the job advisory again.

Baseline before the change (checked 2026-12-10): [push run 48436065538](https://github.com/younghustler252/multi-school-portal/actions/runs/48436065538) on `refactor/modules` at `b302df9`. All steps of `api`, `web` and `audit` succeeded: 2,140 API tests passed (0 failed, 0 skipped), 357 web tests passed, lint reported 0 errors and 62 warnings, and the audit found no high or critical advisory.

Blocking behavior (checked 2026-12-10 on pull request #104, using temporary commits that were removed again):

| Forced failure | Run | `api` | `web` | `audit` | Workflow |
|---|---|---|---|---|---|
| `web` only | [48585139744](https://github.com/younghustler252/multi-school-portal/actions/runs/48585139744) | success | failure | success | failure |
| `audit` only | [48586040437](https://github.com/younghustler252/multi-school-portal/actions/runs/48586040437) | success | success | failure | failure |

Each forced failure was an added `exit 1` step. This shows that the workflow fails, not that GitHub prevents a merge.

## Required GitHub branch rules

GitHub branch protection is repository configuration; it is not activated by committing this document or workflow. As read through the GitHub REST API on 2026-12-10, neither `refactor/modules` nor `main` was protected and the repository had no rulesets, so a failing job did not prevent a merge. A repository administrator must configure and verify these rules in **Settings → Rules → Rulesets** (or the equivalent branch protection settings).

### `refactor/modules` — integration branch

- Require pull requests; do not allow direct pushes.
- Require the `api`, `web` and `audit` status checks from the CI workflow (`web` and `audit` once the R0.4 pull request is merged).
- Require the branch to be up to date before merging.
- Require conversation resolution.
- Block force pushes and branch deletion.

### `main` — production branch

Apply all integration-branch rules, and additionally:
- Require at least one approval from someone other than the pull-request author.
- Dismiss stale approvals when new commits are pushed.
- Do not allow bypass for routine contributors; keep any administrator bypass explicit and exceptional.

Do not configure a required check by guessing its display name. Select the `api`, `web` and `audit` job checks reported by a successful run of this workflow and verify that a deliberately failing run blocks a test PR before relying on the rule.

### Code owners

The root `CODEOWNERS` file names `@younghustler252` as initial owner. Do not enable required Code Owner approval until an independent reviewer account is confirmed: authors cannot approve their own pull requests, and changes are commonly authored under that account.

## Operational verification after enabling rules

- Open a test PR targeting `refactor/modules` and confirm the `api`, `web` and `audit` checks are required.
- Confirm the database-backed suites execute (not skip) in the CI log.
- Confirm a failing required check prevents merging.
- Confirm direct pushes, force pushes, and deletion are rejected by the rules.
- Record the ruleset name and enabled target branches in the repository's release operations notes.

## Dependabot target branch

`.github/dependabot.yml` sets `target-branch: refactor/modules` for npm and GitHub Actions. Two limits apply:

- GitHub reads this file from the default branch (`main`). The copy on `main` had no `target-branch` on 2026-12-10, so the setting has no effect until it reaches `main`.
- Security updates always target the default branch. Once `target-branch` is active, the settings in that ecosystem's entry (including grouping and the pull request limit) apply to version updates only. See the [Dependabot options reference](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference).

## Current limitations

- Branch rules are a manual administrator step. Until they are applied and verified, failing checks are visible but do not block a merge.
