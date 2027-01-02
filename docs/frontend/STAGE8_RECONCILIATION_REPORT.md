# Stage 8 frontend/API reconciliation report (issue #231)

Baseline: `refactor/modules` @ `0afa40034fd45a8e834f57f81b8074d23b5b2b29`. Branch: `stage8/frontend-api-reconciliation`.
Inventory (state at baseline): `STAGE8_ROUTE_API_INVENTORY.md`. Roadmap read: `docs/frontend/ROADMAP.md`, `CONTRACT_AUDIT.md`. A "master roadmap" naming Stage 8 was not found in the repository.

## Fixed
| Flow | Was | Now |
|---|---|---|
| Mark notification read | `PATCH /notifications/:id/read` | `PATCH /notifications/me/:recipientId/read` |
| Deactivate student | `DELETE /students/:id` | `POST /students/:id/deactivate` |
| Letterhead upload | `/school/settings/letterhead` | `/school-settings/letterhead`, reads `reportCardLetterheadUrl` |
| Feedback update | `PUT /feedback/:id` | `PATCH .../respond` or `.../status`; failures now surface |
| Admin password reset | `/super-admin/...` | `POST /users/schools/:id/admin/reset-password` |
| Impersonation | `/super-admin/...`, no reason | `POST /platform/schools/:id/impersonate` with the required reason (new small dialog) |
| Platform user deactivate | `DELETE /super-admin/users/:id` | `POST /users/:id/deactivate` |
| Top defaulters | `/fees/defaulters` | `/fees/reports/defaulters`, ageing rows mapped |
| "Remind all" button | `/fees/defaulters/ping` (no route) | removed |

## Correction (2027-01-02)
An earlier version said `report-cards/exports*` and `report-cards/template-assignments*` had no backend. **That was wrong.** Both exist as nested routers in `report-card.routes.ts`; the inventory script did not follow nested routers. Those screens stay enabled. The corrected scan finds 512 backend routes (was 505).

## Open: needs an owner decision
- Grade entry pages: the sheet-based client exists but no page uses it. Moving them is a screen rebuild. Is that in Stage 8?
- Platform stats, MRR trend, school activity and the users list have no like-for-like backend response.

## Open: still to do
- Fees: class invoicing, copy-from-class, record payment, waive.
- Student/guardian grade views; grading configuration tab; quick-entry bulk create.
- Users list (still `/super-admin/users`, so the deactivate button is not reachable until this is fixed).
- Finance dashboard never loads defaulters (no term passed; already so at baseline).
- Payload/response parity for path-matched calls, and role/tenant/entitlement parity: **not yet verified**.

## Checks
`typecheck:web` pass; `test:web` pass; `lint:web` 0 errors. `build:web` fails in the sandbox (Google Fonts unreachable); see CI. API tests not run (no API code changed). Nothing was run against a live backend.
