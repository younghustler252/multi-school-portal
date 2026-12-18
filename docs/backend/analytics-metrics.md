# Analytics Metric Definitions

> **Status:** Revision 4 (R5.1 Part 2). Basic school metrics (students, enrolments, staff, attendance) are **implemented in Part 2** and match this document. **Login accounts are NOT released**: the overview's `accounts` section is `{ available: false, reason: "not_released" }` (see "Accounts" below). Finance, academics and platform metrics are not implemented (Part 3 and Stage 4). Rules below were checked against `refactor/api` at `f38f4a7`; the only remaining unknowns are production data questions (audit section 14).
> **Rule:** Analytics reads source-module data and reuses source-module rules. It does not define new business rules.

## Common rules

- **Reporting day/period:** school-local calendar boundaries converted to UTC, half-open `[start, end)`. Timestamps are `TIMESTAMP(3)` holding UTC; cast explicitly in raw SQL.
- **Date-only data** (`Attendance.date`, `FeeInvoice.issueDate/dueDate`, ledger days) is compared as a calendar day string; **no** timezone conversion.
- **`Payment.paidAt` / `Refund.paidAt`:** a value at exactly `00:00:00.000` UTC is a date (use its UTC date); any other value is an instant (convert to the school-local day). Manual entries are dates; gateway payments are instants (audit section 14).
- **Reporting timezone:** school metrics use the school's IANA zone (effective-dated); platform metrics use `PlatformSettings.defaultTimezone` (decision 2) and every platform response states the zone used.
- **Zero vs unavailable:** a metric returns `value: 0` when data exists and the answer is zero, and `value: null` with `available: false` and a `reason` when the source data does not exist (for example no current term, entitlement missing, no admissions source).
- **Ratios:** zero denominator returns `null` (not 0%). A previous-period zero baseline returns `change: null`.
- **Soft-deleted/archived:** records with `deletedAt` set are excluded unless the metric says otherwise.
- **Live metrics** follow corrected source data; **generated exports** record generation time, filters, period, timezone and school.
- **Scope:** every metric applies the caller's scope (ALL, BRANCH, ASSIGNED, OWN) from the underlying domain permission, in addition to the analytics permission.

## School metrics

