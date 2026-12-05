# Fees and payments contract review (web ↔ backend)

Status: review only, no implementation. **Reconciled 2026-12-05** against `refactor/api` at `c59a315` and `refactor/web` at `0987dd3`. The first version (2026-11-21) leaned on `docs/backend/modules/fees.md` and `payments.md`, which are historical; where they disagree with the source, the source is treated as authoritative. Source read: `apps/api/src/modules/fees` (routes, DTOs, mappers, use cases, `fees.permissions.ts`), `modules/payments` (routes, DTOs, mapper, use cases, `payments.permissions.ts`), `modules/ledger` (`mappers/kobo.ts`, `domain/ledger.dates.ts`, `domain/ledger.constants.ts`, `/finance/accounts` route), `modules/finance-settings`, `modules/school` bank lookup, `foundation/permissions.registry.ts` and `foundation/role-templates.registry.ts`. Route existence and request/response compatibility are kept separate. Nothing was run against a live API, and no tests or checks were run for this review.

This review covers **school fees and payments** (`/fees`, `/payments`). The school's own *platform subscription* billing (`features/subscriptions`, `use-billing.ts`, `billing-tab.tsx`, and `useVerifyPayment` in the billing tab) is a different module and is out of scope.

## 1. Verdict

The old web fees/payments screens were written for a simple model (unpaid/partial/paid, one payment row per invoice, per-class bulk invoice) and still are. The backend is a ledger-backed receivables workflow (draft then issued invoices, structures and discounts, approved adjustments, payer-first payments with pending confirmation and allocations, credit, refunds). **The web has started the rebuild:** web PRs #67 (slice 1: money foundation, contract types, labels) and #68 (slice 2: family read side) are merged into `refactor/web`. The staff screens (school fees pages, finance pages) remain on the old model. The old online-payment dialog (`pay-invoice-dialog.tsx`) is dead, unreferenced code, not an active screen, and slice 3 (online payment) is not implemented.

## 2. What is built in the web today (checked in `refactor/web` at `0987dd3`, by reading the code)

