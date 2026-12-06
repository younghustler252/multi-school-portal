# Post-Stabilization Backlog

Updated: 2026-12-06

This document records work intentionally deferred while `refactor/api`, `refactor/web`, and `refactor/modules` are stabilized and reconciled. Closing a PR below does **not** mean its changes are integrated or shipped.

## 1. Deferred dependency upgrades

The following PRs were closed during repository consolidation:

| PR | Upgrade | Post-stabilization action |
| --- | --- | --- |
| #93 | 30 minor/patch dependency updates | Re-evaluate the complete package/lockfile diff against the consolidated baseline. The current API and WEB manifests still show older versions for several packages; do not assume these updates are already integrated. Review Prisma 7.8 -> 7.10.1, React/React DOM, Next, Supabase, Axios, Brevo, and all transitive lockfile changes. |
| #43 | TanStack React Table 8 -> 9 | Major-version compatibility review; migrate only with focused tests. |
| #42 | BullMQ 5 -> 6 | Major-version compatibility review for queues, workers, schedulers, and retry semantics. |
| #41 | Brevo SDK 5 -> 6 | Review API changes and email delivery integration. |
| #40 | @types/node 20 -> 26 | Align types with the supported Node runtime and toolchain before upgrading. |
| #38 | actions/setup-node 4 -> 7 | Review runner/runtime compatibility and workflow behavior. |
| #37 | actions/checkout 4 -> 7 | Review workflow compatibility and permissions/security behavior. |

The PRs were closed as deferred maintenance, not merged. Their source branches should be retained until the branch cleanup is performed with a branch-deletion-capable workflow; do not treat closing a PR as deleting its branch.

## 2. Dependency and CI findings to revisit

- PR #93 had reported failures in audit, Prisma client check, and web typecheck. Re-run these against the consolidated branch and distinguish pre-existing baseline failures from regressions.
- PR #40, #38, and #37 had failed CI across all three jobs in the earlier review. Reassess after the baseline workflows are stable.
- PR #43, #42, and #41 had no CI run recorded in the earlier review. They remain unvalidated.
- Preserve the existing known audit advisories and frontend lint/typecheck baseline separately; do not silently classify them as caused by these dependency PRs.

## 3. API test-suite branch inventory

Comparison against `refactor/modules` on 2026-12-06:

| Branch | Commits ahead of modules | Commits behind modules | Changed files in comparison | Decision |
| --- | ---: | ---: | ---: | --- |
| `api-test-suite` | 25 | 240 | 5 | Retire after confirming any unique useful tests are preserved. |
| `api-test-suite-refresh` | 15 | 40 | 14 | Keep as the single reference branch for now; audit and selectively preserve useful assets. |
| `chore/api-postman-suite` | 26 | 241 | 45 | Retire after checking its unique Postman assets against the retained refresh branch. |

These branches are divergent, not cleanly contained in `refactor/modules`. The refresh branch is the closest of the three to the current integration branch, but this comparison alone does not prove that every test or collection is preserved. Do not delete any of these refs until the unique-file/content audit is complete.

## 4. Other divergent legacy branches

The following branches have substantial unique history relative to `refactor/modules` and must not be bulk-deleted:

- `phase2/audit-answers`
- `phase2/online-payment`
- `phase2/review-fees-payments`
- `phase2/review-grades`

The 2026-12-06 comparisons reported approximately 100+ commits ahead and 29 behind for each, with the API returning a capped 300-file comparison. These require individual ancestry, PR, and unique-work review after stabilization. They are not part of the agreed three-branch active development model unless explicitly reactivated.

Also present: `archive/main-before-refactor-modules-2026-11-20`, `docs/branch-inventory`, and `phase2/audit-answers` etc. Keep archive/reference branches until their purpose and recoverability are confirmed.

## 5. Active work intentionally retained

- Core: `main`, `refactor/modules`, `refactor/api`, `refactor/web`
- Feature work: Analytics PR #85, UI/UX PR #63, Teacher handover PR #33

These remain open/retained and should continue through the existing review and merge discipline.

## 6. Exit criteria for final cleanup

1. Complete API and WEB stabilization and merge the agreed work into `refactor/modules`.
2. Reconcile API/WEB contracts, Prisma generated clients, migrations, typechecks, tests, and dependency manifests.
3. Audit each deferred dependency PR against the consolidated baseline and create focused replacement work only where justified.
4. Compare the three API testing branches by actual file content; preserve the best reference assets before retiring the other two.
5. Review each legacy `phase2/*` branch for unique commits and recoverable work before deletion.
6. Delete only branches confirmed obsolete, preserving the agreed core and active feature branches.
