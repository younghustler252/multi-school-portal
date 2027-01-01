# Analytics R5.2 (Platform Analytics): architecture and metric-definition preparation

> **Status:** preparation report for owner review. **Documentation only.** No application code, route, permission, role template, registry, schema, migration or test is changed by this PR, and `platform.analytics.view` is **not** registered or granted.
> **Issue:** #130. **Base:** `analytics-module` at `dc668a15cb5f7d96d973fb22f5d3830898284617`.
> **Pre-production clarification (Issue #130, comment 7865715321):** SchoolOS has **never been deployed**. There is no production environment, so a production role/member inventory and production row counts are **not applicable**, not merely inaccessible, and no production query was run or is required. Section 11 separates evidence by environment (repository, development/test, staging, production), reframes D3 as a **pre-deployment authorization gate** and the volume baseline as a **pre-launch capacity baseline**, and reports no counts or role assignments.
> **R5.1 status:** R5.1 Parts 1–3 are implemented on `analytics-module` (PR #127 is merged per the GitHub REST API). Issue #130 states that PR #127's final CI verification is still pending, and the GitHub API returned **no check runs** for the `analytics-module` head, so CI state could not be observed. **R5.1 is not represented here as release-verified.**

**Labels used in this report.** **[Verified]** = read directly in the repository at the SHAs in section 2, with path and symbol. **[Proposal]** = a design suggestion, not implemented. **[Assumption]** = believed but not confirmed in code. **[Unavailable]** = needs evidence this task could not gather (running systems, data from a deployed or test environment, measurements). Paths are relative to the repository root; `API/` abbreviates `apps/api/`. Line numbers are those of the inspected SHAs and can drift.

---

## 1. Executive recommendation and verified architecture

### 1.1 Recommendation

1. **Proceed with Platform Analytics, but split it by data source, not by endpoint.** Roughly half of the proposed Stage 4 metrics live entirely in the public (control-plane) database and need **no tenant fan-out**: school counts and status, verification snapshot, registration trend, user identities, subscription and plan distribution, invoice and cash totals. They can be built, tested and released first. The other half (active students and staff, memberships by persona, "schools holding data") require reading every school's own PostgreSQL schema and carry all of the scale and failure risk.
2. **Do not ship synchronous, unbounded, in-request fan-out as the long-term design.** The only existing in-request cross-school pattern, `PlatformOverviewUseCase`, is a sequential loop with no concurrency bound, no per-school timeout, and a totals object that is not flagged partial when schools are unreadable. The repository has **no per-query timeout or cancellation at all** (section 4.4). A synchronous design is defensible only for a small, measured number of schools; the repository holds evidence for 40 sandbox schools and none for more.
3. **Treat a materialised aggregate (read model) as the likely end state for tenant-derived metrics, and make the first tenant-derived release small, bounded and measured.** The decision is a measurement gate (section 8.4), not something this report can settle.
4. **Many Stage 4 rows in `docs/backend/analytics-metrics.md` cannot be built as written.** The code never writes the subscription statuses `trialing`, `expired` or `suspended`; trials are never created; refunds, reversals and any journal or ledger for subscription revenue do not exist; school status has no history table; `PlatformSettings.defaultTimezone` is read by no code and is not in the settings API. Sections 3 and 6 mark each affected metric as **defer** or **redefine** rather than inventing a definition.
5. **Authorization is clean to add but has one trap.** A platform role with `grantsAll` holds every platform-realm key, so registering `platform.analytics.view` will immediately extend to every such role in the environment intended for first deployment, which has not been inventoried; this is a pre-deployment gate (D3; sections 5.3 and 11.3).
6. **Resolve the integration baseline before any implementation.** The cross-school sweep framework (`API/src/infrastructure/jobs/sweep/*`) exists on `refactor/modules` and is absent from `analytics-module`. The R5.1 integration plan merges `analytics-module` into `refactor/modules` only after the whole roadmap, so R5.2 cannot assume the sweep code is available (section 4.6).

### 1.2 Verified architecture (current state, not the proposal)

```
 Platform staff browser (admin host)
        │  Host = ADMIN_SUBDOMAIN.BASE_DOMAIN  → tenant-resolver.middleware.ts → PUBLIC context
        ▼
 routes/index.ts  /platform/schools|plans|subscriptions|audit|settings|webhooks   (no /platform/analytics)
        │  authenticate → requirePermission("platform.*")           [rbac.middleware.ts]
        ▼
 AccessService.load({realm:"platform"})  PlatformMember → PlatformMemberRole → PlatformRole(+grantsAll)
        │
        ├── Public database (one Prisma client, pool max 20)              ← control plane
        │     School, User, UserSchool, Subscription, SubscriptionInvoice, PaymentAttempt,
        │     CapturedPaymentException, PlatformSettings, AuditLog, PlatformMember/Role
        │
        └── Tenant databases (one PostgreSQL schema per school, own Prisma client + pool ≤5 conns)
              resolved by School.schemaName; opened only inside TenantContext.run({tenantSchema, schoolId})
              pool manager: ≤ maxTenantPools pools per process (API default 10), idle close 60 s
              Student, Staff, Membership, fees/ledger, attendance, …   ← per-school data
```

Existing cross-school readers: `API/src/modules/school/usecases/platform/platform-overview.usecase.ts` (request path, sequential) and, on `refactor/modules` only, `API/src/infrastructure/jobs/sweep/school-sweep.ts` (background, bounded). Details in section 4.

### 1.3 Proposed target (not implemented)

```
 /platform/analytics/*  ── requirePermission("platform.analytics.view") [+ platform.subscriptions.view for revenue]
        │
        ├── platform-owned queries (public DB only) ─────────────► exact, always complete
        │
        └── tenant-derived metrics ─► TenantAggregator (bounded gate, per-school timeout, read-only,
                                      coverage accounting) ───────► partial:true unless coverage complete
                                      └─(only if measurement fails)─► snapshot/read model refreshed by a sweep
```

---

## 2. Exact repository SHAs inspected

Heads were fetched on 2026-12-18 and **re-fetched on 2026-12-19 before drafting**; they were unchanged.

| Ref | SHA | Use |
|---|---|---|
| `analytics-module` | `dc668a15cb5f7d96d973fb22f5d3830898284617` ("feat(analytics): complete R5.1 Part 3", 2026-12-18 17:08 +0100) | Base of this PR; R5.1 contract and metric catalogue |
| `refactor/modules` | `6a315106f4167c5caebb10f649b4530789cd9805` (merge of PR #119) | Platform control-plane comparison; sweep framework |
| `main` | `03d4d439293a0e33daca6a9240442cb57eab7fab` | Recorded only; not used as a source |

**Branch comparison (directory diff of working trees; branch ancestry not determined because the clones are shallow, depth 1).**
Identical on both branches: `API/src/infrastructure/database/**` (pool and tenant context), `API/src/modules/subscriptions/**`, `API/src/modules/auth/**`. Different:

- `analytics-module` only: `API/prisma/public.prisma` model `SchoolTimezoneHistory` and its migration `20261121100000_school_timezone_history`.
- `refactor/modules` only: `API/src/infrastructure/jobs/sweep/` and `API/src/infrastructure/jobs/lifecycle/`, `docs/backend/ALL_SCHOOL_JOBS_R0_6.md`, `docs/backend/evidence/r0.6-sweep-load-test.json`.
- Both, with differing content: `API/src/foundation/{features,permissions,role-templates}.registry.ts` and `sync-registries.ts` (the R5.1 analytics keys, entitlements and `syncAnalyticsEntitlementDefaults` call, confirmed in the `sync-registries.ts` diff), `API/src/modules/school/{repositories/school.repository*.ts,usecases/update-school.usecase.ts}` (the `TimeZoneHistoryRecorder` hook, confirmed in the `update-school.usecase.ts` diff), `API/src/infrastructure/middleware/rate-limit.middleware.ts` (**not analysed**; see section 10).

Conclusion: the platform control-plane code that Stage 4 reads is identical on both branches, so findings in section 3 hold for either. Only the sweep framework differs materially.

---

## 3. Source-of-truth inventory

All models are in `API/prisma/public.prisma` unless marked `tenant.prisma`.

### 3.1 Schools: lifecycle and history

| Fact | Evidence |
|---|---|
| `School.status` enum `pending, active, suspended, deactivated` (line 53); `School.verificationStatus` enum `unverified, under_review, verified, rejected` (line 60). `School` model at line 254 holds `status`, `verificationStatus`, `verificationNote`, `verifiedAt`, `verifiedById`, `activatedAt`, `isActive`, `suspendedAt`, `suspensionReason`, `deletedAt`, `schemaName`, `schemaProvisionedAt`, `timezone`, `createdAt`. | **[Verified]** `public.prisma` 53–65, 254–329 |
| **There is no school status history table.** Only the current `status` plus single overwritten timestamps exist. | **[Verified]** model index of `public.prisma` (no `SchoolStatusHistory`/`SchoolEvent` model) |
| Registration: creates `School` with `status "pending"`, `verificationStatus "unverified"`, `isActive false`, and a **Free-plan `Subscription` with `status "active"`**, in one transaction. | **[Verified]** `API/src/modules/auth/usecases/register.usecase.ts` ~96–115 |
| Platform-created school: `status "active"`, `activatedAt now`, **`verificationStatus "verified"`, `verifiedAt now`** at creation, Free subscription `active`. | **[Verified]** `API/src/modules/school/usecases/platform/create-school.usecase.ts` 52–62 |
| Activation (pending → active) after email confirmation: audit action `school.workspace_activated`. The write that sets `activatedAt` for self-registered schools is in the workspace activation path. | **[Verified]** action name at `API/src/modules/school/services/workspace-activation.service.ts:42`; the status write itself was not traced to a line |
| Verification: `VerifySchoolUseCase` sets `verifiedAt`, `verifiedById`; `RejectSchoolUseCase` sets `verificationStatus "rejected"` and **clears `verifiedAt` and `verifiedById`**. First document upload moves `unverified/rejected → under_review` (documented in `upload-document.usecase.ts:29`, status variable at :55). | **[Verified]** `…/platform/verify-school.usecase.ts:36–38`, `…/platform/reject-school.usecase.ts:26–28` |
| Suspension: sets `status "suspended"`, `isActive false`, `suspendedAt`, `suspensionReason`; reactivation **clears** `suspendedAt` and `suspensionReason`. The lifecycle job suspends unverified schools with reason `verification_expired`. | **[Verified]** `…/platform/suspend-school.usecase.ts:22–24, 47–50`; `…/platform/run-school-lifecycle.usecase.ts:117–128` |
| `status "deactivated"` is written in exactly one place found: `release()`, which also sets `deletedAt`, nulls `schemaName`, rewrites `subdomain`/`email`. So **a school with `deletedAt = null` and `status = deactivated` is unreachable by code found**. | **[Verified]** `…/run-school-lifecycle.usecase.ts:64–70`; grep for `"deactivated"` across `modules`/`infrastructure` found no other school writer |
| Released schools keep their `Subscription`: `release()` updates `School`, deletes unconfirmed users, and does **not** touch subscriptions. | **[Verified]** `…/run-school-lifecycle.usecase.ts:55–77` |
| **Audit-based history exists only partially.** `school.*` audit actions found: `created_by_platform`, `workspace_activated`, `verified`, `verification_rejected`, `suspended`, `reactivated`, `released`, `provisioning_retried`, `updated`, `updated_by_platform`, `logo_changed`. No registration action and no `under_review` transition action were found among `school.*` actions. | **[Verified]** grep of `action: "school.` in `API/src/modules` |
| Audit durability: outside a school transaction `AuditService.log` **swallows** failures (console + Sentry) so a lost entry is possible; no retention or purge code was found under `modules/audit` or `infrastructure/jobs`. Audit completeness and retention in a deployed environment is **[Unavailable]** (no deployed environment exists yet). | **[Verified]** `API/src/modules/audit/services/audit.service.ts:58–78` |

**Resolved questions from the issue.**

- *Does school status history exist?* **No.** Current status only. History would have to be reconstructed from `AuditLog`, which has gaps by design (swallowed failures), no registration or `under_review` event, and unverified retention.
- *Are verification transitions timestamped?* **Partially and destructively.** `verifiedAt` exists but is cleared on rejection; `under_review` and `rejected` have no timestamps; `verificationNote` is overwritten. Conversion and time-to-verify cannot be computed reliably.

### 3.2 Identities versus memberships

| Fact | Evidence |
|---|---|
| `User` is a **global identity** (email unique, `createdAt`, `isEmailVerified`, `isActive`, `lastLoginAt`). `UserSchool(userId, schoolId, createdAt)` is a bare link in the public database (composite primary key). | **[Verified]** `public.prisma:371–416` |
| `Membership(userId, persona, personaEntityId, status, createdAt)` lives **in each tenant schema**; unique on `(userId, persona)` and `(persona, personaEntityId)`; `MembershipStatus` governs it. Personas: `STAFF, STUDENT, GUARDIAN`. | **[Verified]** `API/prisma/tenant.prisma:1147–1162`; `public.prisma:12` |
| So account creation and membership creation **are distinguishable**: `User.createdAt` (global), `UserSchool.createdAt` (link, public), `Membership.createdAt` (per school, tenant). | **[Verified]** as above |
| Caveat: the founding admin's membership is written by provisioning and may carry a database-side time, and R5.1 deliberately left login accounts unreleased because no `users.view` permission exists. | **[Verified]** `docs/backend/analytics-metrics.md:29, 87` |
| A student or staff record does not imply an account: `Student.userId` and `Staff.userId` are **optional** (`String? @unique`), and `Membership.personaEntityId` points back at the person record. "Students" (rows) and "student accounts" (memberships) are different counts and must not be mixed. | **[Verified]** `tenant.prisma` `Staff` (67, `userId String? @unique`), `Student` (111, `userId String? @unique`), `Membership` (1147) |
| `User.lastLoginAt` is a single overwritten value (written at `API/src/modules/auth/repositories/user.repository.impl.ts:76`). `AuditService.logLogin` exists but **has no callers**, so login events are not recorded in `AuditLog`. | **[Verified]** grep for `logLogin` found only the definition |
| Platform staff: `PlatformMember(userId, status)` plus `PlatformMemberRole`; `PlatformRole(grantsAll, isActive)`. | **[Verified]** `public.prisma:761–810` |
| The unconfirmed-registration path deletes users who never verified email and belong to no other school. | **[Verified]** `…/run-school-lifecycle.usecase.ts:71–75` |

### 3.3 Plans, subscriptions, trials, renewals, cancellation

| Fact | Evidence |
|---|---|
| `SubscriptionStatus`: `trialing, active, past_due, suspended, cancelled, expired`. `LIVE_STATUSES = ["trialing","active","past_due"]`. | **[Verified]** `public.prisma:96–103`; `API/src/modules/subscriptions/domain/billing.policy.ts:21` |
| **Statuses actually written by code:** `active` (creation in register/create-school; `applyInvoice` `billing-engine.service.ts:390–398`; `moveToFree` `billing-lifecycle.service.ts:231–239`) and `past_due` (`billing-lifecycle.service.ts:171`). **No write of `trialing`, `expired`, `suspended` or `cancelled` status was found.** Cancellation is represented as plan = Free, `status "active"`, `cancelledAt` set. | **[Verified]** grep for `status: "(trialing\|expired\|suspended\|cancelled)"` in `modules/subscriptions`, `school`, `auth`, `plans`, `platform-settings`, `infrastructure/jobs` returned no subscription writer |
| Trials: `PlatformSettings.defaultTrialDays` (default 0) is stored and validated but **read by no code**; `trialEndsAt` is only ever set to `null`. | **[Verified]** grep `defaultTrialDays` → DTO, mapper, entity only; `trialEndsAt` writes at `billing-engine.service.ts:393`, `billing-lifecycle.service.ts:236` |
| Renewal invoices are created 3 days before period end; past due when the invoice is overdue; lapse to Free after `subscriptionGracePeriodDays` (default 7); lapse writes open invoices to `uncollectible` and keeps `lapsedPlanId`. | **[Verified]** `billing.policy.ts:17–21`; `billing-lifecycle.service.ts:91–131, 158–186, 205–258` |
| Plan changes: upgrades via invoice; scheduled downgrades; platform "complimentary" change creates a **zero-value paid invoice** and applies it without payment. | **[Verified]** `…/usecases/platform/platform-billing.usecases.ts:68–97`; `billing-engine.service.ts:320–330` |
| **No plan-change or subscription-status history table.** Current row only (`lapsedPlanId`, `cancelledAt`, `scheduledDowngradePlanId`). `cancelledAt` is set on cancel and not cleared on later payment (`applyInvoice` data block has no `cancelledAt`). | **[Verified]** model `Subscription` `public.prisma:511–548`; `billing-engine.service.ts:390–398` |
| Partial history: `SubscriptionInvoice` (`planId`, `periodStart/End`, `reason`) and audit actions `subscription.lapsed_to_free`, `subscription.moved_to_free`, `subscription.plan_changed_by_platform`, `billing.invoice_paid`. | **[Verified]** `billing-lifecycle.service.ts:252–256`; `platform-billing.usecases.ts:94`; `billing-engine.service.ts:425–428` |
| Existing platform stats already expose `mrrKobo`/`arrKobo`, computed as list-price monthly equivalent of **live, non-trialing subscriptions**; it ignores coupons (`discountedPriceKobo`), complimentary changes and whether the school's `deletedAt` is set. `monthlyEquivalent` uses `plan` list price only. | **[Verified]** `platform-billing.usecases.ts:228–230`; `…/domain/billing.calendar.ts:30–31`; `subscription.repository.impl.ts:65–71` (no `school.deletedAt` filter) |

### 3.4 Invoices, payments, exceptions, refunds, journal

| Fact | Evidence |
|---|---|
| `BillingInvoiceStatus`: `open, paid, void, uncollectible`; `PaymentAttemptStatus`: `pending, success, failed, abandoned`; `PaymentAttemptMethod`: `checkout, saved_card, manual`. `SubscriptionInvoice` has `totalKobo`, `amountPaidKobo`, `issuedAt`, `dueDate`, `paidAt`, `voidedAt`, `periodStart/End`, `reason`, `planId`. | **[Verified]** `public.prisma:115–147, 577–618` |
| **The single write path that pays an invoice** is `BillingEngine.applyInvoice`: sets `status "paid"`, `amountPaidKobo = totalKobo`, `paidAt = now()`. Gateway, saved-card, reconciliation and manual confirmation all converge there. So `paidAt` is the **confirmation time in our system**, and for manual bank transfers it is when staff confirmed, not when the transfer happened. | **[Verified]** `billing-engine.service.ts:400–403`; header comment 29–46; `markPaidManually` 333–348 |
| Manual payments write a `PaymentAttempt` with `amountKobo = inv.totalKobo`, `method "manual"`, `reference "MANUAL-<ref>"`. | **[Verified]** `billing-engine.service.ts:341–343` |
| Captured money that cannot be applied becomes a `CapturedPaymentException` (`paid_on_void, duplicate_payment, amount_mismatch, superseded, coupon_exhausted`), status `open → refunded / applied_manually / dismissed`. **Resolution is a free-text note by a person; "refunded" records that staff say they refunded at the provider. The system moves no money and stores no refund amount other than the original `amountKobo`.** | **[Verified]** `public.prisma:659–693`; `platform-billing.usecases.ts:176–207`; `billing-engine.service.ts:20, 250–256` |
| **An invoice's paid amount and its payment attempts are not linked one-to-one in the schema.** `amountPaidKobo` is written only by `applyInvoice`, as `totalKobo`; `PaymentAttempt.invoiceId` is a plain foreign key with no applying-attempt column and no one-success-per-invoice constraint, so a paid invoice can have several `success` attempts (the applying one plus duplicates recorded with an exception row). | **[Verified]** `billing-engine.service.ts:259–317, 333–348, 400–403`; `public.prisma:577–617, 633–655`; no other writer of `amountPaidKobo` in `apps/api/src` |
| **`applied_manually` is a note, not an application.** Resolving an exception updates only the exception row and the audit log; it writes no attempt and no invoice change. | **[Verified]** `platform-billing.usecases.ts:193–207` |
| **No refund, reversal or credit-note model exists for subscription invoices.** `status "paid"` is terminal. The finance module's `Refund`/`Payment.REVERSED` is tenant (school fee) money, unrelated. | **[Verified]** model index (no `SubscriptionRefund`); `billing-engine.service.ts` has no refund path; grep `refund` in `modules/subscriptions` finds only exception resolution |
| **No journal/ledger for subscription revenue.** `grep -i journal\|ledger` over `modules/subscriptions` returned nothing; the only public ledger model is `LedgerAccountTemplate` (a chart-of-accounts template for tenant schemas). Subscription revenue therefore **cannot be reconciled to a journal in this repository**. | **[Verified]** `public.prisma:1155–1178`; grep result above |
| The existing revenue trend field is named `mrrKobo` but is **cash collected per UTC calendar month** (sum of `amountPaidKobo` for `status "paid"` by `paidAt`). `collectedThisMonthKobo` is likewise a UTC month. | **[Verified]** `subscription.repository.impl.ts:73–92`; `platform-billing.usecases.ts:217, 223` |

### 3.5 Platform settings and reporting timezone

| Fact | Evidence |
|---|---|
| `PlatformSettings.defaultTimezone` (default `"Africa/Lagos"`) exists at `public.prisma:1099` and **appears nowhere else** in `API/src`, `API/scripts` or `API/tests`: not in the platform-settings DTO, mapper or entity (so it cannot be edited through the settings API) and no code reads it. Existing platform stats use UTC months. | **[Verified]** `grep -rn defaultTimezone` over those directories returns only the schema line; `platform-billing.usecases.ts:217` |
| Per-school zone: `School.timezone` (current) and, on `analytics-module` only, `SchoolTimezoneHistory` (effective-dated). | **[Verified]** `public.prisma:254–342` |
| The Stage 4 catalogue says "Reporting timezone: `PlatformSettings.defaultTimezone` (currently `Africa/Lagos`)". That is a **proposal**; today nothing implements or consumes it. | **[Verified]** `docs/backend/analytics-metrics.md:51` |

---

## 4. Tenant aggregation architecture and measured/known limits

### 4.1 How a tenant database is reached

- **Resolution.** `School.schemaName` (unique, nullable) is the schema; `School.schemaProvisionedAt` says it is built. A request tenant comes from the Host header (`API/src/infrastructure/middleware/tenant-resolver.middleware.ts`; platform hosts map to a `PUBLIC` context). Background and platform code reach a school with `TenantContext.run({ tenantSchema, schoolId }, fn)` (`API/src/infrastructure/database/prisma/tenant.context.ts`); `SchoolTenantRepository.within(school, fn)` wraps exactly that (`API/src/modules/school/repositories/school-tenant.repository.ts:15–17`). **[Verified]**
- **Client lifecycle.** `getTenantClient()` is synchronous and returns a stable Prisma client; admission is enforced below it by a managed pg adapter. One pg pool per school schema, created with `-c search_path="<schema>",public`. **[Verified]** `docs/backend/DATABASE_CONNECTIONS.md` section 2; `API/src/infrastructure/database/prisma/pool/tenant-pool-manager.ts`.
- **Bounds (defaults).** `maxTenantPools 10`, `tenantPoolMax 5`, `publicPoolMax 20`, `capacityWaitMs 5000`, `connectionTimeoutMs 10000`, `idleTtlMs 60000`, `closeGuardMs 10000`. The file calls them "STARTING VALUES … none of them is a measured optimum". **[Verified]** `…/pool/pool.settings.ts:42–55`.
- **Admission.** A request needing a new pool when all slots are taken waits FIFO; a slot is freed by closing the least-recently-used **idle** pool; after `capacityWaitMs` it fails with `TenantPoolCapacityError` (retryable, HTTP 503 with `Retry-After`). Pools with running work are never evicted. **[Verified]** `DATABASE_CONNECTIONS.md` §2 rules 1–5; `tenant-pool-manager.ts:116`.
- **Capacity waits happen at query time, not at `getTenantClient()`**, and an interactive transaction can surface Prisma's own `maxWait` (5 s) instead of the capacity error. **[Verified]** `DATABASE_CONNECTIONS.md` §6.
- **Isolation is by routing, not privilege.** All schemas share one database role, so a fully qualified `"school_other".table` would succeed. Tenant isolation for analytics therefore depends on code discipline (always inside `TenantContext.run`, never qualifying schemas by hand), not on the database. **[Verified]** `DATABASE_CONNECTIONS.md` §6.

### 4.2 Connection budget

`API/config/db-connection-budget.json` declares `postgresMaxConnections: 500`, reserved 28, and per-process ceilings: **api** 2 replicas (+1 rolling surge) × (20 public + 10 tenant pools × 5) = `processBudget 70`; **worker** 1 replica (+1 surge), `maxTenantPools 16`, `processBudget 104`; maintenance script 28; migration job 2. `npm run check:db-budget` (CI) checks the arithmetic; `-- --live` is a deploy-time check against the real `max_connections`. **[Verified]** the file and `DATABASE_CONNECTIONS.md` §4. Whether the database provisioned for first deployment actually has `max_connections = 500` and how many replicas will run is **[Unavailable]** (nothing is deployed yet) (the guarantee rests on the declared manifest, §6 of the same document).

**What this means for Stage 4 [Proposal, derived from the numbers above].** A fan-out request on an API process competes for the same 10 tenant pools as every school's normal traffic on that process. To touch N schools it must cycle pools: with N larger than the bound, each school beyond the first 10 requires closing an idle pool and opening a new one (connect + `search_path`). Schools that are busy with real traffic cannot be evicted, so a fan-out can both wait for slots and cause other requests to wait (`capacityWaiters`), and at worst return 503 to ordinary school users. This is why a fan-out must run behind its own concurrency gate that is **strictly smaller than the pool bound** and yields to pressure (section 4.5).

### 4.3 Existing cross-tenant patterns

| Pattern | Where | Behaviour | Gaps for analytics |
|---|---|---|---|
| **Request-path sequential loop** | `API/src/modules/school/usecases/platform/platform-overview.usecase.ts:33–37`, `StudentCounter` wired at `API/src/modules/school/school.container.ts:83` to `SchoolTenantRepository.activeCounts` | One school at a time; `try/catch` counts `unreadableSchools`; reads only provisioned schools (`schemaProvisionedAt != null`, `schemaName != null`, `deletedAt = null`). The file comment says one query per school is fine "for dozens or hundreds". | No concurrency, **no per-school timeout**, one slow school delays the response; `students.total` is returned as a plain number next to `unreadableSchools` with **no `partial` flag**, so a consumer can mistake an undercount for a total. |
| **Background all-school sweep** | `API/src/infrastructure/jobs/sweep/{school-sweep,sweep-gate,sweep-pressure,sweep-settings,sweep-processors,worker-sweep}.ts` (**`refactor/modules` only**) | Keyset pages of schools (`findSweepPage`), each school in its own `TenantContext`; shared `SweepGate` limits schools in flight (default 4, hard ceiling `floor(maxTenantPools/2)`); backpressure (`poolPressure` reads `capacityWaiters`/`connections.waiting`) with one-at-a-time fallback; checkpoint `{after, pending[]}` so a failed school is never silently skipped; `MAX_PENDING_SCHOOLS = 100` circuit breaker; report with per-school p95/max, failures (first 20, no tenant data). | Designed for **write/maintenance jobs with retry**, not for returning a number to a browser. **No per-school timeout**: `runOne` awaits `runSchool` with no timer (a stuck school occupies a lane until it returns). Idempotency key exists per (sweep, occurrence, school). Not present on `analytics-module`. |
| **Maintenance scripts** | `API/scripts/apply-migration-to-existing-schools.ts`, `report-*` | One school at a time with their own bounded script pool (`DB_SCRIPT_POOL_MAX 3`). | Offline tooling only. |
| **School-level analytics** | `API/src/modules/analytics/**` | Single tenant, via `getTenantClient()`. | Not reusable for fan-out; its overview costs ~229 ms on a single-school fixture (`docs/backend/analytics-query-plans.md:23`), far too heavy per school. |

### 4.4 Timeout, retry, cancellation, partial failure (what exists)

- **Timeouts that exist:** pool admission (`capacityWaitMs` 5 s), connection acquisition (`connectionTimeoutMs` 10 s), pool close guard, Prisma transaction `maxWait`. **[Verified]**
- **No per-query / per-statement timeout and no cancellation.** A grep for `statement_timeout`, `query_timeout`, `statementTimeout`, `queryTimeout` and `pg_cancel` over `API/src` on both branches found none (the only `$transaction` timeout is `grades-sheets.repository.ts:60`; `AbortSignal` appears only in scheduler/lifecycle code). A slow tenant query cannot currently be bounded by the pool layer. **[Verified]**
- **Retry:** `TenantPoolCapacityError` is marked retryable (`managed-pg-adapter.ts:35`); BullMQ retries sweeps from a checkpoint. There is **no retry in any request path**, and the R5.1 policy says "no retry within a request" (`docs/backend/analytics-architecture-audit.md:274`). **[Verified]**
- **Partial failure today:** only the `unreadableSchools` counter above (request path) and the sweep checkpoint (background). **[Verified]**

### 4.5 Feasibility of read-only aggregation at the "proposed school counts"

- **Proposed school counts.** The repository states no target. The only statement is the comment "dozens or hundreds of schools" in `platform-overview.usecase.ts:9`. Actual and projected school counts are **[Unavailable]**; this report does not assume one.
- **Measured evidence available:** `docs/backend/evidence/r0.6-sweep-load-test.json` (`refactor/modules`, generated 2026-12-13): 40 sandbox schools, 2 vCPU / 7.8 GB, PostgreSQL 16.15, **tenant concurrency 4**, `maxTenantPools 10`, page size 50, work = the real ledger-integrity check. Light profile: bounded median **658 ms** (558–663) versus sequential **953 ms** (893–1048); `peakConcurrentSchools 4`; `peakPgTenantConnections 11`; `peakRssMb ≈ 807`; heavy profile (+100 ms per school) sequential 4 882 ms; one stuck school (6 s) occupies a lane. The file's own note: *"Sandbox profile of the R0.6 design. NOT production capacity."* **[Verified]**
- **What that does and does not show.** It shows the gate keeps connections bounded and that a probe job stays healthy while 40 schools are swept. It does **not** measure: more than 40 schools, platform-analytics query shapes, API-process contention with live school traffic, cold caches, large tenants, or schools on different migration levels. Any "N schools in T seconds" figure would be extrapolation and is **not claimed**. As arithmetic only (not capacity): the light profile averaged about 17–24 ms per school, which would be dominated by pool open/close once schools exceed 10.
- **Query shape.** Platform counts should be single aggregate statements per school (counts and `GROUP BY` on indexed columns), run in a read-only transaction. Existing indexes: `Student` (`graduatedAt`), `Staff` (`isActive`, `deletedAt`), `Membership` (`status`). The school analytics plans in `docs/backend/analytics-query-plans.md` were measured for single-school reports on a local fixture, with the explicit note "Not measured: concurrent load, cold caches, skewed data, very large schools" (line 43). Plans for the proposed platform count queries are **[Unavailable]**; no `EXPLAIN` was run.
- **Schema skew risk [Verified mechanism, impact unmeasured].** Tenant schema migrations are applied by `API/scripts/apply-migration-to-existing-schools.ts` and tracked per schema in `_tenant_migrations_applied`; there is no startup guarantee that every school is at the latest level. A platform query that references a column added recently would fail for lagging schools. Platform queries should use only long-stable columns and classify such a failure distinctly (section 7.3).

### 4.6 Integration baseline: a decision the owner must make first

The R5.1 plan (PR #109 description) merges `analytics-module` into `refactor/modules` only after the whole roadmap is complete. The sweep framework is on `refactor/modules` only (section 2). R5.2 on `analytics-module` therefore has three options: **(a)** build a small purpose-built `TenantAggregator` with its own gate in the analytics module (recommended, self-contained, but duplicates gate/pressure logic); **(b)** first bring `jobs/sweep` (and its settings and env) onto `analytics-module` by an owner-approved merge or cherry-pick (shared code, but widens the analytics branch and its review surface); **(c)** wait for the roadmap merge (blocks Stage 4). **[Proposal; owner decision D9]**

---

## 5. Platform-admin authorization proposal and owner decisions

### 5.1 How platform authentication and authorization work today **[Verified]**

- **Realm is decided by the token, then cross-checked against the host.** In `ensureAccess` (`API/src/infrastructure/middleware/rbac.middleware.ts:26–53`): a token with `schoolId` must match the resolved host school (`TenantMismatchError`); a token **without** `schoolId` is a platform session and, if the host resolves to a school, is refused with `PLATFORM_SESSION_IN_SCHOOL` ("Platform sessions cannot act inside a school. Use impersonation."). Access is loaded with `realm: auth.schoolId ? "school" : "platform"`.
- **Platform access** = `PlatformMember` (must be `active`, else `MEMBERSHIP_INACTIVE`) → `PlatformMemberRole` → `PlatformRole` (+ `PlatformRolePermission`). `AccessService.loadPlatform` is `API/src/foundation/access.service.ts:221–240`.
- **Realm separation of keys is enforced twice.** At runtime `Access.applies(key)` is `key.startsWith("platform.") === (realm === "platform")` (`access.service.ts:67`), so `can("platform.x")` is always false for a school session, **including `grantsAll` school roles** (`can` is `applies(key) && (grantsAll || permissions.has(key))`, line 71). At registration, `permissions.registry.ts:135` rejects a `PLATFORM` key without the `platform.` prefix and `:139` rejects platform keys with non-`STAFF` personas.
- **`grantsAll` platform roles hold every platform key** (`access.service.ts:77, 101, 108`). Platform roles are **not defined in code**: `role-templates.registry.ts` has school templates only (`school_admin` … `guardian`); the only code that creates a `grantsAll` platform role is the **test seed** `API/scripts/seed-test-data.ts:132–134`. Platform roles and members of the first-deployment environment have not been inventoried (pending pre-deployment gate, D3; 11.3); SchoolOS has never been deployed.
- **Route pattern.** `authenticate → requirePermission("platform.…")`, mounted under `/platform/*` in `API/src/routes/index.ts:98–104`; example `API/src/modules/subscriptions/routes/billing.platform.routes.ts:13–26`. There is no `/platform/analytics` mount.
- **Existing platform keys** for neighbours: `platform.subscriptions.view`/`manage` (`API/src/modules/subscriptions/subscriptions.permissions.ts`), `platform.overview.view` (`school.platform.routes.ts:24`).

### 5.2 Proposed boundary for `platform.analytics.view` **[Proposal; nothing registered in this PR]**

| Item | Proposal |
|---|---|
| Key | `platform.analytics.view`, `realm: "PLATFORM"`, `module: "analytics"`, `scopes: ["ALL"]`, `personas: ["STAFF"]`, label "View platform analytics". Aggregate-only. |
| Registry | Add to `ANALYTICS_PERMISSIONS` in `API/src/modules/analytics/analytics.permissions.ts` (the file's comment at lines 20–21 already reserves it for Stage 4), picked up by `foundation/permissions.registry.ts` through `ANALYTICS_PERMISSIONS`; validated by the existing registry rules (prefix, STAFF-only). Run `sync:registries` (creates the `PermissionDefinition` row). |
| Sensitivity | The key itself covers school/user/adoption aggregates. **Revenue and billing figures additionally require `platform.subscriptions.view`**, mirroring R5.1's finance rule (`analytics.finance.view` **and** `fees.reports.view`). Mark the key `isSensitive` only if the owner wants it hidden from default role editors (decision D1). |
| Guard | A new router `API/src/modules/analytics/routes/analytics.platform.routes.ts` mounted at `/platform/analytics` beside the other platform mounts in `routes/index.ts`, each route `authenticate, requirePermission("platform.analytics.view")`; subscription route also `requirePermission("platform.subscriptions.view")`. No `resolveTenant` school context (admin host is `PUBLIC`). |
| Entitlements/plan gates | None: the platform is not a plan holder. Do not reuse school `analytics.*` features. |
| Granting | **No role template, no school role, no automatic grant.** Platform roles are assigned by platform staff. |
| School roles | **Confirmed by code that no school role can hold it**: `applies()` makes `can("platform.analytics.view")` false in every school session regardless of role or `grantsAll`; registry validation forbids platform keys on non-STAFF personas. Add explicit tests anyway (5.4). |

### 5.3 The `grantsAll` trap **[Verified mechanism; first-deployment impact not yet assessed]**

Registering the key and syncing registries immediately gives it to **every active `grantsAll` platform role**, because `grantsAll` is evaluated against the live registry (`access.service.ts:108`). If the environment intended for first deployment has a broad `grantsAll` role (the local test seed script creates one; it is not evidence of what the deployment will contain), analytics (including revenue, gated additionally by `platform.subscriptions.view`, which the same role also holds) would be visible to all its members on registration day. Before the key is registered or synced in that environment, the owner should have its platform roles and members inventoried and decide whether the access impact is acceptable (decision D3). SchoolOS is pre-production, so there are no live users affected today; this is a **pre-deployment authorization gate**, not a code change and not a production inspection (11.3).

### 5.4 Where tests belong **[Proposal]**

- `API/tests/foundation/permission-registry.test.ts`: key present, realm PLATFORM, STAFF only, scopes `["ALL"]`.
- `API/tests/analytics/permissions.test.ts:33–36` currently asserts that **no school role template grants `platform.analytics.view`**; keep it and extend: no school template, no `grantsAll` school role, a school session gets 403 (`PERMISSION_DENIED`) and a platform session on a school host gets `PLATFORM_SESSION_IN_SCHOOL`.
- **Existing tests that assert the key is absent and must be deliberately changed in R5.2.1** (they are guards, not bugs): `API/tests/analytics/timezone-and-defaults.test.ts:105` (`permissionByKey("platform.analytics.view")` is undefined) and `API/tests/analytics/capabilities.http.test.ts:190` ("platform analytics (Stage 4) does not exist: no route answers for it").
- A platform HTTP test per route: no token → 401, school token → 403/tenant mismatch, platform member without the key → 403, with the key → 200, with the key but without `platform.subscriptions.view` on `/subscriptions` → 403, inactive `PlatformMember` → `MEMBERSHIP_INACTIVE`.

### 5.5 Authorization decision status

Status as of the owner decisions D1–D16 recorded on Issue #130 (comment 7864641105) and the owner review of this PR (comment 7865386579). Settled decisions are listed for traceability; they are **not** implemented, and no permission is registered or granted by this document.

| Item | Status | Detail |
|---|---|---|
| **D1** key, scope, audience | **Settled** | Exact key `platform.analytics.view`, scope `ALL`, available to platform `STAFF` only; enforced server-side; not exposed to school-realm roles. The owner directs that analytics be treated as sensitive platform operational/financial information. |
| **D1** registry `isSensitive` flag (R-07 in the R5.1 documents; also the open question in PR #109) | **Open** | The decision text does not state whether the registered `PermissionDefinition` is flagged `isSensitive`. It is to be answered by the owner before S1 registers the key. |
| **D2** revenue gating | **Settled** | Revenue metrics additionally require `platform.subscriptions.view`; both permissions must be present; the analytics permission alone must not disclose revenue. A separate `platform.analytics.revenue.view` key is not adopted. |
| **D8** audit of analytics reads | **Settled** | One audit event per tenant fan-out request and one revenue-sensitive read event per revenue request, with actor, request/correlation id, metric family, effective period/timezone, coverage outcome and timestamp; no tenant-level personal data or returned row data in the event (8.5). |
| **D3** `grantsAll` inventory (5.3) | **Open: pre-deployment authorization gate, not a design choice** | The owner settled the approach: before registering or syncing the key in the environment intended for first deployment, inventory its actual platform roles, active/inactive assignments, `grantsAll` flags and affected member counts; review the effective access impact including D2; no automatic grants, registration, registry sync or rollout until the owner reviews the inventory and explicitly approves the access impact. SchoolOS has never been deployed, so there is no production inventory to obtain (11.1); repository templates and local seeds are not proof of the deployment contents (11.3). |

---

## 6. Metric dictionary

Everything in this section is a **[Proposal]** for definitions, built only from the source facts in section 3. Metrics are classified **P-** (platform-owned: public database only, always complete) or **T-** (tenant-derived: needs per-school reads, can be partial). A metric with no defensible definition is marked **Deferred** or **Not available** and must not be exposed.

### 6.0 Conventions

- **Soft-deleted schools.** Snapshot counts of "schools" and anything about their people exclude `School.deletedAt IS NOT NULL` (the same rule as `PlatformOverviewUseCase`). Money already collected is **not** excluded by school deletion.
- **Reporting timezone.** Period metrics use the platform zone, intended to be `PlatformSettings.defaultTimezone`. Because no code reads that field today and the settings API does not expose it (section 3.5), R5.2 must first decide how the zone is obtained (read the row directly with a fixed `Africa/Lagos` fallback when it is absent, and/or expose it in the platform-settings module, a code change in another module) and must record the zone in every response. Existing platform stats use UTC months; the new definitions will therefore **not** equal them (see P-9). Periods are half-open `[from, to)` of platform-local dates, `granularity` `day|week|month`, `weekStart` `monday`, as in the R5.1 contract (`docs/backend/analytics-api-contract.md`). Month/week buckets are computed in the database in that zone. *(Decision D5.)*
- **Snapshot versus flow.** A **snapshot** is "now" (`generatedAt`) and is **not changed by the period**; a **flow** counts events in `[from, to)`. Every metric below states which. No historical snapshot is ever reconstructed (no source supports it).
- **Money** is integer kobo returned as strings (R5.1 convention); single currency `NGN` (`billing.policy.ts` `CURRENCY`). Columns are 32-bit `Int` per row; sums must be aggregated in the database as `bigint`.
- **Unit counted.** Schools are counted as distinct `School.id`; people as rows of the stated model; **memberships and identities are never added together** (section 3.2).
- **Confidence.** **High** = source and write path fully traced; **Medium** = source traced but interpretation or completeness caveats apply; **Low** = would rely on unverified history or retention.

### 6.1 Platform-owned metrics (public database only)

**P-1 Registered schools (snapshot).** *Source:* `School`. *Predicate:* `deletedAt IS NULL`. *Date:* now. *Scope:* platform. *Sensitivity:* low (aggregate). *Coverage:* always complete. *Limitations:* includes `pending` (unconfirmed, up to 72 h) schools; platform-created and self-registered schools are not distinguishable without the audit log. *Acceptance:* schools A (active), B (pending), C (released: `deletedAt` set) → `total = 2`. *Confidence:* High.

**P-2 Schools by status (snapshot).** *Source:* `School.status` (`pending, active, suspended, deactivated`) grouped with `deletedAt IS NULL`; plus `notProvisioned = schemaProvisionedAt IS NULL`. *Limitations:* `deactivated` is written only together with `deletedAt` (section 3.1), so it is **expected to be 0** under this predicate; show it for completeness but do not present it as a pipeline stage. "Expired" is **not** a school status (matches the existing note in `analytics-metrics.md`). *Acceptance:* A active, B pending, C suspended, D released → `{pending 1, active 1, suspended 1, deactivated 0}`, `total 3`. *Confidence:* High.

**P-3 Registrations (flow + trend).** *Source:* `School.createdAt`. *Predicate:* all `School` rows with `createdAt` in `[from, to)`, reported as `created` (all rows) and `stillPresent` (`deletedAt IS NULL`). *Date/zone:* `createdAt` in platform zone. *Dedup:* none needed (one row per school). *Limitations:* `created` includes registrations later released as never-confirmed; platform-created schools are included (their `status` starts `active`). *Acceptance:* two schools created 2026-11-30 23:30 UTC and 2026-12-01 00:30 UTC in zone `Africa/Lagos` (UTC+1) both fall in **December** local time. *Confidence:* High for counts, Medium for interpretation.

**P-4 Verification pipeline (snapshot only).** *Source:* `School.verificationStatus` (`unverified, under_review, verified, rejected`), `deletedAt IS NULL`. *Limitations:* **no transition history**: `verifiedAt` is cleared on rejection, and `under_review`/`rejected` carry no timestamp (section 3.1), and platform-created schools are `verified` at birth. **Conversion rate and time-to-verify are Deferred** until an event source exists (a dedicated status-history table would be a schema change and is out of scope here). *Acceptance:* snapshot counts sum to P-1. *Confidence:* High (snapshot); conversion: not available.

**P-5 User identities (snapshot + flow).** *Source:* `User`. *Snapshot:* `total`, split by `isEmailVerified` and `isActive`; `platformMembers = PlatformMember.status = active` (reported separately, not subtracted: overlap with school users is not defined); `linkedToSchool` = distinct `UserSchool.userId` whose school has `deletedAt IS NULL`. *Flow:* `User.createdAt` in `[from, to)` ("new identities"). *Limitations:* identities are global, so a person in three schools is **one** identity; unverified self-registrations exist for up to `unconfirmedRegistrationHours` (72) before deletion, so recent counts can fall; **this metric says nothing about students, staff or guardians** (see T-3). *Acceptance:* one user linked to two schools counts once in `total` and once in `linkedToSchool`. *Confidence:* High.

**P-6 Plan and subscription distribution (snapshot).** *Source:* `Subscription` joined to `School` and `Plan`. *Predicate:* `status IN (trialing, active, past_due)` **and** `School.deletedAt IS NULL`, **one row per school** (the latest live row: `ORDER BY createdAt DESC LIMIT 1` per school, as `findActiveBySchoolId` does). *Output:* count of schools by `planId`/plan name (Free included) and by `status`. *Limitations:* the schema has **no unique constraint for one live subscription per school** (only `@@index([schoolId, status])`), so counting rows could double count; the existing `getPlanDistribution` and `getBillingStats` count rows and do not join `School.deletedAt`, so they **include released schools** (section 3.1: release leaves the subscription). Statuses `trialing`, `suspended`, `expired`, `cancelled` are never written (3.3), so only `active` and `past_due` will be populated. *Acceptance:* a released school with a live Free subscription is excluded; a school with two live rows counts once. *Confidence:* High after the join and dedup.

**P-7 Trials: Not available.** `trialing` is never written and `defaultTrialDays` is never read (3.3). Return `{ available: false, reason: "not_supported" }`; do not show a zero as if trials were measured.

**P-8 Subscription lifecycle trend, lapses, cancellations: Deferred.** Only the current subscription row exists (3.3). `cancelledAt` is never cleared on re-subscription and `lapsedPlanId` is current-state. Audit actions (`subscription.lapsed_to_free`, `subscription.moved_to_free`) could feed a flow but audit completeness and retention are **[Unavailable]** (3.1). Snapshot-only items that are defensible: **`pastDue` school count** (P-6 by status). *Confidence for trends:* Low.

**P-9 Subscription cash collected (flow).** *Name:* `cashCollectedKobo` (do **not** call it revenue or MRR). *Authoritative amount:* `SubscriptionInvoice.amountPaidKobo`, summed **from the invoice table alone, once per invoice**, for invoices with `status = paid`, `totalKobo > 0` and `paidAt` in the period. `PaymentAttempt` and `CapturedPaymentException` **never contribute to, or change, this amount**; attempts are used only for the method split (next paragraph). *Why the invoice and not the attempts* **[Verified]**: `amountPaidKobo` is written in exactly one place, `applyInvoice` (`billing-engine.service.ts:400–403`), always as `totalKobo` (no partial payment exists, and no code path updates `totalKobo` after issue); whereas nothing in the schema ties the applying attempt to its invoice (`PaymentAttempt.invoiceId` is a plain foreign key, `public.prisma:633–655`; there is no "applied by" column and no constraint of one `success` attempt per invoice), so an invoice can carry several `success` attempts (the applying one plus later duplicates) and the sum of attempts is not, in general, the invoice total. *Date basis:* `paidAt` (confirmation time in our system, written only by `applyInvoice`), bucketed in the platform zone. *Basis:* **cash, gross; refunds and reversals are not modelled** (3.4), so the label must say "gross of any provider refunds, which are not recorded". Zero-value complimentary invoices are excluded by `totalKobo > 0`. *Release/deletion:* included (cash was received). *Limitations:* manual payments are dated by staff confirmation, not by the bank transfer; gateway fees and settlement timing are not in the data; the existing `revenueTrend[].mrrKobo` and `collectedThisMonthKobo` use **UTC** months and a misleading field name, so figures differ near month boundaries; the figure is invoice cash and is **not** a reconciliation to provider receipts. *Acceptance:* invoice paid 2026-11-30 23:30 UTC with zone `Africa/Lagos` counts in December; the fixtures F1–F10 and invariants R1–R5 below. *Confidence:* Medium-High for the cash total (cash only); method split is best-effort and always reports what it could not attribute; **cannot be reconciled to a journal** (below).

**P-9 method attribution (a split of the total, never a source of it).** For each invoice counted above, the *candidate attempts* are that invoice's `PaymentAttempt` rows with `status = success` **and no `CapturedPaymentException` row for the attempt** (`CapturedPaymentException.attemptId` is unique, so a duplicate or otherwise unapplied capture is recognisable by its exception row). Every counted invoice falls into **exactly one** bucket:

| Candidates for the invoice | Bucket the invoice's `amountPaidKobo` goes to |
| --- | --- |
| Exactly one, and its `amountKobo` equals the invoice `amountPaidKobo` | `checkoutKobo`, `savedCardKobo` or `manualKobo` according to that attempt's `method` |
| Exactly one, but its `amountKobo` differs from the invoice `amountPaidKobo` | `unattributedKobo`, reason `attempt_amount_differs` |
| None | `unattributedKobo`, reason `no_qualifying_attempt` |
| Two or more | `unattributedKobo`, reason `multiple_qualifying_attempts`. **No tie-break by earliest `completedAt` is applied and no attempt is chosen.** |

The response carries `byMethod { checkout, savedCard, manual }` and `unattributed { amountKobo, invoiceCount, byReason }` as ordinary fields, so ambiguity and missing attribution are visible, never silently folded into a method. Implementation note: attribution is computed per invoice (a count and, when the count is one, the method) and never by joining attempts onto the amount, so a join cannot multiply the total.

*Expectation for rows written by the billing engine* **[Verified by code reading; not enforced by the database]**: gateway and saved-card payments are applied by `applyPaid` (`billing-engine.service.ts:259–317`) under the subscription-then-invoice lock; the first `success` applies the invoice, and any later `success` on an already-paid invoice is recorded as a `duplicate_payment` exception in the same transaction (281–284); `paid_on_void`, `superseded`, `coupon_exhausted` and `amount_mismatch` also write their exception in the same transaction (the mismatch attempt is marked `failed`). A manual payment creates its single `manual` `success` attempt in the same transaction as `applyInvoice` (`markPaidManually`, 333–348). So an engine-written paid invoice has exactly one candidate. This is why the split is expected to be complete for engine data, and why it is still reported as best-effort: invoices written before the billing engine, data repairs, or a deleted exception row would land in `unattributedKobo`, and the production share is **[Unavailable]**.

*Exceptions and `applied_manually`.* Exception amounts are captured money that was **not applied**; they are never added to P-9 (they stay in P-11). `applied_manually` is **only a status and a free-text note**: `PlatformPaymentExceptionsUseCase.resolve` (`platform-billing.usecases.ts:193–207`) updates the exception row and writes an audit entry; it creates no attempt and does not touch the invoice or `amountPaidKobo`. An exception marked `applied_manually` therefore changes P-9 **only if** staff separately mark the invoice paid with `markPaidManually`, which then counts that invoice once as a `manual` payment. Nothing links the two records, so P-9 and P-11 can describe the same underlying money and **must never be added together**.

**P-9 reconciliation invariants (what tests may assert).**

- **R1.** `cashCollectedKobo` equals the sum of `amountPaidKobo` over the counted invoices, computed by an independent query on the invoice table.
- **R2.** `checkoutKobo + savedCardKobo + manualKobo + unattributedKobo = cashCollectedKobo`, exactly, and the same for invoice counts. This holds by construction, because every counted invoice is in exactly one bucket.
- **R3.** `unattributed.byReason` sums to `unattributed.amountKobo`, and its invoice counts to `unattributed.invoiceCount`.
- **R4.** No exception amount is included: whether an invoice counts depends only on its `status`, `totalKobo`, `paidAt` and `amountPaidKobo`. Fixtures F3, F4 and F8 assert it.
- **R5.** On fixtures created only through `BillingEngine` paths (F1–F4 and F8–F10; the synthetic F5–F7 are excluded), `unattributedKobo = 0`. This is **not** asserted on data from any real environment: a non-zero `unattributedKobo` there is reported, not an error.

**Not asserted anywhere:** `cashCollectedKobo` equal to the sum of attempt amounts under any filter; `cashCollectedKobo` plus exception amounts equal to provider receipts; any link between an `applied_manually` exception and an invoice.

| Fixture | Setup (rows) | Expected P-9 result |
| --- | --- | --- |
| **F1** gateway payment | one `checkout` attempt, `success`; invoice paid | invoice total in `checkoutKobo` |
| **F2** retry | an earlier `failed` (or `abandoned`) attempt, then one `success` attempt | counted once; the failed attempt's amount is ignored; method of the `success` attempt |
| **F3** duplicate / multiple successes via the engine | applying `success` attempt, then a second `success` attempt for the paid invoice with a `duplicate_payment` exception row | invoice counted once; method of the attempt without an exception row; the duplicate's amount appears only in P-11 (R4) |
| **F4** exception followed by manual application, two variants | (a) `paid_on_void` or `amount_mismatch` exception resolved `applied_manually`, invoice left void or open; (b) after an `amount_mismatch` exception on an open invoice, staff call `markPaidManually` | (a) P-9 unchanged, the exception is a P-11 row only; (b) invoice counted once as `manualKobo` for its `totalKobo`; the `failed` mismatch attempt and its exception amount are not counted |
| **F5** paid invoice with no qualifying attempt *(synthetic: not producible through the engine)* | invoice `paid` with `amountPaidKobo > 0`, no attempt rows | counted in `cashCollectedKobo`; amount in `unattributedKobo`, reason `no_qualifying_attempt` |
| **F6** ambiguous attribution *(synthetic)* | paid invoice with two `success` attempts and no exception row on either | counted once; `unattributedKobo`, reason `multiple_qualifying_attempts`; neither method bucket changes |
| **F7** attempt amount differs *(synthetic)* | one `success` attempt whose `amountKobo` differs from the invoice `amountPaidKobo` | counted at the invoice amount; `unattributedKobo`, reason `attempt_amount_differs` |
| **F8** unapplied captures | `paid_on_void` (void invoice) and `superseded` (voided invoice) exceptions | neither counted in P-9; both in P-11 |
| **F9** manual and gateway, same amount | two invoices, one paid manually, one by gateway | both counted; correct method split |
| **F10** not cash | a zero-value complimentary invoice (no attempt), a void invoice, an `open` invoice | none counted |

**P-10 Billed value (flow).** *Name:* `billedKobo`. *Source:* `SubscriptionInvoice` with `issuedAt` in the period, `status IN (paid, open, uncollectible)`, `totalKobo > 0`; reported with `voidedKobo` (status `void`) and `uncollectibleKobo` separately. This is **invoice value, not revenue**. *Limitations:* invoices are re-issued when periods are extended (open renewal invoices are voided and recreated, `ExtendPeriodUseCase`), so billed and voided totals include churn of the invoice document itself. *Confidence:* Medium.

**P-11 Captured-payment exceptions.** *Source:* `CapturedPaymentException`. *Snapshot:* open count and open `amountKobo` (as the existing `summary`), by `kind`. *Flows:* `createdAt` in period by kind; `resolvedAt` in period by `resolution`. *Rules:* exception amounts are money captured but **not applied** to any invoice, so they are **never added to P-9 or P-10**; `refunded` is a staff attestation, not a ledger event, and no refund amount differs from `amountKobo`. *Acceptance:* a `paid_on_void` capture raises open count by 1 and leaves P-9 unchanged. *Confidence:* High (as recorded).

**P-12 MRR, ARR, churn, net revenue retention: Deferred.** The task forbids unverified definitions and the data cannot support them: plan history is current-state only, complimentary changes sit on paid plans at zero cost, coupons are ignored by `monthlyEquivalent`, no trial/expiry states exist, and there are no refunds. **The existing `GET /platform/subscriptions/stats` already returns `mrrKobo` and `arrKobo` (list-price based, includes released schools and complimentary subscriptions); R5.2 must not copy or relabel them.** Reconciling the two is a separate remediation (D13).

**Reconciliation to a journal or ledger: not possible.** No journal exists for subscription revenue (3.4). The internal controls are R1–R5 under P-9 (invoice total equals the sum of its method and unattributed buckets, exceptions excluded). **No control equates the invoice total to the sum of attempt amounts**, because the schema does not establish a one-to-one applying attempt (P-9). External controls (provider settlement reports) are **[Unavailable]**.

### 6.2 Tenant-derived metrics (per-school reads)

All T- metrics: run per school inside `TenantContext.run`, read-only; the response carries the coverage contract of section 7.3 and **a figure is a total only when coverage is complete** (otherwise `total` is `null` and an `observed` sub-total is shown).

**Population and coverage definitions (apply to T-1…T-4; echoed in every response).** The population is fixed once, from the public database, at the start of the request:

| Term | Definition |
|---|---|
| `candidateSchools` | `School` rows with `deletedAt IS NULL` **and** `status IN populationStatuses`. Default `populationStatuses = [active, suspended]` (D6). This is the **denominator**: every school the metric is meant to describe. |
| `excludedByPopulation` | Counts of non-deleted schools **outside** the population by definition, by reason (default: `pending`). Reported so the exclusion is visible; they never affect `complete`. |
| `eligibleSchools` | Candidates that can be queried: `schemaProvisionedAt IS NOT NULL` **and** `schemaName IS NOT NULL`. |
| `notProvisionedSchools` | `candidateSchools − eligibleSchools`. **In the population but unknowable**: their tenant figures are *unknown, not zero* (provisioning may be pending or failed). |
| `readSchools`, `unreadableSchools` | A partition of `eligibleSchools` after the run. |
| **Invariant** | `candidateSchools = readSchools + unreadableSchools + notProvisionedSchools`. |
| **`complete`** | **True only when `readSchools = candidateSchools`**, i.e. `unreadableSchools = 0` **and** `notProvisionedSchools = 0`. Never computed from `eligibleSchools`. |

*Alternative population (owner option, D6b): "provisioned schools only".* If the owner decides unprovisioned schools are intentionally outside the metric, the population is declared as such: `candidateSchools` then counts only provisioned schools, the unprovisioned ones move to `excludedByPopulation.notProvisioned`, and every response carries `population.scope = "provisioned_schools_only"` with the excluded count. `complete` then means "every provisioned school was read" and totals **must be presented as provisioned-school totals, never as all-school totals**. **Recommended default: the first definition** (unprovisioned candidates make `complete` false), because an in-scope school with unknown counts is exactly what `complete` must not hide. Acceptance examples for both are in 7.3.1.

A school that is released, suspended or deprovisioned **after** the population is fixed stays in `candidateSchools` and is counted as unreadable (reason `changed_during_request`), so the invariant always holds.

**T-1 Active students (snapshot).** *Source:* tenant `Student` with `ACTIVE_STUDENT_WHERE = { isActive: true, graduatedAt: null }` (`API/src/modules/students/domain/student-eligibility.ts`), the same rule as the plan limit and the school dashboard (a test pins that nothing else counts students). *Existing reader:* `SchoolTenantRepository.activeCounts` (`school-tenant.repository.ts:19–24`). *Aggregation:* sum of per-school counts. *Limitations:* a graduate stays `isActive` by design and is excluded; a student row is not a student account. *Acceptance:* per-school count equals the school's own `students.active` (R5.1) for the same instant. *Confidence:* High per school; platform total depends on coverage.

**T-2 Active staff (snapshot).** *Source:* tenant `Staff`. *Predicate to use:* `isActive = true AND deletedAt IS NULL`, the R5.1 rule (`API/src/modules/analytics/repositories/analytics-read.repository.impl.ts:71`). **Do not reuse `SchoolTenantRepository.activeCounts` staff count as is**: it filters `isActive` only (`school-tenant.repository.ts:21`). No writer of `Staff.deletedAt` was found in `modules/staff` (exit sets `isActive false`, `staff-status.usecases.ts:50`), so the two currently agree, but they are not the same rule. *Limitations:* every school has a founding admin staff row, so `staff` totals include at least one per provisioned school; the existing "school holds data" rule treats `staff > 1` as real data (`hasData`, `school-tenant.repository.ts:31–36`). *Confidence:* High per school.

**T-3 Memberships by persona (snapshot).** *Source:* tenant `Membership` (`status = active`, grouped by `persona`). *Aggregation:* sum across schools = **memberships, not people** (one person can hold memberships in several schools; `UserSchool` composite key shows this is expected). *Limitations:* founding-admin membership timestamps are database-side (3.2) so **membership creation flow is Deferred**; unreleased in R5.1 for the missing `users.view` decision. *Confidence:* Medium. *Deferred:* distinct people across schools (needs cross-tenant identity de-duplication, which moves personal identifiers into the platform process: not recommended in the initial release).

**T-4 Schools holding data (snapshot).** *Source:* the canonical predicate `hasData` (`students > 0 OR staff > 1 OR payments > 0`, `school-tenant.repository.ts:31–36`, already used to decide whether a school may be released). *Output:* among **read** schools, the count where the predicate is true (`observed`). The `total` (and any share of schools holding data) is returned **only when `complete` is true**, and its denominator is `candidateSchools`, never `eligibleSchools` or `readSchools`. An unprovisioned candidate is not counted as "holding no data": its value is unknown. *Why this and not "engagement":* it is the only adoption signal already defined and trusted in code. *Limitations:* a snapshot of existence, not activity; no time dimension. *Confidence:* High as defined.

**T-5 Adoption/activity/engagement: Deferred.** Candidate sources are insufficient: `User.lastLoginAt` is one overwritten value, `AuditService.logLogin` has no callers, `AuditLog` retention and completeness are unverified (3.1–3.2), and school-local activity (attendance, payments) would need per-school time zones and per-school queries not yet planned or measured. No score, index or "active school" definition is proposed.

### 6.3 Cohort privacy

The cohort unit is a **school**, not a person; metrics are counts and sums with no personal fields. Platform staff can already list individual schools through `/platform/schools`, so suppression does **not** add protection against them, but it matters if the response is later shared more widely. **Proposal:** initial release returns **no per-school rows**, only platform-wide totals and one-dimensional breakdowns (status, plan, persona, method); any combination of two dimensions that could isolate fewer than **5** schools should be suppressed or merged ("other"). The threshold is an owner decision (D11).

---

## 7. API and response proposal

All of this is a **[Proposal]**. Nothing is implemented; `/platform/analytics/*` does not exist (`docs/backend/analytics-api-contract.md:86`).

### 7.1 Route grouping

The four Stage 4 routes are kept, regrouped so that **platform-owned (always complete) data and tenant-derived (possibly partial) data never share a section**, and so that the default call never fans out.

| Route | Contents | Source type | Permission |
|---|---|---|---|
| `GET /platform/analytics/overview` | P-1, P-2, P-5 headline, P-6 headline counts. No money. | platform-owned only; **never fans out** | `platform.analytics.view` |
| `GET /platform/analytics/schools` | P-2, P-3 (trend), P-4; **optional** `tenant` section: T-4 (and T-1/T-2 totals) | platform-owned + optional tenant-derived | `platform.analytics.view` |
| `GET /platform/analytics/users` | P-5 (identities); **optional** `tenant` section: T-1, T-2, T-3 | platform-owned + optional tenant-derived | `platform.analytics.view` |
| `GET /platform/analytics/subscriptions` | P-6, P-9, P-10, P-11; P-7/P-8/P-12 as explicit `available:false` | platform-owned only | `platform.analytics.view` **and** `platform.subscriptions.view` |

Tenant sections are returned **only when requested** with `include=tenant`; without it the field is `{ "available": false, "reason": "not_requested" }`. This keeps the cheap, complete path as the default and puts the cost behind an explicit choice (and, if desired, a separate rate limit).

### 7.2 Query parameters

`from`, `to` (platform-local `YYYY-MM-DD`, half-open), `granularity` (`day|week|month`, default `month`), `weekStart`, `include` (`tenant`). Snapshots ignore the period and say so. **Not accepted:** `schoolId`, any school filter, free text, pagination (aggregate-only), or any parameter that selects individual schools. Validate with the same zod style as `AnalyticsRangeQuery`; reject unknown keys.

### 7.3 Envelope, metadata and the partial-coverage contract

Uses the existing `sendSuccess` envelope (`API/src/shared/utils/api-response.ts`: `{ success, message, data }`), and mirrors the R5.1 metadata habit (`generatedAt` in the body plus `X-Analytics-Generated-At`, `X-Analytics-Time-Zone` headers, as in `analytics.controller.ts` export headers).

```jsonc
{
  "success": true,
  "message": "Platform analytics",
  "data": {
    "generatedAt": "2026-12-19T09:00:00.000Z",
    "period":   { "from": "2026-12-01", "to": "2027-01-01", "granularity": "month",
                  "timezone": "Africa/Lagos", "snapshotsIgnorePeriod": true },
    "platform": { /* platform-owned metrics: always complete */ },
    "tenant": {
      "available": true,
      "complete": false,                       // true only if readSchools == candidateSchools
      "population": { "statuses": ["active", "suspended"], "scope": "all_candidate_schools",
                      "excludedByPopulation": { "pending": 6 } },
      "coverage": {
        "candidateSchools": 124,               // denominator = read + unreadable + notProvisioned
        "eligibleSchools": 120,                // provisioned and queryable
        "readSchools": 117,
        "unreadableSchools": 3,
        "notProvisionedSchools": 4,            // in the population, tenant figures unknown (not zero)
        "unreadableByReason": { "timeout": 2, "pool_capacity": 1 }
      },
      "activeStudents": { "total": null, "observed": 41230, "complete": false },
      "activeStaff":    { "total": null, "observed": 5120,  "complete": false }
    }
  }
}
```

Rules of the contract:

1. **A tenant-derived `total` is non-null only when `complete` is true.** When incomplete, `total` is `null` and the partial sum is under `observed`, so a client cannot read an undercount as a total without ignoring an explicit `null`.
2. **`complete` is true only if `readSchools = candidateSchools`**, which requires `unreadableSchools = 0` **and** `notProvisionedSchools = 0` (definitions in 6.2). An unprovisioned school that is in the population makes the result incomplete: its counts are unknown, not zero, and it must never be silently dropped from the denominator. `notProvisionedSchools` are not *runtime failures* (nothing was attempted, so they have no `unreadableByReason`), but they do block completeness. Schools intentionally outside the population appear only under `population.excludedByPopulation` and never affect `complete`. The invariant `candidateSchools = readSchools + unreadableSchools + notProvisionedSchools` must hold in every response (tested).
3. **No failed-school identifiers in the response** (the issue asks for this default). Identifiers go only to server logs and the error reporter, as the sweep reports already do ("first 20, message truncated; no tenant data"). The R5.1 audit proposed `failedSchoolIds?` for platform admins (`analytics-architecture-audit.md:274`); exposing them needs the privacy review the issue asks for (D10).
4. `unreadableByReason` uses a closed vocabulary: `timeout`, `pool_capacity` (`TenantPoolCapacityError`), `schema_error` (missing relation/column: lagging migration), `connection_error`, `changed_during_request` (released/deprovisioned after the population was fixed), `unknown`. Reasons are counts only.
5. If at least one school was **eligible** and **every** eligible school was unreadable (`readSchools = 0`), return HTTP **503** `TENANT_AGGREGATION_UNAVAILABLE` with `Retry-After` instead of a 200 full of nulls. If candidates exist but **none is eligible** (all unprovisioned), nothing failed: return 200 with `complete: false`, `total: null`, `observed: 0`. If `candidateSchools = 0`, return 200 with `complete: true` and zero totals (an empty population). Otherwise always 200 with the contract above. Never a silent zero.
6. Platform-owned sections never carry `complete`; they are complete by construction (single public-database read). If the public database fails the request fails normally.
7. The `population` block (statuses, scope, `excludedByPopulation`) and the full `coverage` block are returned with **every** tenant-derived section, so a total can never be read without its denominator.
8. Money fields are kobo strings; every money metric states its basis in the field name (`cashCollectedKobo`, `billedKobo`), and the response includes `basis: { cashCollected: "cash_gross_refunds_not_modelled", billed: "invoice_value", methodSplit: "per_invoice_best_effort_unattributed_reported" }` so the label cannot be dropped by a UI.
9. `Cache-Control: no-store` for the first release (no server cache is proposed; see 8.4).

### 7.3.1 Acceptance examples: tenant coverage and completeness

Population A (default) unless stated. `cand` = `candidateSchools`, `elig` = eligible, `read`, `unr` = unreadable, `notprov` = not provisioned. Examples 1–11 become tests in S2/S5.

| # | Fixture | cand / elig / read / unr / notprov | `complete` | `total` | HTTP |
|---|---|---|---|---|---|
| 1 | 120 active schools, all provisioned, all read; active students sum to 41 230 | 120 / 120 / 120 / 0 / 0 | **true** | 41 230 | 200 |
| 2 | **Review finding:** 120 provisioned schools read successfully **plus 4 active schools not provisioned** | 124 / 120 / 120 / 0 / **4** | **false** | `null`; `observed` 41 230 | 200 |
| 3 | Same data as 2 under **Population B** (owner declared "provisioned schools only") | 120 / 120 / 120 / 0 / 0, `excludedByPopulation.notProvisioned = 4`, `population.scope = "provisioned_schools_only"` | true (for that scope) | 41 230, labelled provisioned-only | 200 |
| 4 | 120 provisioned, 3 time out | 120 / 120 / 117 / 3 / 0 | false | `null`; `observed` | 200 |
| 5 | 120 active + 6 `pending` schools; all active read | 120 / 120 / 120 / 0 / 0, `excludedByPopulation.pending = 6` | true | sum | 200 |
| 6 | No school in the population (empty platform, or all `pending`) | 0 / 0 / 0 / 0 / 0 | true (empty population) | 0 | 200 |
| 7 | 4 active schools, none provisioned | 4 / 0 / 0 / 0 / 4 | false | `null`; `observed` 0 | **200** (nothing failed) |
| 8 | 120 provisioned, every one unreadable | 120 / 120 / 0 / 120 / 0 | false | none (no body figures) | **503** `TENANT_AGGREGATION_UNAVAILABLE` |
| 9 | School released after the population was fixed | stays in `cand`; counted in `unr` (reason `changed_during_request`) | false | `null` | 200 |
| 10 | T-4 on the fixture of example 2: 90 of the 120 read schools hold data | 124 / 120 / 120 / 0 / 4 | false | `null`; `observed` 90; **no share/percentage** is returned | 200 |
| 11 | Property test over generated mixes | `cand = read + unr + notprov` always; `complete == (read == cand)` always | n/a | n/a | n/a |

Cross-check (no fan-out needed): `candidateSchools` must equal `P-2.active + P-2.suspended` for the same instant under the default population; a mismatch is a test failure.

### 7.4 Platform-owned versus tenant-derived, in one table

| Metric | Class | Can be partial? | Needs fan-out? |
|---|---|---|---|
| P-1 … P-6, P-9 … P-11 | platform-owned | no | no |
| P-7, P-8, P-12 | not available / deferred | n/a | n/a |
| T-1 … T-4 | tenant-derived | **yes** | yes |
| T-5, distinct people | deferred | n/a | n/a |

---

## 8. Security, privacy, performance and operational design

### 8.1 Tenant isolation and leakage prevention **[Proposal on verified mechanisms]**

- Tenant reads only through `TenantContext.run` with a `{ id, schemaName }` read from `School` rows, never from request input; the route accepts no school identifier (7.2). Reuse the `SchoolTenantRepository.within` pattern (`school-tenant.repository.ts:15–17`).
- **Because all schemas share one database role** (`DATABASE_CONNECTIONS.md` §6), isolation is by `search_path` only. Rules: no hand-written schema-qualified SQL, no raw SQL that interpolates a schema name, results reduced to numbers **inside** the per-school callback so no row or identifier outlives it, and the aggregator output type contains only numbers and enums (a compile-time guard against returning rows).
- Run each per-school read in a **read-only transaction** (`SET TRANSACTION READ ONLY`) **[Proposal; needs verification that the managed adapter's transaction path supports it]**, so analytics cannot write even by mistake.
- Schema names validated with the existing `^[a-z][a-z0-9_]*$` rule before use (the pattern in `run-school-lifecycle.usecase.ts:23`).
- Cross-tenant dedup of people is **not** performed (T-6 deferred) so no personal identifiers cross tenant boundaries.
- Tests: a two-school fixture proves counts are per-school and sum correctly; a school whose callback throws never leaks another school's number into its slot; the response contains no school id, name, email or person field (a JSON-key allow-list assertion).

### 8.2 Bounded concurrency and per-school timeout **[Proposal]**

- Concurrency gate **K ≤ floor(maxTenantPools / 2)** and strictly below the pool bound (the sweep uses the same rule, `sweep-settings.ts`: default 4, ceiling `floor(maxTenantPools/2)`). On the API process (`maxTenantPools 10`) that is at most 5, and the first release should start lower (e.g. 2–3) because the same pools serve live school traffic. These are **starting values, not measured optima**.
- **Backpressure:** before starting a school, read `getDatabasePoolMetrics().tenant` (`capacityWaiters`, `connections.waiting`); if squeezed, wait briefly, then reduce to one at a time (the logic in `sweep-pressure.ts`/`school-sweep.ts` `beforeDispatch`). If the aggregator is built from scratch (option 4.6a), copy these rules with tests; if the sweep code is brought over (4.6b), reuse it.
- **Per-school timeout (new capability).** None exists (4.4). Two layers: a request **deadline** (e.g. a fixed budget for the whole fan-out after which remaining schools are marked `timeout` and not started) and a **database-side statement timeout** for each school's reads (`SET LOCAL statement_timeout` inside the per-school transaction) so a slow query is actually cancelled, not merely abandoned. The second needs verification against the managed adapter before it is relied on **[Assumption]**. Without it, a "timeout" implemented by `Promise.race` would leave the query running and holding a connection, which is worse than waiting.
- **No retry within a request.** A failed school is counted and the response says so (consistent with the R5.1 policy).
- Order of schools: stable (by `School.id`), so repeated calls under identical conditions give comparable coverage.
- A global `AbortSignal` is not available in the pool layer; the deadline therefore stops **starting** schools, it cannot stop a running one (hence the statement timeout).

### 8.3 Failure policy

| Condition | Treatment |
|---|---|
| In-population school not provisioned (`schemaProvisionedAt` or `schemaName` null) | Not queried and not a runtime failure, but counted in `notProvisionedSchools`; **makes `complete` false** (population A) |
| School outside the declared population (e.g. `pending`) | `excludedByPopulation`; never affects `complete` |
| `TenantPoolCapacityError` / acquisition timeout | `unreadable`, reason `pool_capacity` |
| Statement timeout or deadline reached | `unreadable`, reason `timeout` |
| Missing relation/column (lagging tenant migration) | `unreadable`, reason `schema_error` |
| School suspended | In the default population (D6); status reported in P-2 |
| School released/deprovisioned after the population was fixed | Stays a candidate; `unreadable`, reason `changed_during_request` |
| Eligible schools exist and all failed | HTTP 503, no partial body |
| Candidates exist but none eligible | 200, `complete: false`, `total: null` |

### 8.4 Synchronous fan-out versus a read model **[Thresholds decided by the owner (D15); measurement pending]**

- **Viable now with caveats:** platform-owned metrics (no fan-out). They need no design risk beyond indexes on `School.createdAt` (none exists today: indexes are `status`, `(status, activatedAt)`, `deletedAt`) and on `SubscriptionInvoice.paidAt`/`issuedAt` (existing invoice indexes are `(schoolId, createdAt)`, `(subscriptionId, status)`, `(status, dueDate)`, `(status, nextAttemptAt)`). Whether sequential scans are acceptable at current row counts is **[Unavailable]**: no row counts or `EXPLAIN` exist for these queries. **Adding indexes is a schema change and out of scope here**; it is a recorded dependency (S3 below).
- **Synchronous tenant fan-out is acceptable only if measurement says so.** The pass criteria are **decided (D15, Issue #130 comment 7864641105)** and are stated below. Evidence today: 40 sandbox schools, sweep-style work, no API contention (4.5). The gate to pass before enabling `include=tenant` in production: measure, in a production-like environment with representative schema count and concurrent school traffic, **p95 and max end-to-end latency**, **peak `capacityWaiters`**, **peak `connections.active` against `worstCase`**, **school-user error rate during the fan-out**, and **behaviour with one stuck school**.
  - **D15 acceptance thresholds (owner-approved; initial acceptance thresholds, not claims about current capacity).** Synchronous fan-out is acceptable only if a **representative, repeatable load test at the agreed target population** shows **all** of the following:
    1. **p95 response latency ≤ 3 seconds and p99 ≤ 5 seconds** for the analytics aggregation path.
    2. **No request exceeds the configured hard deadline.**
    3. **`capacityWaiters` remains 0 at steady state and does not grow over the run.**
    4. **Aggregator-attributable school-request error-rate increase ≤ 0.1 percentage points versus the control run.**
    5. **Coverage and timeout semantics remain correct under saturation** (7.3 and 8.3: partial results, `total: null` when incomplete, no mislabelled completeness).
  - **Required reporting with the result:** the tested school count, tenant database row sizes, concurrency, pool settings, hardware/runtime, and confidence limits.
  - **If the test cannot meet the thresholds:** do not ship synchronous tenant metrics; propose the S6 aggregate/read-model design for a separate review (next bullet).
  - **Still not set by this report:** the "agreed target population" (the school count to test at) has no measured anchor because SchoolOS is pre-production and no representative dataset exists (11.4, RK-21); it is an owner-chosen planning figure that must be agreed with the owner before the S2 harness is run, and test data must be labelled synthetic. The thresholds are validated by the S2 measurement harness before S5 is eligible; nothing in this report has been measured against them.
- **If it fails the gate:** a refreshed aggregate. Options for the owner: (1) a sweep (the `refactor/modules` framework suits this: checkpointed, bounded, retry-safe) writes per-school counts into a new platform-owned table, and the endpoint reads it with `asOf` and an explicit staleness field; (2) a pre-computed snapshot per period. Both need a **schema change and a new job**, so they are separate, separately approved work and not part of this task. The response contract (7.3) already has room for `asOf` per metric.
- **Cache/freshness:** no cache is proposed for the first release. A cache is only justified by measured load and a stated tolerance for staleness; neither exists.

### 8.5 Observability, audit and abuse controls

- **Metrics/logging [Proposal]:** log per request `generatedAt`, duration, candidate/eligible/read/unreadable/not-provisioned counts and reasons, peak concurrency, pressure waits, and the failing school ids **to the server log/Sentry only**. Counters from `getDatabasePoolMetrics()` are already exposed on the health endpoint (aggregate).
- **Audit [Owner-decided (D8); not implemented]:** reads are not audited by default today. Because these endpoints expose business-sensitive aggregates (especially revenue), recommended: one audit event per **tenant fan-out** or **revenue** request (`platform.analytics_viewed`, with route, period, `include`, outcome, no data), not per page view. The audit service swallows failures outside transactions (3.1), so this event is best-effort by construction.
- **Abuse control:** the fan-out route should be rate limited more tightly than ordinary platform routes and single-flighted per process (a second concurrent identical request waits for or shares the first) so repeated clicks cannot multiply load. `rate-limit.middleware.ts` differs between branches and was **not analysed** here.
- **Exports, scheduled reports, alerting and notifications are out of scope** and none is proposed.

### 8.6 Risk register

| ID | Risk | Evidence | Severity | Mitigation / decision |
|---|---|---|---|---|
| RK-01 | Fan-out starves school traffic (shared pool bound) | 4.1–4.2 | High | Gate < pool bound, backpressure, low initial K; measurement gate (8.4) |
| RK-02 | A slow query cannot be cancelled | 4.4 (no statement timeout) | High | DB-side statement timeout, verified before use (8.2); D14 |
| RK-03 | Partial total mistaken for complete | `platform-overview.usecase.ts:39–44` has no flag | High | Contract 7.3 (`total: null` when incomplete) + tests |
| RK-04 | Cross-tenant read by mis-qualified SQL | `DATABASE_CONNECTIONS.md` §6 | High | 8.1 rules, numbers-only return type, tests |
| RK-05 | `grantsAll` platform roles auto-receive the key | 5.3; 11.3 (pre-deployment gate; first-deployment inventory not yet taken) | High | Pre-deployment gate (D3): inventory the platform roles/members of the first-deployment environment before registering or syncing; no automatic grants; owner approves the access impact first |
| RK-06 | Stage 4 rows rely on states never written (`trialing`, `expired`, `suspended`) | 3.3 | High (wrong metrics) | P-7/P-8 marked not available |
| RK-07 | "Revenue" figures misread (cash vs billed; no refunds; no ledger) | 3.4 | High | Names and `basis` field (7.3); D4 |
| RK-08 | Existing plan/MRR stats include released schools and list prices | 3.3, P-6, P-12 | Medium | Join `deletedAt`; do not reuse; D13 |
| RK-09 | Reporting timezone stored but unused and not in the settings API; existing stats use UTC | 3.5 | Medium | Read, fall back, echo `timezone`; D5 |
| RK-10 | School/verification history absent or incomplete | 3.1 | Medium | Snapshots only; history deferred |
| RK-11 | Tenant schema skew breaks a count | 4.5 | Medium | Stable columns, `schema_error` reason |
| RK-12 | Integration baseline: sweep code only on `refactor/modules` | 2, 4.6 | Medium | D9 |
| RK-13 | Founding-membership timestamp and unreleased accounts decision | 3.2, `analytics-metrics.md:87` | Medium | Membership creation flow deferred; D12 |
| RK-14 | Platform-created schools skew verification and registration | 3.1 | Low | Snapshot only; flag in docs; D16 |
| RK-15 | Missing indexes for platform-owned queries | 8.4 | Medium | Measure; schema change is a separate approved slice |
| RK-16 | Latency grows with school count; no representative school population exists yet (pre-production) | 4.5; 11.4 (baseline pending) | Medium | Default-off tenant section; measurement gate; the pre-launch capacity baseline and D15 load test on labelled representative data are pre-launch readiness steps |
| RK-17 | Audit noise / missed audit | 8.5 | Low | Per-fan-out/revenue event only; D8 |
| RK-18 | Existing `0`-looking values for unsupported metrics mislead | P-7 | Medium | `available:false` with reason, never zero |
| RK-19 | R5.1 verification still pending (PR #127) | header | Medium | Do not cite R5.1 as release-verified; R5.2 reuses its conventions only |
| RK-20 | Rollout permission impact unassessed: platform roles/members of the first-deployment environment have not been inventoried (no live users exist yet) | 5.3; 11.3 | High | Pre-deployment inventory (11.5) and explicit owner approval of the effective access impact before any registration, sync, grant or rollout |
| RK-21 | No representative dataset: SchoolOS has never been deployed, so there are no production volumes, and no representative non-production dataset was inspected; platform-query cost (RK-15) and the D15 test population cannot be sized | 11.4 | Medium | Pre-launch capacity baseline on approved representative data, synthetic data labelled as such; no estimates; until then no capacity, index or latency statement is made |

---

## 9. Implementation slices

All **[Proposal]**. Nothing here is started, no implementation issue is created by this report, and R5.2.1 must not begin until the owner has reviewed and approved this document. Each slice is one PR into `analytics-module` from a short-lived branch based on the then-current `analytics-module` HEAD, reviewed and merged before the next that depends on it, following the R5.1 integration plan (PR #109).

### 9.1 Dependency order

```
S0 owner decisions & baseline ──┬─► S1 authorization foundation ──┬─► S3 platform-owned school/user metrics
                                │                                 ├─► S4 subscription & revenue
                                └─► S2 tenant aggregation foundation ─► S5 tenant-derived metrics ◄─ S3 (response sections)
                                                                         ▲
                                              measurement gate (8.4) ────┘            S6 read model (only if the gate fails)
```

### 9.2 Slices

**S0 — Decisions and evidence (no code).** Resolve D1–D16 (9.3); take the integration-baseline decision (4.6); complete the D3 pre-deployment inventory gate (5.3, 11.3) and the pre-launch capacity baseline for `School`, `SubscriptionInvoice`, `AuditLog` (11.4), both now reframed as pre-deployment/pre-launch steps because SchoolOS has never been deployed. *Done when:* the owner has answered the decisions in writing on Issue #130 or the review. **Status (2026-12-19):** the owner recorded D1–D16 on Issue #130 (comment 7864641105) and clarified that SchoolOS is pre-production (comment 7865715321). The production role/member inventory and production row counts are **not applicable** (nothing has been deployed). D3 is a **pre-deployment authorization gate** and the data-volume baseline is a **pending pre-launch capacity baseline** (section 11). S1 may not register or sync the key in the first-deployment environment until the D3 gate is passed. This record authorizes no implementation.

**S1 — Platform authorization foundation (R5.2.1).** Register `platform.analytics.view` (5.2); mount `/platform/analytics`; ship **only** `GET /platform/analytics/capabilities` (timezone read from `PlatformSettings.defaultTimezone` with fallback (D5; the settings API does not expose it); availability map with reasons such as `not_supported`, `deferred`, `not_requested`); update docs (`analytics-api-contract.md`, `analytics-entitlements.md`, `analytics-metrics.md`) and the two absence-guard tests (5.4). *Depends on:* S0 (D1–D3). *Acceptance:* every test in 5.4 passes; `sync:registries` dry-run lists exactly one new `PermissionDefinition` and no role-template change; a school-realm session receives 403 for the new route; **no metric data is returned**. *Excluded:* any metric, any grant, any role template.

**S2 — Tenant aggregation foundation (R5.2.2).** `TenantAggregator` per 8.1–8.3: gate, backpressure, deadline, statement timeout (if verified), read-only transaction, coverage accounting with the closed reason vocabulary, numbers-only result type, structured logging. Plus an **evidence harness** (a script, not an endpoint) that runs the aggregator against N generated schemas. *Depends on:* S0 (D9, D14). *Acceptance (tests):* unit tests with fake tenant sources (all succeed; some fail; one stuck; all fail); DB tests with at least three schemas including one with a missing table and one slow (`pg_sleep`) school; `peakConcurrent ≤ K`; the coverage invariant and `complete` rule of 6.2 hold for every example in 7.3.1 (including examples 2, 3, 7 and 11); pool pressure triggers the one-at-a-time fallback; the result type cannot carry a row; the same school set always iterates in id order; no school id in any returned object. *Output:* the first real measurements (not capacity claims) to feed the gate.

**S3 — Platform-owned school and user metrics (R5.2.3).** P-1…P-5 on `/overview`, `/schools` (platform section) and `/users` (identities section); the period/timezone machinery. *Depends on:* S1. *Acceptance:* the examples in 6.1 as DB tests (including the UTC/Lagos boundary case and the released-school exclusion); responses contain no `tenant` data; every figure equals an independent SQL count in the test; if indexes prove necessary, they are a **separate, separately approved schema PR**.

**S4 — Subscription and revenue metrics (R5.2.4).** P-6, P-9, P-10, P-11, with P-7/P-8/P-12 returned as `available:false`; requires both permissions. *Depends on:* S1, and decisions D4, D5, D13. *Acceptance:* fixtures covering a paid gateway invoice, a manual payment, a zero-value complimentary invoice, a void invoice, a duplicate payment (exception, not revenue), a released school with a live Free subscription (excluded from P-6), a school with two live rows (counted once); the P-9 fixtures F1–F10 (6.1), which include retry and multiple successful attempts (F2, F3), an exception followed by manual application (F4), and a paid invoice without a qualifying attempt (F5); invariants R1–R5 of P-9, in particular `cashCollectedKobo` equals the sum of invoice `amountPaidKobo`, the method buckets plus `unattributedKobo` equal `cashCollectedKobo`, and exception amounts are never included; **no test asserts that `cashCollectedKobo` equals the sum of attempt amounts**; field names carry the basis; a UI-facing `basis` object is present; no `mrr`, `arr`, `churn` key exists anywhere in the response (a key-deny test).

**S5 — Tenant-derived metrics (R5.2.5).** T-1…T-4 behind `include=tenant` on `/schools` and `/users`. *Depends on:* S2, S3, and a **passed measurement gate** (8.4). *Acceptance:* per-school values equal the corresponding R5.1 school analytics values for the same school and instant (students active, staff active with the R5.1 predicate); `total` is `null` whenever any candidate school is unreadable **or not provisioned** (7.3.1 examples 2 and 10); `candidateSchools` equals `P-2.active + P-2.suspended`; HTTP 503 when none are readable; no per-school rows; contention test shows school-side requests are not failing under the aggregator's configured K.

**S6 — Aggregate/read model (only if the gate fails).** New platform-owned table and a refresh job (the `refactor/modules` sweep framework is the natural executor, subject to D9); response adds `asOf`. Requires its own design review, schema change and approval. **Not designed here.**

**Deferred (no slice):** P-4 conversion and time-to-verify, P-8 lifecycle trends and churn, P-12 MRR/ARR/NRR, T-5 engagement, T-6 distinct people across schools, membership creation flow, any export or scheduled report.

### 9.3 Consolidated owner decisions

> **Status note.** The owner recorded D1–D16 on Issue #130 (comment 7864641105). The "Recommendation" column below is this report's original recommendation, retained for traceability, except **D15**, whose row now states the owner-approved thresholds exactly. For the current status of the authorization decisions see 5.5. The recorded owner decisions govern wherever this table differs from them. Recording a decision does not authorize implementation, registration or grants.

| ID | Decision | Recommendation |
|---|---|---|
| D1 | Key name, scope, sensitivity of `platform.analytics.view` | `ALL`, STAFF only; sensitivity per owner |
| D2 | How revenue is gated | additionally require `platform.subscriptions.view` |
| D3 | `grantsAll` platform roles in the first-deployment environment before registration | pre-deployment inventory first; no automatic grants; owner approves the access impact |
| D4 | Revenue basis and refunds | cash, gross, named `cashCollectedKobo`; accrual and refund adjustments not defined |
| D5 | Reporting timezone and how it is sourced | platform zone from `PlatformSettings.defaultTimezone`, read directly with an `Africa/Lagos` fallback (not in the settings API today); echoed in every response |
| D6 | Tenant-metric population and treatment of unprovisioned schools | population = non-deleted `active` and `suspended` schools; unprovisioned members of the population make `complete` false (6.2). **D6b:** only if the owner explicitly wants a provisioned-only metric, declare it with `population.scope = "provisioned_schools_only"` and the excluded count (7.3.1 example 3) |
| D7 | Trials | hide (`available:false`) until trial creation exists |
| D8 | Audit of platform analytics reads | one event per tenant fan-out or revenue request |
| D9 | Integration baseline for sweep infrastructure | option (a) purpose-built aggregator (4.6) |
| D10 | Expose failed school ids | no (logs only) |
| D11 | Small-cohort suppression threshold | merge/suppress cells under 5 schools; no per-school rows |
| D12 | Login-accounts permission and founding-membership timestamp | keep membership-creation flow deferred |
| D13 | Remediate existing `/platform/subscriptions/stats` (released schools included, list-price MRR, `mrrKobo` naming on cash trend) | separate issue; do not copy |
| D14 | Statement-timeout mechanism | database-side, verified against the adapter before use |
| D15 | Pass criteria for synchronous fan-out | **Decided by the owner:** at the agreed target population, a representative, repeatable load test must show p95 ≤ 3 s and p99 ≤ 5 s for the aggregation path; no request over the configured hard deadline; `capacityWaiters` 0 at steady state and not growing; aggregator-attributable school-request error-rate increase ≤ 0.1 percentage points versus the control run; coverage/timeout semantics correct under saturation. Report school count, tenant DB row sizes, concurrency, pool settings, hardware/runtime and confidence limits. If not met, do not ship synchronous tenant metrics; propose S6 for separate review (8.4) |
| D16 | Platform-created schools in verification/registration figures | label limitation; snapshot only |

---

## 10. Evidence matrix

### 10.1 Verified facts (read in code; see the cited sections)

School and verification model, writers and lack of history (3.1); identities versus memberships (3.2); subscription statuses written and not written, trials never created, no history table (3.3); the single invoice-paying write path, exceptions, no refunds, no ledger (3.4); `defaultTimezone` unused (3.5); pool design, defaults, connection manifest (4.1–4.2); the request-path loop and the sweep framework including the absence of any per-school or per-query timeout (4.3–4.4); realm separation, `grantsAll` behaviour, absence of platform role templates in code (5.1); branch differences (2); R5.1 predicates for active staff and students (6.2); PR #127 is merged per the REST API.

### 10.2 Assumptions (labelled where used)

- A database-side `statement_timeout` can be set per school transaction through the managed adapter (8.2).
- `SET TRANSACTION READ ONLY` is supported by the adapter's transaction path (8.1).
- A paid invoice written by the billing engine has exactly one success attempt without an exception row (6.1 P-9). This is read from code, not enforced by the database. The design does not depend on it: attribution never picks among several candidates and never feeds the amount, so a violation moves money to `unattributedKobo` and cannot change `cashCollectedKobo`.
- The activation write for self-registered schools (pending to active) behaves as the audit action name `school.workspace_activated` suggests (3.1); not traced to a line.
- Sandbox load figures may be extrapolated qualitatively only (4.5); no capacity claim is made.

### 10.3 Unavailable evidence (not obtainable from the repository)

Data and row counts from any deployed or test environment (production is not applicable because SchoolOS has never been deployed; development/test and staging were not inspected or are unavailable: section 11); the number of schools now and projected; platform roles and members of the first-deployment environment (5.3; pending pre-deployment gate, 11.3); real `max_connections` and actual replica counts (4.2); audit completeness and retention; whether any environment applied the timezone-history migration; CI check results for the `analytics-module` head (the API returned no check runs); provider settlement data for revenue reconciliation; the share of paid invoices in any future environment that lack exactly one qualifying attempt (legacy or repaired rows; none exist yet); query plans for any platform query; behaviour of the pool under concurrent school traffic; the effect of `rate-limit.middleware.ts` differences between branches.

### 10.4 Commands and tests **not** run

Not run: `npm install`/`ci`, `tsc`, the unit and database-backed test suites (including `tenant-pool-manager.db.test.ts`), `prisma validate`/`generate`/`migrate`, `npm run check:db-budget` (neither default nor `-- --live`), `npm run load:sweep`, `EXPLAIN (ANALYZE)` on any query, HTTP-level verification, and any query against a real database. No runtime behaviour is claimed; all findings are from reading source and documentation at the SHAs in section 2.

### 10.5 What was run

`git fetch`/`git ls-remote` (SHA recording, twice), `git worktree add`, `grep`/`rg`-style searches, `diff -rq` between the two branch trees, file reads with line numbers, a small read-only script summarising `docs/backend/evidence/r0.6-sweep-load-test.json`, and read-only GitHub REST calls for Issue #130, PRs #109 and #127 (GitHub GraphQL is not reachable from this environment, so `gh pr list` was not used).

### 10.6 Scope check

The S0 evidence gate and its pre-production correction (section 11) are documentation only and change this one file only. The paragraph below describes the original report PR.

This PR adds one file, `docs/audit/analytics-r5.2-platform-preparation.md`. It changes no code, route, permission, role template, registry, entitlement, schema, migration, generated client, seed or test, does not register or grant `platform.analytics.view`, and does not touch R5.1 or PR #127.

---

## 11. S0 evidence gate (revised for a pre-production system)

> **Owner clarification (Issue #130, comment 7865715321): SchoolOS is pre-production and has never been deployed.** There is no production environment to inspect. The production platform role/member inventory and production row counts are therefore **not applicable: they do not exist yet**. They are not "inaccessible", and their absence is not an outstanding operator-access task. **No production query was run, and none is required for this document.** This section replaces the earlier framing of the S0 follow-up (comment 7864692659) that recorded them as unavailable evidence the owner or operator had not supplied.

**Scope.** Documentation and evidence only. This section changes no code, route, permission, role template, grant, schema, migration, seed or deployment, and starts no implementation slice. The owner decisions D1–D16 are recorded on Issue #130 (comment 7864641105) and are unchanged by this section; where this section differs from the earlier S0 wording, the clarification above governs.

### 11.1 Outcome

| S0 item | Result | Environment class |
|---|---|---|
| Production platform role/member inventory | **Not applicable.** Production has never existed. | Production |
| Production `School` / `SubscriptionInvoice` / `AuditLog` row counts | **Not applicable.** No production data exists. | Production |
| Development/test evidence | **None obtained.** No usable non-production database was available to this task and none was inspected (11.2). | Development/test |
| Staging evidence | **Unavailable.** No staging environment is known to exist or to be approved for read-only inspection. | Staging |
| D3 | Reframed as a **pre-deployment authorization gate** (11.3). | n/a |
| Data-volume baseline | Reframed as a **pre-launch capacity baseline**, **pending** (11.4). | n/a |
| Proposed inventory and count queries | Provided (11.5). Their syntax and logic were checked on a **throwaway local database with synthetic rows** (11.5); they have **never been run against any real, development, test, staging or production database**. | n/a |

No count, role assignment, member number or capacity statement in this report comes from a real or test environment. Nothing was estimated or invented, and this report makes no claim about live users, data volume or capacity.

### 11.2 Evidence by environment

| Environment | What this report contains | Limits |
|---|---|---|
| **Repository facts [Verified]** | Platform role/member models and enums, `grantsAll` behaviour, permission evaluation, `School` / `SubscriptionInvoice` / `AuditLog` model structure and soft-delete fields (sections 3, 5, 11.3, 11.4). All read from source at the SHAs in section 2. | Source reading only. No runtime behaviour is claimed. |
| **Development/test** | **No database was inspected.** Repository artifacts exist but are not evidence of any database's contents: `docker-compose.yml` defines a local Postgres 15 and Redis service (a definition only; it was not started and holds no data in the repository); `API/scripts/seed-test-data.ts` is a script that creates local test data, including one platform role named "Local Test Platform Admin" with `grantsAll: true`, one platform member and a test school (it was read, not run). The committed `docs/backend/evidence/r0.6-sweep-load-test.json` (generated 2026-12-13 on `refactor/modules`; 40 sandbox schools, 2 vCPU / 7.8 GB; used in 4.5) is **synthetic** sweep evidence, not a real school population and not a measurement of the proposed aggregator. | There is no environment label, schema or migration version, or capture time to report, because no database was inspected. The seed is **not** evidence of what will exist in the deployment environment. |
| **Staging** | None. | **Unavailable** unless an actual staging environment exists and the owner approves a read-only inspection of it. No such environment is named in the repository or on Issue #130. |
| **Production** | None. | **Not applicable.** SchoolOS has never been deployed. |

**How the access check was made (2026-12-19, about 09:39 UTC).** No database-related environment variable (names matching database, postgres, `PG*`, prisma, staging or prod) was set in the task environment. A `psql` client binary is installed but no connection target was configured, and **no connection to any database was attempted**. The GitHub token supplied for this work is a source-control credential, not a database credential, and was used only for GitHub REST calls and git operations. `docs/GO_LIVE_CHECKLIST.md` describes running migrations on "a copy of production data first (a staging database)"; that is an intention for a future deployment, not evidence that such a database exists. If no usable non-production database is available, this report says so plainly rather than substituting counts.

**Query verification database (2026-12-20).** To check the SQL in 11.5, this task created a throwaway PostgreSQL 16.15 instance on the task machine, built its schema from the repository migrations, loaded a handful of synthetic rows, and then stopped and deleted it. It is **not** a development, test or staging environment, it held no real or representative data, and nothing it returned is evidence about any population, volume or access impact (details and limits in 11.5). Production remains not applicable, staging remains unavailable, and no existing development/test database was inspected.

### 11.3 D3: pre-deployment authorization gate

D3 is **not** a request to inspect production. It is a gate that must be passed **before `platform.analytics.view` is registered or synced in the environment intended for first deployment**:

1. **Inventory, in that environment:** the actual platform roles, their active/inactive state, which roles have `grantsAll`, active and inactive role assignments, and the affected member counts by member status.
2. **Review the effective access impact**, including D2: revenue figures require **both** `platform.analytics.view` and `platform.subscriptions.view` (11.5, queries B and C).
3. **No automatic grants, permission registration, registry sync or rollout** until the owner has reviewed the inventory and explicitly approved the access impact. Any grant is a separate owner decision.

Repository role templates and local test seeds are **not** proof of what will exist in the deployment environment.

**Repository facts [Verified] that bear on the gate**

- Models (`API/prisma/public.prisma`): `PlatformRole` (`name` unique, `systemKey?`, `kind` enum `PlatformRoleKind { LOCKED, CUSTOM }`, `grantsAll`, `isActive`), `PlatformMember` (`userId` unique, `status` enum `MemberStatus { active, suspended, removed }`), `PlatformMemberRole` (`memberId`, `roleId`; composite key), `PlatformRolePermission` (`roleId`, `permissionKey`).
- Effect of `grantsAll`: `Access.can(key)` in `API/src/foundation/access.service.ts` returns true when the realm matches and the actor's role set is `grantsAll` or holds the key (the expression `this.grantsAll || this.permissions.has(key)`), evaluated against the live registry (section 5.3). A newly registered key is therefore held by every member of an applied `grantsAll` role, with no grant step.
- Platform effective access is resolved in `Access`'s `loadPlatform` (`API/src/foundation/access.service.ts`, about lines 220–240): the member must be `status = active`; roles with `isActive = false` are skipped; `grantsAll` is true if **any** applied role has it; explicit permissions are the union over applied roles; each platform permission is `ALL` scope. `PlatformRolePermission.permissionKey` references `PermissionDefinition.key`, so while `platform.analytics.view` is not synced into `PermissionDefinition` (it is declared in code since `4c34241`, and the sync is a separate step: see 11.7) no role can explicitly hold it. Not verified at runtime, and the code path does not show any other gate (for example the state of the linked `User`) that could further restrict a session.
- The only `grantsAll: true` platform role created in code is the local test seed (`API/scripts/seed-test-data.ts`, `ROLE_NAME = "Local Test Platform Admin"`, `grantsAll: true`, lines about 35 and 133–134). It is a local test artifact and says nothing about the first-deployment environment.

**Implication.** Before deployment there are no live users to affect. What the gate prevents is first-deployment surprise: registering the key in an environment whose broad `grantsAll` roles would receive analytics and revenue access without any grant. How many people that would be cannot be determined now, because the first-deployment environment's platform roles have not been inventoried. This report makes no claim that the eventual impact is small, nil or acceptable.

### 11.4 Pre-launch capacity baseline

The volume baseline is **pending** and is part of **pre-launch readiness**. There is no production population, and no representative non-production dataset was available or inspected. No estimate is offered.

| Model (table, platform database) | Baseline status | What to record when it is taken | Deleted / soft-deleted treatment |
|---|---|---|---|
| `School` | **Pending** | Environment; whether data is synthetic or real; schema/migration version; capture time; counts by `status`, soft-deletion and provisioning; the D6 candidate population (non-deleted `active` + `suspended`) and how many are unprovisioned | `deletedAt` is the soft-delete marker (`API/prisma/public.prisma`, index `@@index([deletedAt])`). Report total, non-deleted, and non-deleted by `status` (`pending`, `active`, `suspended`, `deactivated`) |
| `SubscriptionInvoice` | **Pending** | As above; counts by `status` and the `createdAt` range | No soft-delete field. Rows leave the "paid" population only through `status` (`open`, `paid`, `void`, `uncollectible`) |
| `AuditLog` | **Pending** | As above; exact count or planner estimate, and the `createdAt` range | No soft-delete field. A single table in the platform (public) database with an optional `schoolId`; the tenant schema defines no `AuditLog` model, so one table covers this baseline |

**Rules for the baseline**

- Use approved development or staging data **only where it is representative and available**.
- **Label synthetic or test data clearly** and never present it as a real school population.
- If no representative dataset exists, the baseline stays **pending**, and taking the baseline and running the load test are explicit pre-launch readiness steps. Do not substitute invented estimates.
- The D15 acceptance thresholds (8.4) are validated later by the S2 measurement harness. The "agreed target population" for that test is an owner-chosen planning figure, not a measured one. Until a representative dataset exists, platform-query cost (RK-15), index decisions and the D15 population remain unsized, and section 4.5's statement stands: no capacity claim is made.

### 11.5 Proposed pre-deployment inventory and baseline queries

These are **proposed operator queries**. They are **not results of any environment: none of them has been run against any real, development, test, staging or production database.** They are for the owner or whoever prepares the first-deployment environment, to run **only against an approved environment** (an approved non-production copy, or the first-deployment environment before launch) through an approved **read-only** path. Nothing here may be run against any environment without that approval. Everything requested is **aggregate-only**: no names, emails, user ids, member ids, school ids or row data. Each statement is run in a read-only transaction against the platform (public) database, with a statement timeout so a slow query cannot hold the database; if one times out, report that rather than retrying without a limit.

**Verification of the SQL (2026-12-20, syntax and logic only).** The SQL in this section was written from the Prisma models in 11.3 and 11.4 and then run **verbatim** against a throwaway local PostgreSQL 16.15 instance created for this check and deleted afterwards. Its schema was built by applying the 27 `migration.sql` files under `apps/api/prisma/migrations` at `analytics-module` `4c34241` (37 public tables). Queries A–F, and G added below, ran without error on the empty schema. They were then run on a few synthetic rows (4 roles, 6 members in the three member statuses, 4 schools, 2 invoices, 2 audit rows, and a paid-invoice/attempt/exception set for G), and the outputs matched the results worked out by hand from the inserted rows: A counted each role's members by status, B counted one member (a suspended member, a removed member and a member whose only `grantsAll` role was inactive were excluded), C counted two (an inactive role was excluded), D separated active, unprovisioned and soft-deleted schools, and G returned 1 / 2 / 1 for none / one / multiple qualifying attempts. **Limits:** this confirms table and column names, enum values, joins and filters against the real schema, and nothing else. The scratch database is not an environment of SchoolOS; it had no real data, no representative sizes, no planner statistics, no production roles or replicas, and it says nothing about run time, the effect of `statement_timeout` on a large table, counts, capacity or access impact. Table names are the Prisma model names because the models have no `@@map` (confirmed by the run); add a schema qualifier if the platform database does not use the default schema.

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';

-- A. D3: platform roles, grantsAll, and member counts by member status (role names only, no member identifiers)
SELECT r."name", r."kind", r."grantsAll", r."isActive",
       COUNT(m."id") FILTER (WHERE m."status" = 'active')    AS active_members,
       COUNT(m."id") FILTER (WHERE m."status" = 'suspended') AS suspended_members,
       COUNT(m."id") FILTER (WHERE m."status" = 'removed')   AS removed_members
FROM "PlatformRole" r
LEFT JOIN "PlatformMemberRole" mr ON mr."roleId" = r."id"
LEFT JOIN "PlatformMember" m      ON m."id" = mr."memberId"
GROUP BY r."id"
ORDER BY r."grantsAll" DESC, r."name";

-- B. D3, POTENTIAL grantsAll exposure count: distinct active members assigned to an active grantsAll role.
--    These members would hold ANY newly registered platform key at registration. This is a potential-exposure
--    count, not a confirmed count of people with effective revenue access.
SELECT COUNT(DISTINCT m."id") AS potential_exposure_active_members_via_active_grantsall_role
FROM "PlatformRole" r
JOIN "PlatformMemberRole" mr ON mr."roleId" = r."id"
JOIN "PlatformMember" m      ON m."id" = mr."memberId"
WHERE r."grantsAll" AND r."isActive" AND m."status" = 'active';

-- C. D2, EXISTING explicit subscription-permission inventory only: distinct active members who already hold
--    platform.subscriptions.view through an active role's explicit permission rows. This is NOT a count of
--    actual or new revenue-access holders: D2 also requires platform.analytics.view, which is not synced to any environment,
--    so nobody holds it explicitly today and this query does not test the combined condition.
SELECT COUNT(DISTINCT m."id") AS existing_explicit_subscriptions_view_holders_not_revenue_access
FROM "PlatformRolePermission" p
JOIN "PlatformRole" r        ON r."id" = p."roleId" AND r."isActive"
JOIN "PlatformMemberRole" mr ON mr."roleId" = r."id"
JOIN "PlatformMember" m      ON m."id" = mr."memberId" AND m."status" = 'active'
WHERE p."permissionKey" = 'platform.subscriptions.view';

-- D. Volume: School by status, soft-deletion and provisioning
SELECT "status",
       ("deletedAt" IS NOT NULL) AS soft_deleted,
       ("schemaProvisionedAt" IS NOT NULL AND "schemaName" IS NOT NULL) AS provisioned,
       COUNT(*) AS schools
FROM "School" GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;

-- E. Volume: SubscriptionInvoice by status, with created range
SELECT "status", COUNT(*) AS invoices, MIN("createdAt") AS first_created, MAX("createdAt") AS last_created
FROM "SubscriptionInvoice" GROUP BY 1 ORDER BY 1;

-- F. Volume: AuditLog. F1 is exact; F2 is a planner estimate and cheap. Run only on an approved non-production copy or on the
--    first-deployment environment before launch, as a read-only session.
SELECT COUNT(*) AS audit_rows, MIN("createdAt") AS first_created, MAX("createdAt") AS last_created FROM "AuditLog";
SELECT reltuples::bigint AS estimated_audit_rows FROM pg_class WHERE oid = to_regclass('"AuditLog"');
--    F2 returns -1 for a table that has never been analyzed (observed on the throwaway database; PostgreSQL 14 and later).
--    Report -1 as "no estimate available" and use F1 instead; it is not a row count.

-- G. P-9 attribution evidence (6.1): paid invoices with total > 0, by the number of qualifying attempts
--    (a success attempt with no CapturedPaymentException row). Counts only; no ids or amounts.
SELECT COUNT(*) FILTER (WHERE q.n = 0) AS paid_no_qualifying_attempt,
       COUNT(*) FILTER (WHERE q.n = 1) AS paid_one_qualifying_attempt,
       COUNT(*) FILTER (WHERE q.n > 1) AS paid_multiple_qualifying_attempts
FROM "SubscriptionInvoice" i
CROSS JOIN LATERAL (
  SELECT COUNT(*) AS n FROM "PaymentAttempt" a
  WHERE a."invoiceId" = i."id" AND a."status" = 'success'
    AND NOT EXISTS (SELECT 1 FROM "CapturedPaymentException" e WHERE e."attemptId" = a."id")) q
WHERE i."status" = 'paid' AND i."totalKobo" > 0;

COMMIT;
```

**What query G is for.** G is the measurement path for the open P-9 point listed in 10.3 (the share of paid invoices that lack exactly one qualifying attempt). In any pre-launch environment it describes that environment only, and where invoices were created through the billing engine the expected result is zero in the first and third columns (6.1).

**What queries B and C do and do not establish (D2).**

- **B** is the *potential `grantsAll` exposure count*. Its filters (active member, active role, `grantsAll`) mirror `loadPlatform`, so, if the code path in 11.3 is accurate, every member it counts would hold every newly registered platform key, including `platform.analytics.view` and the existing `platform.subscriptions.view`, on registration day with no grant.
- **C** is only the *existing explicit subscription-permission inventory*. It says who can already see subscription data by explicit role permission. It is **not** a count of actual or new revenue-access holders, because D2 requires both keys and the analytics key is not synced into any environment (no member can hold it explicitly in a database where it is absent from `PermissionDefinition`).
- **Combined D2 effective-access count: not yet determinable.** It has not been obtained, because the first-deployment environment has not been inventoried (11.3), and no query here claims to produce a confirmed figure. Under the repository facts in 11.3, and only before any grant of the analytics key, the set that would hold both keys is the set B counts (a member reaches both keys only through `grantsAll`, because the analytics key cannot be held explicitly). That is a code-derived expectation, not a measured result. It would stop being true after any grant of `platform.analytics.view`, and it does not account for restrictions outside the role/member tables (for example the state of the linked `User`, which `loadPlatform` does not examine). The confirmed combined figure therefore needs the first-deployment inventory plus owner review of B's result and of those other gates.

Please also record with any results: the environment class (development, test, staging, or the first-deployment pre-launch environment) and whether its data is synthetic or real; the capture time and timezone; the database role used and that it is read-only; whether each count is exact (A–E, F1) or an estimate (F2); and the schema-version or migration head of the database. Results from a development or test copy describe that copy only and are labelled that way in the evidence matrix; they do not stand in for the first-deployment environment.

### 11.6 Evidence matrix (by environment)

| Class | Items |
|---|---|
| Repository facts [Verified] | Platform role/member models and enums, the `grantsAll` evaluation and `loadPlatform` resolution, the local-only `grantsAll` seed role, `School` / `SubscriptionInvoice` / `AuditLog` models and soft-delete fields (11.3, 11.4); no staging environment is named anywhere in the repository (11.2); `GO_LIVE_CHECKLIST.md` describes a future staging copy of production data (11.2). |
| Development/test evidence | **None inspected.** Existing artifacts: `docker-compose.yml` (a definition), the seed script (read, not run) and the committed synthetic sweep load-test JSON (used in 4.5, labelled synthetic). No schema/migration version or capture time applies because no database was inspected. |
| Staging evidence | **Unavailable.** No staging environment known to exist or approved for read-only inspection. |
| Production evidence | **Not applicable.** SchoolOS has never been deployed. No production query was run or is required. |
| Pending (pre-launch / pre-deployment) | First-deployment platform role/member inventory and D2 effective-access review (D3 gate, 11.3); pre-launch capacity baseline and D15 load test on representative data (11.4). |
| Proposals | The read-only queries (A–G) and metadata list in 11.5: syntax and logic checked on a throwaway local database with synthetic rows (not an environment, no evidence), never run against any real, development, test, staging or production database. B is a potential-exposure count and C an existing-permission inventory; neither is a confirmed D2 effective-access count. |
| Commands and tests not run | Every query in 11.5 against any real, development, test, staging or production database; any connection to such a database; `npm` install/test/typecheck, `prisma` commands, `npm run check:db-budget` and `npm run load:sweep` (as in 10.4). No load test or tenant fan-out was run against any environment. |
| What was run | `git fetch`, `git show`, `git grep` and file reads on the repository; read-only GitHub REST calls for Issue #130 and its comments and for pull-request and branch information; an inspection of environment-variable **names** (not values) and of installed client binaries; and, on 2026-12-20, a throwaway local PostgreSQL 16.15 created from the repository migrations to check the 11.5 SQL on synthetic rows, then stopped and deleted (11.5). |

### 11.7 Risk and rollout implications

1. **Permission impact is unassessed until the pre-deployment inventory is taken.** RK-05 and RK-20 are reframed accordingly. Registering or syncing `platform.analytics.view`, any grant, and any rollout stay blocked until the owner has reviewed the first-deployment inventory and explicitly approved the access impact (D3; Issue #130 authorization boundary).
2. **Revenue exposure follows the same gate.** D2 requires both `platform.analytics.view` and `platform.subscriptions.view`. Query B gives the potential `grantsAll` exposure count (members who would hold both keys at registration through `grantsAll`, per the code reading in 11.3). Query C is only the existing explicit subscription-permission inventory and is not a count of revenue-access holders. The combined D2 effective-access count is determined in the pre-deployment review, not here.
3. **Capacity and index questions are a pre-launch readiness item.** RK-15, RK-16 and RK-21 stand until a representative dataset exists. The D15 thresholds are validated later by the S2 harness; nothing here changes them.
4. **No change to the design.** None of the section 1–10 conclusions or the owner decisions D1–D16 depend on production data. They change what must be done before first deployment and launch, not what is proposed.
5. **No unsupported claims.** This report makes no statement about live users, real data volume, capacity or production readiness.
6. **The key is now declared in code, but is not synced anywhere.** At `analytics-module` `4c34241` (R5.2.1 / S1, merged after owner review with the note that D3 remains a hard gate and that the merge does not authorize deployment or registry synchronization), `platform.analytics.view` is declared in `apps/api/src/modules/analytics/analytics.permissions.ts` (line 31) and the platform capabilities route requires it (`analytics.platform.routes.ts`, line 18). Wherever this report says the key is "unregistered" or that nothing is registered, read: **not synced into any environment's `PermissionDefinition` table**. Sections 5.2 and 5.3 and the original PR description describe the report as first written, before S1. The sync is an explicit command, `npm run sync:registries` (`apps/api/package.json`, line 15; `src/foundation/sync-registries.ts`), and nothing in `apps/api/src` imports it at API startup. Code comments describe it as run "on every deploy" (`auth.templates.ts`, line 9; `ledger.templates.ts`, line 163). The practical consequence for D3: **in the first-deployment environment the inventory in 11.3 and the owner's review must be completed before the first `sync:registries` run**, because that run is the moment active `grantsAll` platform roles gain the key.
