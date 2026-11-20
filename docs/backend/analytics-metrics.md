# Analytics Metric Definitions

> **Status:** Proposal for review. Nothing here is implemented. Items marked **VERIFY** depend on code or data not yet confirmed.
> **Rule:** Analytics reads source-module data and reuses source-module rules. It does not define new business rules.

## Common rules

- **Reporting day/period:** school-local calendar boundaries converted to UTC, half-open `[start, end)`. Timestamps are `TIMESTAMP(3)` holding UTC; cast explicitly in raw SQL.
- **Date-only data** (`Attendance.date`, `FeeInvoice.issueDate/dueDate`, ledger days) is compared as a calendar day string; **no** timezone conversion.
- **Zero vs unavailable:** a metric returns `value: 0` when data exists and the answer is zero, and `value: null` with `available: false` and a `reason` when the source data does not exist (for example no current term, entitlement missing, no admissions source).
- **Ratios:** zero denominator returns `null` (not 0%). A previous-period zero baseline returns `change: null`.
- **Soft-deleted/archived:** records with `deletedAt` set are excluded unless the metric says otherwise.
- **Live metrics** follow corrected source data; **generated exports** record generation time, filters, period, timezone and school.
- **Scope:** every metric applies the caller's scope (ALL, BRANCH, ASSIGNED, OWN) from the underlying domain permission, in addition to the analytics permission.

## School metrics

| Metric | Source | Event date | Includes | Excludes | Scope | Historical correction | Entitlement | Permission |
|---|---|---|---|---|---|---|---|---|
| Total active students (now) | `Student`, `Enrolment` | as of now | students with `isActive` and a current-term enrolment of status `active` (**VERIFY** whether `completed` counts, as in the attendance register rule) | withdrawn, transferred, graduated (`graduatedAt` set), inactive | branch via `Student.branchId` | live | `analytics.basic` | `analytics.view` + `students.view` |
| Active students at a past date | `Enrolment` by term | term containing the date | enrolment of that term, status `active` | other terms | same | **limited**: `Enrolment` has no status history, so a later withdrawal rewrites the past (document; do not claim historical exactness) | `analytics.advanced` | same |
| New student enrolments | `Enrolment` | **D4**: `Enrolment.createdAt` vs `Student.admittedAt` | first enrolment of a student in the school | re-enrolment of existing students in a new term (promotion), account creation alone | same | live | `analytics.basic` | same |
| Withdrawn/transferred students | `Enrolment.status` | **VERIFY** no date column; use `updatedAt` only if approved | status `withdrawn`, `transferred` | | same | approximate, flagged | `analytics.advanced` | same |
| Total active staff | `Staff` | as of now | `isActive`, `deletedAt` null | exited (`exitDate` passed) | `StaffBranch` | live | `analytics.basic` | `analytics.view` + `staff.view` |
| New staff additions | `Staff` | `joinDate` (fallback `createdAt` only if approved) | | account creation alone | branch | live | `analytics.basic` | same |
| New user accounts | school `Membership` (**VERIFY** created timestamp) | membership created | all personas, reported by persona | | school | live | `analytics.basic` | `analytics.view` |
| Attendance rate | `Attendance` | `date` (calendar day) | present + late in numerator; present + late + absent in denominator | **excused excluded from rate** (existing rule), future days, holidays, days with no register | `attendanceViewWhere(access)` | corrections update live; 48 h edit window | basic: school total; `analytics.attendance`: by class, trend | `analytics.view` + `attendance.view` |
| Attendance counts | `Attendance` | `date` | counts per status | | same | live | same | same |
| Unmarked days | register days vs enrolled | `date` | existing `unmarked` logic | | same | live | `analytics.attendance` | same |
| Academic average | `Grade.total` | term | rows with `Grade.isPublished` and sheet `published` (**VERIFY** `locked`) | draft, submitted, approved-unpublished, null totals, `isAbsent` scores | grades scope (**VERIFY** helper) | live; unpublish removes it | `analytics.academic` | `analytics.view` + `grades.view` |
| Pass rate | `Grade` + sheet `scale` frozen at publish | term | bands with `isPass` | | same | uses scale frozen at publish | `analytics.academic` | same |
| Class/subject comparison | `Grade` by `classSubjectId` | term | as above | classes with fewer than N students (privacy threshold, **D**) | same | live | `analytics.academic` | same |
| Fees invoiced | `FeeInvoice` | `issueDate` (day) | status `unpaid`, `partial`, `paid` | `draft`, `void`; `waived` reported separately | `branchId` | corrections (adjustments) update `totalKobo` live | `analytics.finance` + `modules.fees` | `analytics.finance.view` + `fees.reports.view` |
| Fees collected | `PaymentAllocation` joined to `Payment` | `Payment.paidAt` | allocations with `reversedAt` null on payments `CONFIRMED` | `PENDING`, `AWAITING_CONFIRMATION`, `FAILED`, `REVERSED` | `Payment.branchId` | reversal removes from period of original `paidAt` (document) | same | same |
| Unallocated payments | `Payment.unallocatedKobo` | `paidAt` | confirmed payments | | | live | same | same |
| Refunds | `Refund` | `paidAt` | status `PAID` | `REQUESTED`, `APPROVED`, `REJECTED` | via payment branch | live | same | same |
| Outstanding balance | `FeeInvoice.balanceKobo` | as of day | `unpaid`, `partial`, balance > 0 | draft, void, waived, paid | `branchId` | live (as-of past dates not exact) | same | same |
| Collection rate | collected / invoiced for the same set of invoices | same | | zero denominator returns null | | | same | same |
| Overdue | invoice `dueDate` plus setting `finance.grace_days` | day | existing rule | | | | same | same |
| Admissions | none | n/a | **no source data** | | | | n/a | n/a: return `available: false` |

Money is returned as integer kobo strings (BigInt-safe), never floats.

## Platform metrics (reporting timezone per D2)

| Metric | Source | Event date | Notes | Permission |
|---|---|---|---|---|
| Total registered schools | `School` (`deletedAt` null) | `createdAt` | | `platform.analytics.view` |
| New schools this month | `School.createdAt` | month in platform tz | | same |
| Schools by status | `School.status` (`pending`, `active`, `suspended`, `deactivated`) | now | brief also lists "expired": no such school status; derive from subscription `expired` (**D**) | same |
| Registration trend | `School.createdAt` | month | | same |
| Total/new users | `User` | `createdAt` | users are global identities; "new users by account type" needs school membership persona, which lives in each tenant schema (fan-out) | same |
| Students and staff across schools | tenant schemas | now | fan-out, `unreadableSchools` reported | same |
| Subscription distribution, active vs expired | `Subscription.status`, `planId` | now | | same |
| Subscription revenue | `SubscriptionInvoice` settled | settled time (**VERIFY** field and status) | kobo, net of coupons per invoice amount | same |
| Adoption trend | derived from above | month | | same |