Both commits are ancestors of `refactor/web`: `d158da7` (#67) and `789e3a4` (#68), merged 2026-12-02.

- **Slice 1 (built):** `lib/money.ts` (`parseKobo`, `toBigInt`, `normalizeKobo`, `sumKobo`, `compareKobo`, `formatKobo`, `nairaToKobo`, `koboForRequest`; no float arithmetic on amounts), `features/fees/types/finance.types.ts`, `features/payments/types/payment-contract.types.ts`, `features/fees/lib/finance-labels.ts`, `features/payments/lib/payment-labels.ts`, with tests `tests/lib/money.test.ts` and `tests/lib/finance-labels.test.ts`.
- **Slice 2 (built):** `services/family-fees.api.ts` (`/fees/my/children`, `/fees/my/invoices`, `/fees/my/invoices/:id/payments`, `/fees/my/statement/:studentId`), `services/family-payments.api.ts` (`/payments/my`, `/payments/my/:id/receipt`), family pages (`family/fees`, `family/fees/statement`, `family/payments`, `family/children`, `learning/fees`), `family-invoice-card`, `statement-view`, `family-receipt-dialog`, hooks, `lib/family-fees.ts` and `lib/school-day.ts`, with tests. The student portal and guardian portal hooks no longer call the removed fee routes.
- **Not built:** online payment (slice 3), staff invoicing (slice 4), staff payments (slice 5), reports (slice 6). Whether the new family code is correct at runtime was not tested here.
- **Still on the old model (callers verified by import search):** `app/(dashboard)/school/fees` (list and `[id]`), `school/payments` and `finance/dashboard` (`finance/fees` and `finance/payments` only re-export the school pages), and the dialogs `record-payment-dialog`, `waive-invoice-dialog`, `invoice-class-dialog`, `discount-invoice-dialog`, `create-fee-type-dialog`, through `services/fee.api.ts` and `services/payment.api.ts`. `pay-invoice-dialog.tsx` and `student-fees-card.tsx` are no longer imported by any page (dead code; `pay-invoice-dialog` still uses the old `useInitializePayment`).

## 3. Web calls vs backend (route match)

All `/fees` and `/payments` routes below carry the plan feature **`modules.fees`** at route level through the same guard (`requireFeature("modules.fees")`); I found no route in these routers without it, so a school without the feature gets the feature error, not an empty list. Plan webhooks and the platform subscription billing are outside these routers.

Old fee calls (`features/fees/services/fee.api.ts`, still used by the staff screens):

| Web call | Backend |
|---|---|
| `GET /fees/types`, `POST /fees/types` | Routes exist (`fees.setup.view`, `fees.types.manage`). The create DTO differs (needs `incomeAccountId`; the web sends name/description only) |
| `GET /fees/invoices`, `GET /fees/invoices/:id`, `POST /fees/invoices` | Routes exist (`fees.invoices.view`, `fees.invoices.create`); the query, request and response differ (section 5) |
| `PUT /fees/invoices/:id` | Exists, **draft only**, `fees.invoices.create`; the web's `discountKobo` is not accepted (strict DTO) |
| `POST /fees/invoices/bulk`, `/class`, `/copy-from-class` | **No route.** Replaced by `POST /fees/invoices/generate` (structure-driven drafts) |
| `PUT/DELETE /fees/invoice-items/:id` | **No route.** Items are replaced as a list on a draft edit |
| `POST /fees/invoices/:id/record-payment` | **No route.** Payments are recorded at `POST /payments` |
| `PATCH /fees/invoices/:id/waive` | **No route.** A waiver is an adjustment request (`POST /fees/adjustments`) that another user approves |
| `GET /fees/invoices/:id/payments` | **Route exists** and the path matches (`fees.invoices.view` and `payments.view`). The web types the result as the old `PaymentResponseData[]`, which does not match the backend row `{paymentId, receiptNumber, method, status, reference, paidOn, recordedAt, allocatedKobo, paymentTotalKobo}` (confirmed payments only) |
| `GET /fees/defaulters` | Moved to `GET /fees/reports/defaulters` (`fees.reports.view`) |
| `POST /fees/defaulters/ping` | **No route** (see F4) |

Old payment calls (`features/payments/services/payment.api.ts`):

| Web call | Backend |
|---|---|
| `GET /payments` | Exists (`payments.view`). Filters differ: `from`/`to` (not `startDate`/`endDate`), `status` is an uppercase enum, plus `method`, `guardianId`, `studentId`, `branchId`, `page`, `limit` (max 100) |
| `POST /payments/initialize` | **No route.** It is `POST /payments/online/initialize` |
| `GET /payments/verify/:reference` | **No route.** It is `GET /payments/online/verify/:reference` |
| `GET /payments/my-payments` | **No route.** It is `GET /payments/my` (already used by the new family service) |
| `GET /schools/banks`, `POST /schools/payment-setup/verify` | **Done and compatible by source.** Moved by web PR #92 (the earlier PR #54 was closed as superseded and is not a pending item). Backend request `{bankCode, accountNumber}` (10 digits, strict) and response `{accountName, accountNameMatchesSchool}` match the web types `VerifyBankAccountParams` and `VerifyBankAccountResponse`. Callers: `payment-setup-form.tsx` through `use-banks.ts`, used by the onboarding step and the settings tab |

Backend routes with no web use at all: fee structures and discount rules (`/fees/structures`, `/fees/discount-rules`, `/fees/students/:id/discounts`), `POST /fees/invoices/generate`, `/issue` (single and batch), `/void`, `DELETE /fees/invoices/:id` (draft only), instalments, opening balances, late fees, adjustments (`GET/POST /fees/adjustments`, `/:id`, `approve`, `reject`), reports (ageing, collections), staff statement `GET /fees/statements/:studentId`, payment record, preview, confirm, reject, reverse, credit and refunds.

## 4. Money (checked end to end)

- **Requests (every fees/payments DTO):** a safe-integer JSON number **or** a digit string of 1 to 18 digits, converted to `BigInt`; payment and refund amounts must be above zero. Strings with a sign, decimals or separators are rejected.
- **Responses:** `koboOut` returns a number when the value is a safe integer, otherwise a digit string (negative safe values stay numbers). Fee invoice rows, family routes, reports, statements and payment rows use it. Exceptions confirmed in source: **receipt snapshots** carry every amount as a digit string (`amountKobo`, line amounts, `balanceAfterKobo`, credit); and `POST /payments/online/initialize` returns `amountKobo` as a plain JSON number (the use case refuses amounts above the safe range with a gateway error, "That amount is too large for the gateway").
- **Dates:** `YYYY-MM-DD` strings (`dayOut`); "today" for payments and report defaults is computed on the server in a fixed finance time zone (F6).
- **Web, new code:** `lib/money.ts` follows exactly this contract (reads number or digit string exactly into `bigint`, formats without floats, `koboForRequest` re-emits the API's form and rejects values over 18 digits). The new contract types use `Kobo = number | string`.
- **Web, old code:** `features/fees/types/fee.types.ts` and `features/payments/types/payment.types.ts` still type amounts as `number`, and the staff screens use them. That is a problem only for amounts past 2^53; in normal sizes they work. So "every web money type is wrong" is **not** true: the slice-1 types are correct, and the old types remain until slices 4 and 5 replace their screens.

## 5. Fees: shapes and workflow (from `fee-invoice.mapper.ts` and the report use cases)

- **Permissions** (all scope ALL, staff persona): `fees.setup.view`, `fees.types.manage`, `fees.structures.manage`, `fees.discounts.manage` (sensitive), `fees.invoices.view`, `fees.invoices.create`, `fees.invoices.issue`, `fees.invoices.void` (sensitive), `fees.adjustments.request`, `fees.adjustments.approve` (sensitive), `fees.reports.view`. `fees.view` is the platform key held by staff (ALL or BRANCH), students (OWN) and guardians (OWN).
- **Invoice summary (list):** `{id, invoiceNumber|null, type (TERM_FEES|ADMISSION|ADHOC|OPENING_BALANCE), status, student{id,name,admissionNumber}, sessionId, termId, classId, branchId, issueDate, dueDate, subtotalKobo, discountKobo, adjustmentsKobo, totalKobo, paidKobo, balanceKobo, createdAt}`. No class or term names and no items in a row.
- **Invoice detail** adds `sourceStructureId, journalId, note, version, voidedAt, voidReason, items[{id,feeTypeId,description,amountKobo,sortOrder}], discounts[{id,ruleId,feeTypeId,label,amountKobo}]`.
- **Statuses:** `draft, unpaid, partial, paid, waived, void`. **Drafts and voided invoices are never shown to families.**
- **Lifecycle:** structures, then `POST /fees/invoices/generate`, then edit the draft (`PUT`, version check) or delete it (`DELETE`), then `POST .../issue` (or batch `POST /fees/invoices/issue`), then `POST .../void` `{reason}`. Late-fee, instalment and opening-balance routes sit under `fees.invoices.issue`.
- **Structure response (F5, from `fee-structure.mapper.ts`):** `{id, name, sessionId, termId, classId, branchId, studentType, dueDate|null, description, isActive, totalKobo, items[{id,feeTypeId,feeTypeCode,feeTypeName,amountKobo,sortOrder}], createdAt}`.
- **Adjustments:** `POST /fees/adjustments {invoiceId, type: WAIVER|WRITE_OFF|CREDIT_NOTE|ADDITIONAL_DISCOUNT, ...}`, approved or rejected by a different user (`fees.adjustments.approve`).
- **Reports:** ageing, defaulters (same shape: `asOf`, bucket totals, per-student rows), collections (`from`, `to`, `groupBy` method|day|month|branch|class; start must not be after end), staff statement (`fees.invoices.view`).
- **Family routes (`fees.view`):** `GET /fees/my/children` returns `{children[{studentId,studentName,admissionNumber,className,owedKobo,overdueInvoices,creditKobo}], totalOwedKobo, totalCreditKobo}`. `GET /fees/my/invoices[?studentId=]` returns `{id, invoiceNumber, student{id,name}, status, type, issueDate, dueDate, totalKobo, paidKobo, balanceKobo}`. `GET /fees/my/statement/:studentId` takes `from`/`to`. The "my" scope comes from the session: a guardian's linked children or the student themselves; **any other persona (including staff) gets an empty result, and asking for someone else's child is refused**.
- **Invoice payment history:** staff `GET /fees/invoices/:id/payments` (`fees.invoices.view` and `payments.view`) returns `[{paymentId, receiptNumber, method, status, reference, paidOn, recordedAt, allocatedKobo, paymentTotalKobo}]`. Family `GET /fees/my/invoices/:id/payments` (`fees.view`) returns `[{paymentId, receiptNumber, method, status, paidOn, allocatedKobo}]` with no payer, reference or payment total. Only confirmed payments, only the part allocated to that invoice. A family request for an invoice that is not their child's, or is draft or void, is **404, never 403**. Both match the web family types.

## 6. Payments: shapes and workflow

- **Record (staff, `payments.record`):** strict body `{payerType GUARDIAN|STUDENT|OTHER (default GUARDIAN), guardianId (required for GUARDIAN), studentIds (required otherwise; optional for a guardian, default their linked children), payerName?, payerPhone?, method cash|bank_transfer|cheque|pos|other, amountKobo, accountId?, paidOn?, reference?, note?, proofAttachmentId?, branchId?, allocations? (cash and POS only), creditStudentId?, clientRequestId?}`. A repeated `clientRequestId` answers 200 "already recorded" instead of 201. Payer-first: allocated oldest-first, any remainder becomes student credit. The web's `RecordPaymentDto {invoiceId, amountKobo, method}` does not fit.
- **Statuses:** `PENDING, AWAITING_CONFIRMATION, CONFIRMED, FAILED, REVERSED`. Bank transfer, cheque and other need a second person (`payments.confirm`: `POST /:id/confirm|reject`); `POST /:id/reverse` needs `payments.reverse` (sensitive).
- **Preview:** `POST /payments/allocation-preview` (`payments.record`, no writes).
- **Payment row:** `{id,status,method,payerType,guardianId,payerName,amountKobo,unallocatedKobo,reference,branchId,paidOn,receiptNumber,createdAt}`. Detail adds `payerPhone, accountId, note, proofAttachmentId, targetStudentIds, recordedById, confirmedById, confirmedAt, journalId, reversedAt, version, allocations[{id,invoiceId,invoiceNumber,studentId,studentName,amountKobo,isCredit,reversed}]`. No `feeInvoiceId`, `channel`, `webhookVerified` or `receiptUrl`.
- **Receipts:** frozen snapshot, all money as digit strings: `{id, paymentId, receiptNumber, issuedAt, paidOn, school{name,address,logoUrl,principalName}, payer{type,name,phone}, method, reference, amountKobo, lines[{invoiceNumber,studentId,studentName,amountKobo,balanceAfterKobo}], credit|null}`. Staff `GET /payments/:id/receipt` (`payments.view`); guardian `GET /payments/my/:id/receipt` (`payments.pay`), cut down to their own children.
- **Online (guardian, `payments.pay`, guardian persona only):** `POST /payments/online/initialize {invoiceId, amountKobo?, callbackUrl?}` answers 201 `{paymentId, reference, authorizationUrl, amountKobo}`. The invoice must be `unpaid` or `partial` and the guardian's child's. Extra becomes credit. **Verify (slice-3 caveat resolved):** `GET /payments/online/verify/:reference` answers `{payment, state}` where `state` is `confirmed | already | failed | pending` and `payment` is the **full payment response** (the staff shape, including `accountId` and `recordedById`, not the family summary). The server asks the gateway itself and checks the amount; the browser result is never trusted. Calling it again is safe. Another guardian's reference is refused. Online payments always use `method: paystack`.
- **Guardian list `GET /payments/my`** (`payments.pay`): `{id,status,method,payerType,payerName,isPayer,partial,amountKobo,unallocatedKobo|null,guardianId|null,reference|null,branchId,paidOn,receiptNumber,createdAt}`. For a payment someone else made for their child: `isPayer:false`, `partial:true`, `amountKobo` is only their children's share, and `unallocatedKobo`, `guardianId` and `reference` are `null`. The doc's earlier route `/payments/my/by-invoice/:invoiceId` **does not exist**; use the invoice payment history route in section 5.
- **Credit and refunds:** `GET /payments/credit/:studentId` (`payments.view`), `POST /payments/credit/apply` (`payments.record`), `/payments/refunds` (list/get `payments.view`; request `payments.refund.request`; approve, reject, pay `payments.refund.approve`). Not in the web.
- **Retired:** `POST /payments/online/settlements` (`payments.settle`) answers 410.

## 7. Permissions by persona (from the registries and default role templates)

Schools can change roles, so this lists the **default templates**; the UI must go by `useAccess().can(key)`, never by role name.

| Default role | Fees | Payments |
|---|---|---|
| Principal | `fees.view`, `fees.setup.view`, `fees.invoices.view`, `fees.reports.view` (all ALL) | `payments.view` |
| Branch principal | `fees.view` at BRANCH only | none |
| Bursar | `fees.view`, setup view, `fees.types.manage`, `fees.structures.manage`, invoices view/create/issue, `fees.adjustments.request`, `fees.reports.view` | `payments.view`, `payments.record`, `payments.confirm`, `payments.refund.request`, `payments.settle`; also `finance.accounts.view` |
| Student | `fees.view` OWN | none (no online pay, no receipts) |
| Guardian | `fees.view` OWN | `payments.pay` OWN |
| Teacher | none | none |

Not in the bursar template: `fees.discounts.manage`, `fees.invoices.void`, `fees.adjustments.approve`, `payments.reverse`, `payments.refund.approve`. The school admin role (grants all) is the default holder; I did not read that template. Hide, do not disable, what a role never has. Note that `fees.view` is not family-only: a staff member holding it can call `/fees/my/*` and gets an empty result.

## 8. Workflow issues in the current web (rechecked against `refactor/web` at `0987dd3`)

1. **Still true, staff screens:** invoices are created per student or per class from typed items (`invoice-class-dialog`, copy-from-class); the backend wants structures first, then generated drafts.
2. **Still true:** no draft or issue step; the staff pages show invoices as live once created.
3. **Still true:** waive is one click (`waive-invoice-dialog`, `PATCH .../waive`) but is an approval workflow now.
4. **Still true:** recording a payment is invoice-first and instant (`record-payment-dialog`); the backend is payer-first with preview, pending confirmation and a second confirmer.
5. **Still true:** old status and amount typing (no `draft`/`void`, amounts typed `number`) in `fee.types.ts` and `payment.types.ts`.
6. **Fixed by #68:** the student fee card and guardian "my-children" reads of removed routes were replaced by the family service. `student-fees-card.tsx` and `pay-invoice-dialog.tsx` remain as unused files.
7. **Still true:** the defaulters page calls the old route and a ping that has no route.
8. **Still true:** the finance dashboard still uses the old hooks; the report endpoints (ageing, collections) are the replacement.
9. **Different module:** `billing-sections.tsx`, `use-billing.ts`, `billing-tab.tsx` are platform subscription billing; keep them out of this work.

## 9. Questions F1 to F9

- **F1. Resolved.** Money serialisation traced to `koboOut` and the receipt exception; see section 4.
- **F2. Resolved from source.** Invoice list rows carry ids only (`sessionId`, `termId`, `classId`, `branchId`). The contract has no names, so the web joins them from the sessions and classes modules. Whether names will ever be added is a product wish, not something the source can answer.
- **F3. Resolved.** `GET /fees/invoices/:id/payments` (`fees.invoices.view` + `payments.view`) and `GET /fees/my/invoices/:id/payments` (`fees.view`); shapes in section 5. The web family type matches; the old staff-side type does not.
- **F4. Resolved (no manual ping route).** There is no route for a defaulter reminder. The reminder exists as an automatic message in the automation module (system actor `SYSTEM_DEFAULTER_REMINDER`, rule limit under `automation.rules.max`). I did not read the automation routes, so how a school switches it on or off from the UI is **unconfirmed**. Do not build a manual ping.
- **F5. Resolved.** Fee structure response shape is in section 5.
- **F6. Resolved from source.** The finance time zone is the fixed constant `FINANCE_TIMEZONE = "Africa/Lagos"` (`ledger.constants.ts`), used by `todayInFinanceZone` for payment dates and report defaults. It is not exposed to clients and not a setting, so following Africa/Lagos in the web is correct. `apps/web/src/lib/school-day.ts` was added by #68; I did not read its logic.
- **F7. Mostly resolved; do not repeat the old list as current.** (1) *Statement double-counting approved extra discounts:* the statement policy now subtracts approved `ADDITIONAL_DISCOUNT` amounts from the invoice's issued discount and shows them as their own adjustment line (`report.policy.ts`); this reads as fixed, not tested. (2) *Opening-balance precision above 2^53:* the response now goes through `koboOut`; reads as fixed. (3) *Late-fee grace days ignore the finance setting:* **still true.** `POST /fees/invoices/late-fees/run` uses the request's `graceDays` (default 0); the `finance.grace_days` setting exists but this use case does not read it. Product decision: should the run default to the setting?
- **F8. Resolved.** The money-account list is `GET /finance/accounts` (`finance.accounts.view`; query `type`, `status`, `q`, `withBalances`). The bursar and principal default roles hold that key. `accountId` on a record is **optional**; the cash or bank default account is used when omitted, so a picker is optional, not required.
- **F9. Open, product decision.** There is still no family route for an invoice's line items; the staff detail route is staff-only. The web (#68) treats the list row as the invoice. Missing evidence: a decision on whether families should see line items.

## 10. Implementation slices (current state)

1. Foundations: **built** (#67). 
2. Family read side: **built** (#68); runtime behaviour untested here.
3. Online payment: not built. The verify response is now known (`{payment, state}`); it needs the new `online/initialize` and `online/verify` service, the `pending` state handling, and removal of the dead `pay-invoice-dialog`.
4. Staff invoicing (structures, generate, edit, issue, void, adjustments): not built; buildable on the confirmed contract.
5. Staff payments (record with preview, confirm, reject, reverse, credit, refunds): not built; F8 no longer blocks it.
6. Reports and the finance dashboard: not built.