| Metric | Source | Event date | Includes | Excludes | Scope | Historical correction | Entitlement | Permission |
|---|---|---|---|---|---|---|---|---|
| Total active students (now) | `Student` | as of now | `ACTIVE_STUDENT_WHERE`: `isActive = true` and `graduatedAt` null (the school's single rule; also the plan meter and dashboard rule) | inactive, graduated | `studentScopeWhere(access)` | live | `analytics.basic` | `analytics.view` + `students.view` |
| Currently enrolled (term) | `Enrolment` | selected term (default current) | status `active` in that term | `withdrawn`, `transferred`, `completed` | same | live | `analytics.basic` | same |
| Students at a past date | `Enrolment` by term | term containing the date | enrolment of that term, status `active` or `completed` (the class-list rule) | other terms | same | **limited**: no status history, so a later withdrawal rewrites the past; flagged `dataQuality` | `analytics.advanced` | same |
| New student enrolments | `Enrolment` | **first effective enrolment**: earliest `Enrolment.createdAt` per student (decision 4; audit section 15) | a student whose earliest enrolment was recorded in the period | continuation rows from term rollover and promotion; student record creation alone; `admittedAt` and term start are not used | same | live; backdated and imported records count on the date recorded (`dataQuality.note`) | `analytics.basic` | same |
| Withdrawn/transferred students | `Enrolment.status` | no date column exists; reported as a **current count only**, no time series | status `withdrawn`, `transferred` | | same | not historical | `analytics.advanced` | same |
| Total active staff | `Staff` | as of now | `isActive`, `deletedAt` null | exited (`exitDate` passed) | `StaffBranch` | live | `analytics.basic` | `analytics.view` + `staff.view` |
| New staff additions | `Staff` | `joinDate` (fallback `createdAt` only if approved) | | account creation alone | branch | live | `analytics.basic` | same |
| New user accounts | school `Membership` `createdAt` | membership created | all personas, reported by persona | founding admin membership created by provisioning may carry a database-side time (audit section 14) | school | live | `analytics.basic` | `analytics.view` |
| Attendance rate | `Attendance` | `date` (calendar day) | present + late in numerator; present + late + absent in denominator | **excused excluded from rate** (existing rule), future days, holidays, days with no register | `attendanceViewWhere(access)` | corrections update live; 48 h edit window | basic: school total; `analytics.attendance`: by class, trend | `analytics.view` + `attendance.view` |
| Attendance counts | `Attendance` | `date` | counts per status | | same | live | same | same |
| Unmarked days | register days vs enrolled | `date` | existing `unmarked` logic | | same | live | `analytics.attendance` | same |
| Academic average | `Grade.total` | term | sheet status `published` or `locked` (verified: locked counts as published; `Grade.isPublished` mirrors it) | draft, submitted, approved-unpublished, null totals | `gradesViewWhere(access)` | live; reopening a sheet removes it | `analytics.academic` | `analytics.view` + `grades.view` |
| Pass rate | `Grade` + sheet `scale` frozen at publish | term | bands with `isPass` | | same | uses scale frozen at publish | `analytics.academic` | same |
| Class/subject comparison | `Grade` by `classSubjectId` | term | as above | classes with fewer than N students (privacy threshold, **D**) | same | live | `analytics.academic` | same |
| Fees invoiced | `FeeInvoice` | `issueDate` (day) | status `unpaid`, `partial`, `paid` | `draft`, `void`; `waived` reported separately | school-wide only in v1 (fee permissions are `ALL` scope) | corrections (adjustments) update `totalKobo` live | `analytics.finance` + `modules.fees` | `analytics.finance.view` + `fees.reports.view` |
| Fees collected | `PaymentAllocation` joined to `Payment` | payment day (rule above), half-open range; **do not reuse the existing collections report filter, which drops the last day** | allocations with `reversedAt` null on payments `CONFIRMED` | `PENDING`, `AWAITING_CONFIRMATION`, `FAILED`, `REVERSED` | `Payment.branchId` | reversal removes from period of original `paidAt` (document) | same | same |
| Unallocated payments | `Payment.unallocatedKobo` | `paidAt` | confirmed payments | | | live | same | same |
| Refunds | `Refund` | `paidAt` | status `PAID` | `REQUESTED`, `APPROVED`, `REJECTED` | via payment branch | live | same | same |
| Outstanding balance | `FeeInvoice.balanceKobo` | as of day | `unpaid`, `partial`, balance > 0 | draft, void, waived, paid | `branchId` | live (as-of past dates not exact) | same | same |
| Collection rate | collected / invoiced for the same set of invoices | same | | zero denominator returns null | | | same | same |
| Overdue | invoice `dueDate` plus setting `finance.grace_days` | day | existing rule | | | | same | same |
| Admissions | none | n/a | **no source data** | | | | n/a | n/a: return `available: false` |

Money is returned as integer kobo strings (BigInt-safe), never floats. Finance metrics are **school-wide only in v1**; a branch filter is accepted only from a caller who has school-wide finance scope.

## Platform metrics

Reporting timezone: `PlatformSettings.defaultTimezone` (currently `Africa/Lagos`), returned as `period.timezone`. Cross-school figures come from per-school queries and carry `coverage` and `partial` (audit section 21).

| Metric | Source | Event date | Notes | Permission |
|---|---|---|---|---|
| Total registered schools | `School` (`deletedAt` null) | `createdAt` | | `platform.analytics.view` |
| New schools this month | `School.createdAt` | month in platform zone | | same |
| Schools by status | `School.status` (`pending`, `active`, `suspended`, `deactivated`) | now | "expired" is not a school status; shown as subscription state below | same |
| Registration trend | `School.createdAt` | month in platform zone | | same |
| Total/new user accounts | `User` | `createdAt` | users are global identities | same |
| New users by account type | each school's `Membership` persona | membership `createdAt` | fan-out; `partial` when coverage incomplete | same |
| Students and staff across schools | tenant schemas via `ACTIVE_STUDENT_WHERE` and active staff | now | fan-out, bounded concurrency, per-school timeout | same |
| Subscription distribution | `Subscription.status`, `planId` (live statuses) | now | | same |
| Active and expired subscriptions | `Subscription.status` | now | | same |
| Subscription revenue | `SubscriptionInvoice` | `paidAt` | `status = paid`, `amountPaidKobo`, cash basis, gross of provider refunds (none modelled); manual and gateway payments both count and are split by attempt method; open `CapturedPaymentException` totals shown separately; named `revenueKobo` (not MRR) | same |
| Adoption trend | derived from the above | month in platform zone | | same |

## Implemented in Part 2 (as built)

| Metric | Rule as built | Notes |
|---|---|---|
| Active students (now) | `ACTIVE_STUDENT_WHERE` (`isActive`, not graduated), within the caller's student scope | the same rule as the plan's student limit and the dashboard; a snapshot, not changed by the period |
| Inactive / graduated | `isActive = false` and not graduated / `graduatedAt` set | snapshot |
| New enrolments | students whose FIRST enrolment was recorded in the period (has one in the period and none before it) | continuation rows from rollover and promotion are not new; response is flagged recorded-not-admission; bulk recording is detected and flagged, never adjusted |
| Current-term enrolment | `Enrolment.status` counts for the current term | snapshot: status changes have no history |
| Active staff | `isActive` and not deleted, within staff scope | |
| New staff | `joinDate` in the period (date, no zone shift) | active staff without a join date are reported in `dataQuality`, not guessed |
| Exited staff | `exitDate` in the period | |
| Attendance rate | the attendance module's `summarize`: (present + late) / (present + late + absent); excused left out | rows are calendar days; branch comes from the register's class; marks with no class count in school totals but not in any branch (flagged) |
| ~~New login accounts~~ | *not released* | See "Accounts" below |

**Previous period:** same length immediately before; withheld beyond the plan's lookback.

**Attendance rules as built (Part 2):** the rate is (present + late) over (present + late + absent); excused marks are left out of numerator and denominator; a period with no counted marks has a `null` rate, never 0; days after today are rejected by the range check (never silently shortened); **published calendar holidays** (`isHoliday` and `PUBLISHED`, the attendance module's own rule) are left out of every figure and every series point even if marks exist for them; marks stored with a clock time still belong to their calendar day and are counted once; queries read live rows, so a correction shows in the next report.

**Enrolments as built:** a student counts once, on the earliest recorded `Enrolment.createdAt` (not `admittedAt`, not a rollover or promotion row). The bulk-recording day is the school-local date of each first-enrolment instant read in the time zone that was in force at that instant (the period's zone segments), never the school's current zone applied to history; an instant in an old zone's last stretch, up to the new zone's first midnight, takes that zone's last day, the same day the trend counts it in. At most 20,000 first-enrolment records are read for the trend and bulk-recording check; above that the count stays exact, the trend is withheld (`too_many_records`) and `ENROLMENT_RESULT_TRUNCATED` is returned. Staff new-joiner series are grouped by the database (one row per join date), never loaded row by row.

**Accounts (not released).** The earlier design reported new login accounts by `Membership.createdAt` and kind of user, for school-wide callers only. It was left out of Part 2 because (1) no existing permission governs who may see a school's user accounts (the registry has `users.invite` and `roles.view`, no `users.view`), so releasing it would mean inventing a permission or widening access; (2) the audit records that provisioning writes the founding membership with a database-side time. It needs an owner decision on the governing permission and the founding-membership timestamp before it is released.

## Implemented in Part 3 (as built)

**Academics** (one term; default the current term). Only results on sheets with status `published` or `locked` count; `overall.sheetsNotPublished` is the number of the term's sheets in no figure. Average is the mean of `Grade.total`; pass rate is decided by the scale frozen on each sheet when it was published (never today's grading configuration). A grade letter that is not in that frozen scale is left out of the pass rate and reported (`ACADEMICS_PASS_UNKNOWN`), while its score still counts towards the average. By class and by subject are computed in the database; the trend lists up to 8 terms, oldest first, each with its own figures; terms older than the plan's lookback are hidden with `ACADEMICS_TREND_LIMITED_BY_PLAN`. Each term reports only its own results. Scope is the intersection of the analytics scope and the `grades.view` scope.

**Finance** (school-wide, `from`/`to`, half-open). Money is whole kobo, summed in the database as BigInt and returned as strings. The day of every money figure is the **journal entry date** (an accounting date, never converted between zones; `paidAt` and invoice dates are not used for received money). Online payments take the UTC calendar day of the provider's timestamp, so a payment just after midnight in Lagos is booked to the previous day; the report says so (`FINANCE_DATE_BASIS`).
- Invoiced: invoices issued in the period by issue date, excluding `draft` and `void`; `waived` is shown apart and is not billed.
- Received: payments whose `CONFIRM` journal is dated in the period. Pending, awaiting and failed payments have no journal and never count.
- Reversed: the journal that reverses a payment (`PAYMENT`/`REVERSE`, or a ledger `REVERSAL` of the payment's journal), on the day it is posted.
- Refunded: `PAID` refunds, on their journal date.
- Net received = received - reversed - refunded (can be negative in a period).
- Collection rate = collected / invoiced, for invoices issued in the period (collected = active allocations of confirmed payments whose confirmation journal has not been reversed, as of now; a ledger reversal of a payment's journal leaves the payment `CONFIRMED` and its allocation active, so the reversal journal itself excludes it; received and reversed keep their own journal dates); null with `nothing_invoiced` when nothing was invoiced.
- Outstanding: open balance right now on `unpaid` and `partial` invoices.

**Exports** write a report's table as CSV; the figures are the report's, not recomputed. Column labels carry the basis (for example "Received (journal date)").
