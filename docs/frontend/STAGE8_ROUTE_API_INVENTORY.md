# Stage 8 route / API contract inventory

Baseline: `refactor/modules` @ `0afa40034fd45a8e834f57f81b8074d23b5b2b29`. Regenerated with nested routers included; web calls reflect `0a7ef3ba`. Static analysis of the source (TypeScript AST and import graph). Nothing was run against a live API.

**Status values:** PATH-OK = method and path exist (request/response shape and roles NOT yet verified). MISMATCH = reachable from a page, no such backend route. DEAD = no such route, no reachable caller found. UNUSED = route exists, no reachable caller found.

**Limits:** page mapping is by component reachability, so it can over-list. Layout-level calls (session, notification bell, platform info) are not repeated per page.

## 1. Page → API

| Page | Calls (✗ = mismatch) |
|---|---|
| `/(auth)/accept-invite` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/validate<br>POST /auth/invite/accept<br>GET /platform/settings<br>GET /users/me<br>GET /users/me/permissions |
| `/(auth)/admin-login` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/resend-otp<br>POST /auth/mfa/enrol/start<br>POST /auth/mfa/enrol/confirm<br>POST /auth/mfa/verify<br>POST /auth/invite/accept<br>GET /platform/settings<br>GET /users/me<br>GET /users/me/permissions |
| `/(auth)/change-password` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /platform/settings<br>GET /users/me<br>GET /users/me/permissions<br>PUT /users/me/password |
| `/(auth)/forgot-password` | POST /auth/forgot-password<br>GET /platform/settings |
| `/(auth)/impersonate-entry` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/exchange-impersonation-token<br>POST /auth/invite/accept<br>GET /users/me<br>GET /users/me/permissions |
| `/(auth)/login` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/resend-otp<br>POST /auth/mfa/enrol/start<br>POST /auth/mfa/enrol/confirm<br>POST /auth/mfa/verify<br>POST /auth/invite/accept<br>GET /platform/settings<br>GET /users/me<br>GET /users/me/permissions |
| `/(auth)/portal-login` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/resend-otp<br>POST /auth/invite/accept<br>GET /schools/public/:p<br>GET /users/me<br>GET /users/me/permissions |
| `/(auth)/register` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /platform/settings<br>GET /users/me<br>GET /users/me/permissions |
| `/(auth)/reset-password` | POST /auth/reset-password<br>GET /platform/settings |
| `/(auth)/verify-email` | POST /auth/verify-email<br>POST /auth/resend-otp<br>GET /platform/settings |
| `/(dashboard)/family/children/[id]` | GET /attendance<br>POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /classes/:p/subjects<br>GET /guardians/me/children<br>✗ GET /grades/my-children<br>GET /report-cards/:p<br>GET /report-cards<br>GET /report-cards/:p/document/download<br>GET /sessions/current<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/family/children` | GET /attendance<br>GET /attendance/summary<br>POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /fees/my/children<br>GET /guardians/me/children<br>GET /sessions/current<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/family/fees` | GET /fees/my/children<br>GET /fees/my/invoices<br>GET /fees/my/invoices/:p/payments<br>GET /payments/my/:p/receipt<br>POST /payments/online/initialize |
| `/(dashboard)/family/fees/statement` | GET /fees/my/children<br>GET /fees/my/statement/:p |
| `/(dashboard)/family/notifications` | GET /notifications/me<br>PATCH /notifications/me/:p/read<br>PATCH /notifications/me/read-all |
| `/(dashboard)/family/payments` | GET /fees/my/children<br>GET /payments/my<br>GET /payments/my/:p/receipt<br>GET /payments/online/verify/:p |
| `/(dashboard)/family/report-cards/[id]` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /report-cards/:p<br>GET /report-cards/:p/document/download<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/family/report-cards` | GET /attendance<br>POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /guardians/me/children<br>GET /report-cards/:p<br>GET /report-cards<br>GET /report-cards/:p/document/download<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/finance/dashboard` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /fees/invoices<br>GET /fees/reports/defaulters<br>GET /payments<br>GET /sessions/current<br>GET /subscriptions/invoices<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/finance/fees` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /classes<br>GET /fees/types<br>POST /fees/types<br>GET /fees/invoices<br>✗ POST /fees/invoices/class<br>✗ POST /fees/invoices/:p/record-payment<br>✗ PATCH /fees/invoices/:p/waive<br>GET /fees/reports/defaulters<br>GET /sessions<br>GET /sessions/current<br>GET /subscriptions/invoices<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/finance/payments` | GET /payments |
| `/(dashboard)/home` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/insights/attendance` | GET /attendance<br>GET /attendance/classes/:p/register<br>GET /classes |
| `/(dashboard)/insights/grades` | GET /classes<br>GET /classes/:p/subjects<br>GET /classes/subjects/all<br>GET /enrolments<br>GET /grades<br>GET /sessions/current<br>GET /students |
| `/(dashboard)/insights/overview` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /schools/dashboard<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/learning/attendance` | GET /attendance<br>GET /attendance/summary<br>GET /sessions/current<br>GET /students/me |
| `/(dashboard)/learning/dashboard` | GET /attendance<br>GET /attendance/summary<br>POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /fees/my/children<br>✗ GET /grades/me<br>GET /sessions/current<br>GET /students/me<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/learning/fees` | GET /fees/my/children<br>GET /fees/my/invoices<br>GET /fees/my/invoices/:p/payments<br>GET /fees/my/statement/:p |
| `/(dashboard)/learning/grades` | GET /attendance<br>✗ GET /grades/me<br>GET /sessions/current |
| `/(dashboard)/learning/report-cards/[id]` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /report-cards/:p<br>GET /report-cards/:p/document/download<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/learning/report-cards` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /report-cards/:p<br>GET /report-cards<br>GET /report-cards/:p/document/download<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/announcements` | GET /notifications/school<br>POST /notifications/school |
| `/(dashboard)/school/attendance` | GET /attendance<br>GET /attendance/classes/:p/register<br>POST /attendance/classes/:p<br>POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /classes<br>GET /staff/me/classes<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/classes/[id]` | GET /classes<br>DELETE /classes/:p<br>PUT /classes/:p/class-teacher<br>GET /classes/:p/subjects<br>POST /classes/:p/subjects<br>PATCH /classes/:p/subjects/:p/clear-override<br>DELETE /classes/:p/subjects/:p<br>GET /classes/subjects/all<br>GET /classes/:p<br>PUT /classes/:p/progression<br>POST /classes/:p/subjects/bulk-assign<br>GET /enrolments<br>POST /enrolments/bulk<br>PUT /enrolments/:p<br>GET /sessions/current<br>GET /staff<br>GET /staff/:p<br>GET /students |
| `/(dashboard)/school/classes` | GET /classes<br>POST /classes<br>GET /sessions/current |
| `/(dashboard)/school/dashboard` | GET /schools/setup-checklist<br>GET /schools/dashboard |
| `/(dashboard)/school/enrolment/promote` | GET /enrolments/promotion-preview<br>POST /enrolments/promote<br>GET /sessions<br>GET /sessions/current |
| `/(dashboard)/school/fees/[id]` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /fees/invoices/:p<br>PUT /fees/invoices/:p<br>✗ POST /fees/invoices/:p/record-payment<br>✗ PATCH /fees/invoices/:p/waive<br>GET /fees/invoices/:p/payments<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/fees` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /classes<br>GET /fees/types<br>POST /fees/types<br>GET /fees/invoices<br>✗ POST /fees/invoices/class<br>✗ POST /fees/invoices/:p/record-payment<br>✗ PATCH /fees/invoices/:p/waive<br>GET /fees/reports/defaulters<br>GET /sessions<br>GET /sessions/current<br>GET /subscriptions/invoices<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/grades` | GET /classes<br>GET /classes/:p/subjects<br>GET /classes/subjects/all<br>GET /enrolments<br>GET /grades<br>✗ POST /grades/bulk<br>✗ POST /grades/publish<br>GET /sessions/current<br>GET /students |
| `/(dashboard)/school/guardians/[id]` | GET /guardians/:p<br>PUT /guardians/:p<br>POST /guardians/:p/link<br>GET /students |
| `/(dashboard)/school/guardians/new` | POST /guardians<br>GET /students |
| `/(dashboard)/school/guardians` | GET /guardians |
| `/(dashboard)/school/notifications` | GET /notifications/me<br>PATCH /notifications/me/:p/read<br>PATCH /notifications/me/read-all |
| `/(dashboard)/school/payments` | GET /payments |
| `/(dashboard)/school/report-cards` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /classes<br>GET /report-cards<br>POST /report-cards/generate<br>POST /report-cards/publish<br>PUT /report-cards/:p/remarks<br>GET /report-cards/:p<br>GET /report-cards/:p/document/download<br>POST /report-cards/exports<br>GET /report-cards/exports/:p<br>GET /report-cards/exports/:p/download<br>POST /report-cards/exports/:p/retry<br>GET /sessions<br>GET /sessions/current<br>GET /staff/me/classes<br>GET /subscriptions<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/report-desk` | GET /report-cards/desk/overview<br>GET /report-cards/desk/queue<br>GET /report-cards/:p/review/workspace<br>GET /report-cards/:p/review/clarifications<br>POST /report-cards/:p/review/submit<br>POST /report-cards/:p/review/correct<br>POST /report-cards/:p/review/recall<br>POST /report-cards/:p/review/claim<br>POST /report-cards/:p/review/approve<br>POST /report-cards/:p/review/return<br>POST /report-cards/:p/review/return-approved<br>POST /report-cards/:p/review/reassign<br>POST /report-cards/:p/review/clarify<br>GET /sessions |
| `/(dashboard)/school/settings` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /classes<br>GET /fees/invoices<br>✗ GET /grades/config<br>✗ PUT /grades/config<br>GET /schools/banks<br>POST /schools/payment-setup/verify<br>GET /plans<br>GET /report-cards/template-assignments<br>PUT /report-cards/template-assignments<br>DELETE /report-cards/template-assignments/:p<br>GET /roles<br>GET /permissions<br>GET /school-settings<br>PUT /school-settings<br>POST /school-settings/stamp<br>POST /school-settings/signature<br>POST /school-settings/letterhead<br>GET /schools<br>PUT /schools<br>POST /schools/logo<br>POST /schools/payment-setup<br>GET /sessions<br>POST /sessions<br>PUT /sessions/:p/set-current<br>POST /sessions/terms<br>PUT /sessions/terms/:p/set-current<br>GET /subscriptions<br>POST /subscriptions/preview<br>POST /subscriptions/change-plan<br>GET /subscriptions/verify<br>GET /subscriptions/invoices<br>POST /subscriptions/invoices/:p/pay<br>POST /subscriptions/downgrade<br>DELETE /subscriptions/downgrade<br>POST /subscriptions/cancel<br>POST /subscriptions/resume<br>PUT /subscriptions/auto-renew<br>DELETE /subscriptions/payment-methods/:p<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/staff/[id]` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /enrolments<br>GET /sessions/current<br>GET /staff/:p<br>PUT /staff/:p<br>POST /staff/:p/deactivate<br>POST /staff/:p/reactivate<br>PUT /staff/:p/branches<br>PUT /staff/:p/roles<br>POST /staff/:p/invite<br>GET /staff/assignable-roles<br>GET /staff/assignable-branches<br>GET /staff/:p/assignments<br>GET /students<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/staff/new` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>POST /staff<br>GET /staff/assignable-roles<br>GET /staff/assignable-branches<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/staff` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /staff<br>POST /staff/:p/deactivate<br>POST /staff/:p/reactivate<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/school/students/[id]` | GET /attendance<br>GET /attendance/summary<br>GET /classes<br>GET /classes/:p/subjects<br>GET /classes/subjects/all<br>GET /enrolments<br>GET /fees/invoices<br>✗ POST /fees/invoices/copy-from-class<br>GET /grades<br>GET /guardians<br>POST /guardians/:p/link<br>GET /sessions/current<br>GET /students/:p<br>PUT /students/:p<br>POST /students/:p/deactivate<br>POST /students/:p/photo<br>GET /subscriptions/invoices |
| `/(dashboard)/school/students/new` | POST /students |
| `/(dashboard)/school/students` | GET /classes<br>GET /sessions/current<br>GET /students<br>POST /students/import<br>✗ POST /students/bulk-create |
| `/(dashboard)/school/subjects/[id]` | GET /classes<br>GET /classes/:p/subjects<br>POST /classes/:p/subjects<br>GET /classes/subjects/all<br>PUT /classes/subjects/:p/default-teacher<br>GET /sessions/current<br>GET /staff |
| `/(dashboard)/school/subjects` | GET /classes/subjects/all<br>POST /classes/subjects |
| `/(dashboard)/settings` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /users/me<br>GET /users/me/permissions<br>PUT /users/me<br>PUT /users/me/password |
| `/(dashboard)/teaching/attendance` | GET /attendance<br>GET /attendance/classes/:p/register<br>POST /attendance/classes/:p<br>POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /classes<br>GET /staff/me/classes<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/teaching/classes` | GET /staff/me/classes |
| `/(dashboard)/teaching/dashboard` | GET /attendance<br>GET /attendance/classes/:p/register<br>POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /sessions/current<br>GET /staff/me/classes<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/teaching/grades` | GET /enrolments<br>GET /grades<br>✗ POST /grades/bulk<br>✗ POST /grades/publish<br>GET /sessions/current<br>GET /staff/me/classes<br>GET /students |
| `/(dashboard)/teaching/notifications` | GET /notifications/me<br>PATCH /notifications/me/:p/read<br>PATCH /notifications/me/read-all |
| `/(dashboard)/teaching/report-cards` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /classes<br>GET /report-cards<br>POST /report-cards/generate<br>POST /report-cards/publish<br>PUT /report-cards/:p/remarks<br>GET /report-cards/:p<br>GET /report-cards/:p/document/download<br>POST /report-cards/exports<br>GET /report-cards/exports/:p<br>GET /report-cards/exports/:p/download<br>POST /report-cards/exports/:p/retry<br>GET /sessions<br>GET /sessions/current<br>GET /staff/me/classes<br>GET /subscriptions<br>GET /users/me<br>GET /users/me/permissions |
| `/(dashboard)/teaching/report-desk` | GET /report-cards/desk/overview<br>GET /report-cards/desk/queue<br>GET /report-cards/:p/review/workspace<br>GET /report-cards/:p/review/clarifications<br>POST /report-cards/:p/review/submit<br>POST /report-cards/:p/review/correct<br>POST /report-cards/:p/review/recall<br>POST /report-cards/:p/review/claim<br>POST /report-cards/:p/review/approve<br>POST /report-cards/:p/review/return<br>POST /report-cards/:p/review/return-approved<br>POST /report-cards/:p/review/reassign<br>POST /report-cards/:p/review/clarify<br>GET /sessions |
| `/(marketing)` | no direct API call found (static or indirect) |
| `/(marketing)/pricing` | GET /plans |
| `/(super-admin)/dashboard` | POST /platform/schools<br>GET /platform/schools<br>✗ GET /super-admin/stats<br>✗ GET /super-admin/stats/mrr-trend<br>POST /platform/schools/:p/impersonate |
| `/(super-admin)/feedback` | GET /feedback<br>PATCH /feedback/:p/respond<br>PATCH /feedback/:p/status |
| `/(super-admin)/notifications` | GET /notifications/platform<br>POST /notifications/platform<br>GET /platform/schools |
| `/(super-admin)/plans` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /platform/plans<br>GET /platform/plans/:p<br>POST /platform/plans<br>PUT /platform/plans/:p<br>PUT /platform/plans/:p/entitlements<br>PUT /platform/plans/:p/deactivate<br>PUT /platform/plans/:p/reactivate<br>POST /platform/plans/:p/clone<br>GET /users/me<br>GET /users/me/permissions |
| `/(super-admin)/schools/[id]` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /platform/plans<br>GET /platform/subscriptions/:p<br>PUT /platform/subscriptions/:p/plan<br>PUT /platform/subscriptions/:p/extend<br>GET /platform/schools/:p<br>PUT /platform/schools/:p/suspend<br>PUT /platform/schools/:p/reactivate<br>GET /platform/schools/:p/documents<br>PUT /platform/schools/documents/:p/approve<br>PUT /platform/schools/documents/:p/reject<br>✗ GET /super-admin/schools/:p/activity<br>POST /users/schools/:p/admin/reset-password<br>POST /platform/schools/:p/impersonate<br>GET /users/me<br>GET /users/me/permissions |
| `/(super-admin)/schools` | GET /platform/schools |
| `/(super-admin)/security` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/mfa/recovery-codes<br>POST /auth/mfa/admins/:p/grant<br>POST /auth/invite/accept<br>GET /users<br>GET /users/me<br>GET /users/me/permissions |
| `/(super-admin)/setting` | GET /platform/settings<br>PUT /platform/settings<br>POST /platform/settings/logo<br>DELETE /platform/settings/logo |
| `/(super-admin)/subscriptions` | POST /auth/login<br>POST /auth/register<br>POST /auth/logout<br>POST /auth/invite/accept<br>GET /platform/plans<br>GET /platform/subscriptions<br>GET /platform/subscriptions/stats<br>PUT /platform/subscriptions/:p/plan<br>PUT /platform/subscriptions/:p/extend<br>GET /platform/subscriptions/invoices<br>PUT /platform/subscriptions/invoices/:p/void<br>PUT /platform/subscriptions/invoices/:p/mark-paid<br>GET /users/me<br>GET /users/me/permissions |
| `/(super-admin)/users` | ✗ GET /super-admin/users<br>POST /users/:p/deactivate |
| `/billing/callback` | no direct API call found (static or indirect) |
| `/maintenance` | GET /platform/settings |
| `/onboarding/setup` | GET /classes<br>POST /classes<br>GET /classes/subjects/all<br>POST /classes/subjects<br>GET /schools/banks<br>POST /schools/payment-setup/verify<br>GET /school-settings<br>PUT /school-settings<br>GET /schools<br>PUT /schools<br>GET /schools/documents<br>POST /schools/documents<br>POST /schools/payment-setup<br>GET /sessions/current<br>POST /sessions<br>PUT /sessions/:p/set-current<br>POST /sessions/terms<br>PUT /sessions/terms/:p/set-current<br>GET /students<br>POST /students/import<br>✗ POST /students/bulk-create<br>GET /platform/settings |

## 2. Web call → backend contract

| Status | Web call | Web symbol (file) | Backend route (file) | Permission / persona | DTO |
|---|---|---|---|---|---|
| MISMATCH | POST /fees/invoices/:p/record-payment | `feeApi.recordPayment` (features/fees/services/fee.api.ts:88) | — | — | — |
| MISMATCH | PATCH /fees/invoices/:p/waive | `feeApi.waiveInvoice` (features/fees/services/fee.api.ts:96) | — | — | — |
| MISMATCH | POST /fees/invoices/class | `feeApi.invoiceClass` (features/fees/services/fee.api.ts:56) | — | — | — |
| MISMATCH | POST /fees/invoices/copy-from-class | `feeApi.copyFromClass` (features/fees/services/fee.api.ts:59) | — | — | — |
| MISMATCH | POST /grades/bulk | `gradeApi.bulkEnter` (features/grades/services/grade.api.ts:32) | — | — | — |
| MISMATCH | GET /grades/config | `gradeApi.getConfig` (features/grades/services/grade.api.ts:41) | — | — | — |
| MISMATCH | PUT /grades/config | `gradeApi.updateConfig` (features/grades/services/grade.api.ts:47) | — | — | — |
| MISMATCH | GET /grades/me | `gradeApi.getMyGrades` (features/grades/services/grade.api.ts:44) | — | — | — |
| MISMATCH | GET /grades/my-children | `guardianPortalApi.getMyChildrenGrades` (features/guardians/services/guardian-portal.api.ts:17) | — | — | — |
| MISMATCH | POST /grades/publish | `gradeApi.publish` (features/grades/services/grade.api.ts:38) | — | — | — |
| MISMATCH | POST /students/bulk-create | `studentApi.importRows` (features/students/services/student.api.ts:94) | — | — | — |
| MISMATCH | GET /super-admin/schools/:p/activity | `schoolManagementApi.getActivity` (features/super-admin/services/school-management.api.ts:49) | — | — | — |
| MISMATCH | GET /super-admin/stats | `superAdminApi.getStats` (features/super-admin/services/super-admin.api.ts:8) | — | — | — |
| MISMATCH | GET /super-admin/stats/mrr-trend | `superAdminApi.getMrrTrend` (features/super-admin/services/super-admin.api.ts:11) | — | — | — |
| MISMATCH | GET /super-admin/users | `superAdminApi.listUsers` (features/super-admin/services/super-admin.api.ts:14) | — | — | — |
| DEAD | PUT /fees/invoice-items/:p | `feeApi.updateInvoiceItem` (features/fees/services/fee.api.ts:74) | — | — | — |
| DEAD | DELETE /fees/invoice-items/:p | `feeApi.removeInvoiceItem` (features/fees/services/fee.api.ts:79) | — | — | — |
| DEAD | POST /fees/invoices/bulk | `feeApi.bulkCreateInvoices` (features/fees/services/fee.api.ts:51) | — | — | — |
| DEAD | POST /grades | `gradeApi.enter` (features/grades/services/grade.api.ts:29) | — | — | — |
| DEAD | PUT /grades/:p | `gradeApi.update` (features/grades/services/grade.api.ts:35) | — | — | — |
| DEAD | POST /grades/sheets/:p/:p | `gradesContractApi.transition` (features/grades/services/grades-contract.api.ts:39) | — | — | — |
| DEAD | POST /students/batch | `studentApi.batch` (features/students/services/student.api.ts:43) | — | — | — |
| UNUSED | PUT /attendance/:p | `attendanceApi.update` (features/attendance/services/attendance.api.ts:27) | /attendance/:id → mark (attendance/routes/attendance.routes.ts:27) | attendance.mark | UpdateAttendanceDto |
| UNUSED | GET /attendance/classes/:p/summary | `attendanceApi.classSummary` (features/attendance/services/attendance.api.ts:33) | /attendance/classes/:classId/summary → view (attendance/routes/attendance.routes.ts:25) | attendance.view | — |
| UNUSED | POST /auth/refresh | `authApi.refresh` (features/auth/services/auth.api.ts:37) | /auth/refresh → refreshToken (auth/routes/auth.routes.ts:47) | — | — |
| UNUSED | POST /auth/switch-persona | `authApi.switchPersona` (features/auth/services/auth.api.ts:44) | /auth/switch-persona → switchPersona (auth/routes/auth.routes.ts:58) | — | SwitchPersonaDto |
| UNUSED | PUT /classes/:p | `classApi.update` (features/classes/services/class.api.ts:32) | /classes/:id → manage (classes/routes/class.routes.ts:34) | classes.manage | UpdateClassDto |
| UNUSED | POST /classes/apply-teaching-defaults | `classApi.applyTeachingDefaults` (features/classes/services/class.api.ts:95) | /classes/apply-teaching-defaults → manage (classes/routes/class.routes.ts:26) | classes.manage | — |
| UNUSED | POST /enrolments | `enrolmentApi.enrol` (features/enrolment/services/enrolment.api.ts:26) | /enrolments → enrol (enrolment/routes/enrolment.routes.ts:24) | enrolment.manage | EnrolStudentDto |
| UNUSED | POST /fees/invoices | `feeApi.createInvoice` (features/fees/services/fee.api.ts:46) | /fees/invoices → create (fees/routes/fee-invoice.routes.ts:36) | — | CreateInvoiceDto |
| UNUSED | GET /grades | `gradesContractApi.results` (features/grades/services/grades-contract.api.ts:44) | /grades → grades (grades/routes/grades-sheets.routes.ts:21) | — | — |
| UNUSED | GET /grades/scales | `gradesContractApi.scales` (features/grades/services/grades-contract.api.ts:46) | /grades/scales → scales (grades/routes/grades-setup.routes.ts:22) | grades.view | — |
| UNUSED | PUT /grades/scales/:p | `gradesContractApi.saveScale` (features/grades/services/grades-contract.api.ts:48) | /grades/scales/:level → saveScale (grades/routes/grades-setup.routes.ts:23) | grades.config;grading.custom | SaveScaleDto |
| UNUSED | DELETE /grades/scales/:p | `gradesContractApi.removeScale` (features/grades/services/grades-contract.api.ts:50) | /grades/scales/:level → deleteScale (grades/routes/grades-setup.routes.ts:24) | grades.config | — |
| UNUSED | GET /grades/schemes | `gradesContractApi.schemes` (features/grades/services/grades-contract.api.ts:47) | /grades/schemes → schemes (grades/routes/grades-setup.routes.ts:26) | grades.view | — |
| UNUSED | PUT /grades/schemes/:p | `gradesContractApi.saveScheme` (features/grades/services/grades-contract.api.ts:49) | /grades/schemes/:level → saveScheme (grades/routes/grades-setup.routes.ts:27) | grades.config | SaveSchemeDto |
| UNUSED | DELETE /grades/schemes/:p | `gradesContractApi.removeScheme` (features/grades/services/grades-contract.api.ts:51) | /grades/schemes/:level → deleteScheme (grades/routes/grades-setup.routes.ts:28) | grades.config | — |
| UNUSED | GET /grades/sheets | `gradesContractApi.listSheets` (features/grades/services/grades-contract.api.ts:30) | /grades/sheets → sheets (grades/routes/grades-sheets.routes.ts:22) | — | — |
| UNUSED | GET /grades/sheets/:p | `gradesContractApi.sheet` (features/grades/services/grades-contract.api.ts:33) | /grades/sheets/:classSubjectId → sheet (grades/routes/grades-sheets.routes.ts:23) | — | — |
| UNUSED | POST /grades/sheets/:p/reopen | `gradesContractApi.reopen` (features/grades/services/grades-contract.api.ts:42) | /grades/sheets/:classSubjectId/reopen → move (grades/routes/grades-sheets.routes.ts:30) | grades.approve, grades.reopen | ReopenDto |
| UNUSED | PUT /grades/sheets/:p/scores | `gradesContractApi.saveScores` (features/grades/services/grades-contract.api.ts:36) | /grades/sheets/:classSubjectId/scores → saveScores (grades/routes/grades-sheets.routes.ts:24) | — | SaveScoresDto |
| UNUSED | POST /guardians/:p/invite | `guardianApi.invite` (features/guardians/services/guardian.api.ts:35) | /guardians/:id/invite → invite (guardians/routes/guardian.routes.ts:31) | guardians.manage | — |
| UNUSED | POST /guardians/invite/bulk | `guardianApi.bulkInvite` (features/guardians/services/guardian.api.ts:41) | /guardians/invite/bulk → bulkInvite (guardians/routes/guardian.routes.ts:24) | guardians.manage | BulkInviteGuardiansDto |
| UNUSED | PUT /platform/schools/:p/reject | `schoolManagementApi.reject` (features/super-admin/services/school-management.api.ts:28) | /platform/schools/:id/reject → verify (school/routes/school.platform.routes.ts:37) | platform.schools.verify | RejectSchoolDto |
| UNUSED | PUT /platform/schools/:p/verify | `schoolManagementApi.verify` (features/super-admin/services/school-management.api.ts:25) | /platform/schools/:id/verify → verify (school/routes/school.platform.routes.ts:36) | platform.schools.verify | VerifySchoolDto |
| UNUSED | POST /report-cards/:p/document | `reportCardApi.requestDocument` (features/report-cards/services/report-card.api.ts:34) | /report-cards/:id/document → view (report-cards/routes/report-card.routes.ts:57) | report_cards.pdf | — |
| UNUSED | GET /report-cards/:p/document | `reportCardApi.documentStatus` (features/report-cards/services/report-card.api.ts:40) | /report-cards/:id/document → view (report-cards/routes/report-card.routes.ts:58) | report_cards.pdf | — |
| UNUSED | GET /report-cards/:p/history | `reportCardApi.history` (features/report-cards/services/report-card.api.ts:27) | /report-cards/:id/history → view (report-cards/routes/report-card.routes.ts:55) | — | — |
| UNUSED | PUT /sessions/terms/:p | `sessionApi.updateTerm` (features/school/services/session.api.ts:30) | /sessions/terms/:termId → updateTerm (sessions/routes/session.routes.ts:29) | sessions.manage | UpdateTermDto |
| UNUSED | GET /subscriptions/invoices/:p | `billingApi.invoice` (features/subscriptions/services/billing.api.ts:24) | /subscriptions/invoices/:id → getInvoice (subscriptions/routes/billing.routes.ts:27) | billing.view | — |
| UNUSED | GET /subscriptions/payment-methods | `billingApi.paymentMethods` (features/subscriptions/services/billing.api.ts:38) | /subscriptions/payment-methods → listMethods (subscriptions/routes/billing.routes.ts:36) | billing.view | — |
| UNUSED | GET /users/me | `userApi.getProfile` (features/user/services/user.api.ts:20) | /users/me → getProfile (user/routes/user.routes.ts:38) | — | — |
| UNUSED | POST /users/me/avatar | `userApi.uploadAvatar` (features/user/services/user.api.ts:48) | /users/me/avatar → uploadAvatar (user/routes/user.routes.ts:45) | — | — |
| PATH-OK | GET /attendance | `attendanceApi.list` (features/attendance/services/attendance.api.ts:15) | /attendance → view (attendance/routes/attendance.routes.ts:22) | attendance.view | — |
| PATH-OK | POST /attendance/classes/:p | `attendanceApi.submitRegister` (features/attendance/services/attendance.api.ts:24) | /attendance/classes/:classId → mark (attendance/routes/attendance.routes.ts:26) | attendance.mark | SubmitRegisterDto |
| PATH-OK | GET /attendance/classes/:p/register | `attendanceApi.register` (features/attendance/services/attendance.api.ts:21) | /attendance/classes/:classId/register → view (attendance/routes/attendance.routes.ts:24) | attendance.view | — |
| PATH-OK | GET /attendance/summary | `attendanceApi.studentSummary` (features/attendance/services/attendance.api.ts:30) | /attendance/summary → view (attendance/routes/attendance.routes.ts:23) | attendance.view | — |
| PATH-OK | POST /auth/exchange-impersonation-token | `authApi.exchangeImpersonationToken` (features/auth/services/auth.api.ts:48) | /auth/exchange-impersonation-token → exchangeImpersonationToken (auth/routes/auth.routes.ts:51) | — | ImpersonationExchangeDto |
| PATH-OK | POST /auth/forgot-password | `authApi.forgotPassword` (features/auth/services/auth.api.ts:65) | /auth/forgot-password → forgotPassword (auth/routes/auth.routes.ts:33) | — | ForgotPasswordDto |
| PATH-OK | POST /auth/invite/accept | `authApi.acceptInvite` (features/auth/services/auth.api.ts:86) | /auth/invite/accept → acceptInvite (auth/routes/auth.routes.ts:65) | — | AcceptInviteDto |
| PATH-OK | POST /auth/invite/validate | `authApi.validateInvite` (features/auth/services/auth.api.ts:72) | /auth/invite/validate → validateInvite (auth/routes/auth.routes.ts:64) | — | ValidateInviteDto,q |
| PATH-OK | POST /auth/login | `authApi.login` (features/auth/services/auth.api.ts:30) | /auth/login → login (auth/routes/auth.routes.ts:37) | — | LoginDto |
| PATH-OK | POST /auth/logout | `authApi.logout` (features/auth/services/auth.api.ts:40) | /auth/logout → logout (auth/routes/auth.routes.ts:49) | — | — |
| PATH-OK | POST /auth/mfa/admins/:p/grant | `authApi.mfaIssueAdminGrant` (features/auth/services/auth.api.ts:83) | /auth/mfa/admins/:userId/grant (auth/routes/auth.routes.ts:46) | platform.users.manage | MfaCodeDto |
| PATH-OK | POST /auth/mfa/enrol/confirm | `authApi.mfaEnrolConfirm` (features/auth/services/auth.api.ts:77) | /auth/mfa/enrol/confirm (auth/routes/auth.routes.ts:43) | — | MfaEnrolConfirmDto |
| PATH-OK | POST /auth/mfa/enrol/start | `authApi.mfaEnrolStart` (features/auth/services/auth.api.ts:75) | /auth/mfa/enrol/start (auth/routes/auth.routes.ts:42) | — | MfaEnrolStartDto |
| PATH-OK | POST /auth/mfa/recovery-codes | `authApi.mfaRegenerateCodes` (features/auth/services/auth.api.ts:81) | /auth/mfa/recovery-codes (auth/routes/auth.routes.ts:45) | — | MfaCodeDto |
| PATH-OK | POST /auth/mfa/verify | `authApi.mfaVerify` (features/auth/services/auth.api.ts:79) | /auth/mfa/verify (auth/routes/auth.routes.ts:44) | — | MfaVerifyDto |
| PATH-OK | POST /auth/refresh | `` (lib/api/api-client.ts:21) | /auth/refresh → refreshToken (auth/routes/auth.routes.ts:47) | — | — |
| PATH-OK | POST /auth/register | `authApi.register` (features/auth/services/auth.api.ts:33) | /auth/register → register (auth/routes/auth.routes.ts:30) | — | RegisterDto |
| PATH-OK | POST /auth/resend-otp | `authApi.resendOtp` (features/auth/services/auth.api.ts:58) | /auth/resend-otp → resendOtp (auth/routes/auth.routes.ts:32) | — | ResendOtpDto |
| PATH-OK | POST /auth/reset-password | `authApi.resetPassword` (features/auth/services/auth.api.ts:68) | /auth/reset-password → resetPassword (auth/routes/auth.routes.ts:34) | — | ResetPasswordDto |
| PATH-OK | POST /auth/verify-email | `authApi.verifyEmail` (features/auth/services/auth.api.ts:55) | /auth/verify-email → verifyEmail (auth/routes/auth.routes.ts:31) | — | VerifyEmailDto |
| PATH-OK | GET /classes | `classApi.list` (features/classes/services/class.api.ts:21) | /classes → view (classes/routes/class.routes.ts:24) | classes.view | — |
| PATH-OK | POST /classes | `classApi.create` (features/classes/services/class.api.ts:26) | /classes → manage (classes/routes/class.routes.ts:25) | classes.manage | CreateClassDto |
| PATH-OK | DELETE /classes/:p | `classApi.delete` (features/classes/services/class.api.ts:35) | /classes/:id → manage (classes/routes/class.routes.ts:35) | classes.manage | — |
| PATH-OK | GET /classes/:p | `classApi.getById` (features/classes/services/class.api.ts:80) | /classes/:id → view (classes/routes/class.routes.ts:33) | classes.view | — |
| PATH-OK | PUT /classes/:p/class-teacher | `classApi.setClassTeacher` (features/classes/services/class.api.ts:41) | /classes/:id/class-teacher → manage (classes/routes/class.routes.ts:36) | classes.manage | SetClassTeacherDto |
| PATH-OK | PUT /classes/:p/progression | `classApi.setProgression` (features/classes/services/class.api.ts:86) | /classes/:id/progression → manage (classes/routes/class.routes.ts:37) | classes.manage | SetClassProgressionDto |
| PATH-OK | GET /classes/:p/subjects | `classApi.getClassSubjects` (features/classes/services/class.api.ts:47) | /classes/:id/subjects → view (classes/routes/class.routes.ts:39) | classes.view | — |
| PATH-OK | POST /classes/:p/subjects | `classApi.assignSubject` (features/classes/services/class.api.ts:55) | /classes/:id/subjects → manage (classes/routes/class.routes.ts:40) | classes.manage | AssignSubjectDto |
| PATH-OK | DELETE /classes/:p/subjects/:p | `classApi.removeSubject` (features/classes/services/class.api.ts:69) | /classes/:id/subjects/:classSubjectId → manage (classes/routes/class.routes.ts:43) | classes.manage | — |
| PATH-OK | PATCH /classes/:p/subjects/:p/clear-override | `classApi.clearSubjectOverride` (features/classes/services/class.api.ts:61) | /classes/:id/subjects/:classSubjectId/clear-override → manage (classes/routes/class.routes.ts:42) | classes.manage | — |
| PATH-OK | POST /classes/:p/subjects/bulk-assign | `classApi.bulkAssignSubjects` (features/classes/services/class.api.ts:92) | /classes/:id/subjects/bulk-assign → manage (classes/routes/class.routes.ts:41) | classes.manage | BulkAssignSubjectsDto |
| PATH-OK | POST /classes/subjects | `classApi.createSubject` (features/classes/services/class.api.ts:77) | /classes/subjects → manage (classes/routes/class.routes.ts:29) | classes.manage | CreateSubjectDto |
| PATH-OK | PUT /classes/subjects/:p/default-teacher | `classApi.setSubjectDefaultTeacher` (features/classes/services/class.api.ts:100) | /classes/subjects/:id/default-teacher → manage (classes/routes/class.routes.ts:31) | classes.manage | SetSubjectDefaultTeacherDto |
| PATH-OK | GET /classes/subjects/all | `classApi.listSubjects` (features/classes/services/class.api.ts:72) | /classes/subjects/all → view (classes/routes/class.routes.ts:28) | classes.view | — |
| PATH-OK | GET /enrolments | `enrolmentApi.list` (features/enrolment/services/enrolment.api.ts:14) | /enrolments → list (enrolment/routes/enrolment.routes.ts:23) | enrolment.view | — |
| PATH-OK | PUT /enrolments/:p | `enrolmentApi.updateStatus` (features/enrolment/services/enrolment.api.ts:32) | /enrolments/:id → update (enrolment/routes/enrolment.routes.ts:28) | enrolment.manage | UpdateEnrolmentDto |
| PATH-OK | POST /enrolments/bulk | `enrolmentApi.bulkEnrol` (features/enrolment/services/enrolment.api.ts:29) | /enrolments/bulk → bulkEnrol (enrolment/routes/enrolment.routes.ts:25) | enrolment.manage | BulkEnrolDto |
| PATH-OK | POST /enrolments/promote | `promotionApi.promote` (features/enrolment/services/promotion.api.ts:15) | /enrolments/promote → promote (enrolment/routes/enrolment.routes.ts:27) | enrolment.promote | PromoteStudentsDto |
| PATH-OK | GET /enrolments/promotion-preview | `promotionApi.getPreview` (features/enrolment/services/promotion.api.ts:12) | /enrolments/promotion-preview → previewPromotion (enrolment/routes/enrolment.routes.ts:26) | enrolment.promote | — |
| PATH-OK | POST /feedback | `feedbackApi.submit` (features/feedback/services/feedback.api.ts:7) | /feedback → submitFeedback (feedback/routes/feedback.routes.ts:24) | — | SubmitFeedbackDto |
| PATH-OK | GET /feedback | `feedbackManagementApi.list` (features/super-admin/services/feedback-management.api.ts:7) | /feedback → manage (feedback/routes/feedback.routes.ts:39) | platform.feedback.manage | ListFeedbackDto |
| PATH-OK | PATCH /feedback/:p/respond | `feedbackManagementApi.update` (features/super-admin/services/feedback-management.api.ts:13) | /feedback/:id/respond → manage (feedback/routes/feedback.routes.ts:65) | platform.feedback.manage | RespondToFeedbackDto |
| PATH-OK | PATCH /feedback/:p/status | `feedbackManagementApi.update` (features/super-admin/services/feedback-management.api.ts:14) | /feedback/:id/status → manage (feedback/routes/feedback.routes.ts:56) | platform.feedback.manage | UpdateFeedbackStatusDto |
| PATH-OK | GET /fees/invoices | `feeApi.listInvoices` (features/fees/services/fee.api.ts:36) | /fees/invoices → view (fees/routes/fee-invoice.routes.ts:35) | — | — |
| PATH-OK | GET /fees/invoices/:p | `feeApi.getInvoiceById` (features/fees/services/fee.api.ts:41) | /fees/invoices/:id → view (fees/routes/fee-invoice.routes.ts:41) | — | — |
| PATH-OK | PUT /fees/invoices/:p | `feeApi.updateInvoice` (features/fees/services/fee.api.ts:65) | /fees/invoices/:id → create (fees/routes/fee-invoice.routes.ts:43) | — | UpdateDraftInvoiceDto |
| PATH-OK | GET /fees/invoices/:p/payments | `feeApi.getInvoicePayments` (features/fees/services/fee.api.ts:103) | /fees/invoices/:id/payments → view (fees/routes/fee-invoice.routes.ts:42) | payments.view | — |
| PATH-OK | GET /fees/my/children | `familyFeesApi.children` (features/fees/services/family-fees.api.ts:15) | /fees/my/children → myChildren (fees/routes/fee-report.routes.ts:28) | — | — |
| PATH-OK | GET /fees/my/invoices | `familyFeesApi.invoices` (features/fees/services/family-fees.api.ts:18) | /fees/my/invoices → myInvoices (fees/routes/fee-report.routes.ts:29) | — | — |
| PATH-OK | GET /fees/my/invoices/:p/payments | `familyFeesApi.invoicePayments` (features/fees/services/family-fees.api.ts:21) | /fees/my/invoices/:id/payments → myInvoicePayments (fees/routes/fee-report.routes.ts:30) | — | — |
| PATH-OK | GET /fees/my/statement/:p | `familyFeesApi.statement` (features/fees/services/family-fees.api.ts:24) | /fees/my/statement/:studentId → myStatement (fees/routes/fee-report.routes.ts:31) | — | — |
| PATH-OK | GET /fees/reports/defaulters | `feeApi.getDefaulters` (features/fees/services/fee.api.ts:110) | /fees/reports/defaulters → defaulters (fees/routes/fee-report.routes.ts:25) | — | — |
| PATH-OK | GET /fees/types | `feeApi.listFeeTypes` (features/fees/services/fee.api.ts:23) | /fees/types → listTypes (fees/routes/fee-setup.routes.ts:34) | — | — |
| PATH-OK | POST /fees/types | `feeApi.createFeeType` (features/fees/services/fee.api.ts:28) | /fees/types → createType (fees/routes/fee-setup.routes.ts:35) | — | CreateFeeTypeDto |
| PATH-OK | GET /grades | `gradeApi.list` (features/grades/services/grade.api.ts:17) | /grades → grades (grades/routes/grades-sheets.routes.ts:21) | — | — |
| PATH-OK | GET /guardians | `guardianApi.list` (features/guardians/services/guardian.api.ts:16) | /guardians → list (guardians/routes/guardian.routes.ts:26) | guardians.view | — |
| PATH-OK | POST /guardians | `guardianApi.create` (features/guardians/services/guardian.api.ts:29) | /guardians → create (guardians/routes/guardian.routes.ts:27) | guardians.manage | CreateGuardianDto |
| PATH-OK | GET /guardians/:p | `guardianApi.getById` (features/guardians/services/guardian.api.ts:26) | /guardians/:id → get (guardians/routes/guardian.routes.ts:29) | guardians.view | — |
| PATH-OK | PUT /guardians/:p | `guardianApi.update` (features/guardians/services/guardian.api.ts:32) | /guardians/:id → update (guardians/routes/guardian.routes.ts:30) | guardians.manage | UpdateGuardianDto |
| PATH-OK | POST /guardians/:p/link | `guardianApi.link` (features/guardians/services/guardian.api.ts:38) | /guardians/:id/link → link (guardians/routes/guardian.routes.ts:32) | guardians.manage | LinkGuardianDto |
| PATH-OK | GET /guardians/me/children | `guardianPortalApi.getMyChildren` (features/guardians/services/guardian-portal.api.ts:14) | /guardians/me/children → myChildren (guardians/routes/guardian.routes.ts:23) | GUARDIAN | — |
| PATH-OK | GET /notifications/me | `notificationApi.getMyNotifications` (features/notifications/services/notification.api.ts:27) | /notifications/me → getMyNotifications (notifications/routes/notification.routes.ts:33) | STAFF, STUDENT, GUARDIAN | ListNotificationsDto |
| PATH-OK | PATCH /notifications/me/:p/read | `notificationApi.markAsRead` (features/notifications/services/notification.api.ts:30) | /notifications/me/:recipientId/read → markNotificationRead (notifications/routes/notification.routes.ts:35) | STAFF, STUDENT, GUARDIAN | — |
| PATH-OK | PATCH /notifications/me/read-all | `notificationApi.markAllAsRead` (features/notifications/services/notification.api.ts:33) | /notifications/me/read-all → markAllNotificationsRead (notifications/routes/notification.routes.ts:34) | STAFF, STUDENT, GUARDIAN | — |
| PATH-OK | GET /notifications/platform | `platformNotificationApi.list` (features/super-admin/services/platform-notification.api.ts:12) | /notifications/platform → view (notifications/routes/notification.routes.ts:40) | platform.notifications.view | ListNotificationsDto |
| PATH-OK | POST /notifications/platform | `platformNotificationApi.send` (features/super-admin/services/platform-notification.api.ts:15) | /notifications/platform → send (notifications/routes/notification.routes.ts:41) | platform.notifications.send | SendPlatformNotificationDto |
| PATH-OK | GET /notifications/school | `notificationApi.list` (features/notifications/services/notification.api.ts:14) | /notifications/school → view (notifications/routes/notification.routes.ts:30) | — | ListNotificationsDto |
| PATH-OK | POST /notifications/school | `notificationApi.send` (features/notifications/services/notification.api.ts:24) | /notifications/school → send (notifications/routes/notification.routes.ts:31) | — | SendSchoolNotificationDto |
| PATH-OK | GET /payments | `paymentApi.list` (features/payments/services/payment.api.ts:14) | /payments → list (payments/routes/payment.routes.ts:41) | — | — |
| PATH-OK | GET /payments/my | `familyPaymentsApi.list` (features/payments/services/family-payments.api.ts:12) | /payments/my → myPayments (payments/routes/payment.routes.ts:44) | — | — |
| PATH-OK | GET /payments/my/:p/receipt | `familyPaymentsApi.receipt` (features/payments/services/family-payments.api.ts:17) | /payments/my/:id/receipt → myReceipt (payments/routes/payment.routes.ts:45) | — | — |
| PATH-OK | POST /payments/online/initialize | `onlinePaymentApi.initialize` (features/payments/services/online-payment.api.ts:13) | /payments/online/initialize → initializeOnline (payments/routes/payment.routes.ts:46) | — | InitializeOnlinePaymentDto |
| PATH-OK | GET /payments/online/verify/:p | `onlinePaymentApi.verify` (features/payments/services/online-payment.api.ts:16) | /payments/online/verify/:reference → verifyOnline (payments/routes/payment.routes.ts:47) | — | — |
| PATH-OK | GET /permissions | `roleApi.permissionCatalog` (features/school/services/role.api.ts:7) | /permissions → permissions (roles/routes/roles.routes.ts:31) | roles.view | — |
| PATH-OK | GET /plans | `plansApi.listPublic` (features/plans/services/plans.api.ts:7) | /plans → getPlans (plans/routes/plan.routes.ts:12) | — | — |
| PATH-OK | GET /platform/plans | `planAdminApi.list` (features/plans/services/plan-admin.api.ts:6) | /platform/plans → list (plans/routes/plan.platform.routes.ts:13) | platform.plans.view | — |
| PATH-OK | POST /platform/plans | `planAdminApi.create` (features/plans/services/plan-admin.api.ts:8) | /platform/plans → create (plans/routes/plan.platform.routes.ts:14) | platform.plans.manage | CreatePlanDto |
| PATH-OK | GET /platform/plans/:p | `planAdminApi.get` (features/plans/services/plan-admin.api.ts:7) | /platform/plans/:id → get (plans/routes/plan.platform.routes.ts:16) | platform.plans.view | — |
| PATH-OK | PUT /platform/plans/:p | `planAdminApi.update` (features/plans/services/plan-admin.api.ts:9) | /platform/plans/:id → update (plans/routes/plan.platform.routes.ts:17) | platform.plans.manage | UpdatePlanDto |
| PATH-OK | POST /platform/plans/:p/clone | `planAdminApi.clone` (features/plans/services/plan-admin.api.ts:13) | /platform/plans/:id/clone → clone (plans/routes/plan.platform.routes.ts:21) | platform.plans.manage | ClonePlanDto |
| PATH-OK | PUT /platform/plans/:p/deactivate | `planAdminApi.deactivate` (features/plans/services/plan-admin.api.ts:11) | /platform/plans/:id/deactivate → deactivate (plans/routes/plan.platform.routes.ts:19) | platform.plans.manage | — |
| PATH-OK | PUT /platform/plans/:p/entitlements | `planAdminApi.setEntitlements` (features/plans/services/plan-admin.api.ts:10) | /platform/plans/:id/entitlements → setEntitlements (plans/routes/plan.platform.routes.ts:18) | platform.plans.manage | SetEntitlementsDto |
| PATH-OK | PUT /platform/plans/:p/reactivate | `planAdminApi.reactivate` (features/plans/services/plan-admin.api.ts:12) | /platform/plans/:id/reactivate → reactivate (plans/routes/plan.platform.routes.ts:20) | platform.plans.manage | — |
| PATH-OK | POST /platform/schools | `schoolManagementApi.create` (features/super-admin/services/school-management.api.ts:16) | /platform/schools → create (school/routes/school.platform.routes.ts:21) | platform.schools.create | CreateSchoolDto |
| PATH-OK | GET /platform/schools | `schoolManagementApi.list` (features/super-admin/services/school-management.api.ts:19) | /platform/schools → view (school/routes/school.platform.routes.ts:20) | platform.schools.view | — |
| PATH-OK | GET /platform/schools/:p | `schoolManagementApi.getById` (features/super-admin/services/school-management.api.ts:22) | /platform/schools/:id → view (school/routes/school.platform.routes.ts:33) | platform.schools.view | — |
| PATH-OK | GET /platform/schools/:p/documents | `schoolManagementApi.getSchoolDocuments` (features/super-admin/services/school-management.api.ts:37) | /platform/schools/:id/documents → documents (school/routes/school.platform.routes.ts:35) | platform.schools.documents | — |
| PATH-OK | POST /platform/schools/:p/impersonate | `superAdminApi.impersonateSchool` (features/super-admin/services/super-admin.api.ts:25) | /platform/schools/:id/impersonate → impersonate (school/routes/school.platform.routes.ts:32) | platform.schools.impersonate | — |
| PATH-OK | PUT /platform/schools/:p/reactivate | `schoolManagementApi.activate` (features/super-admin/services/school-management.api.ts:34) | /platform/schools/:id/reactivate → suspend (school/routes/school.platform.routes.ts:39) | platform.schools.suspend | — |
| PATH-OK | PUT /platform/schools/:p/suspend | `schoolManagementApi.suspend` (features/super-admin/services/school-management.api.ts:31) | /platform/schools/:id/suspend → suspend (school/routes/school.platform.routes.ts:38) | platform.schools.suspend | SuspendSchoolDto |
| PATH-OK | PUT /platform/schools/documents/:p/approve | `schoolManagementApi.approveDocument` (features/super-admin/services/school-management.api.ts:40) | /platform/schools/documents/:documentId/approve → verify (school/routes/school.platform.routes.ts:29) | platform.schools.verify | — |
| PATH-OK | PUT /platform/schools/documents/:p/reject | `schoolManagementApi.rejectDocument` (features/super-admin/services/school-management.api.ts:43) | /platform/schools/documents/:documentId/reject → verify (school/routes/school.platform.routes.ts:30) | platform.schools.verify | RejectDocumentDto |
| PATH-OK | GET /platform/settings | `platformSettingsApi.get` (features/super-admin/services/platform-settings.api.ts:7) | /platform/settings → getSettings (platform-settings/routes/platform-settings.route.ts:26) | — | — |
| PATH-OK | PUT /platform/settings | `platformSettingsApi.update` (features/super-admin/services/platform-settings.api.ts:10) | /platform/settings → updateSettings (platform-settings/routes/platform-settings.route.ts:33) | platform.settings.manage | UpdatePlatformSettingsDto |
| PATH-OK | POST /platform/settings/logo | `platformSettingsApi.uploadLogo` (features/super-admin/services/platform-settings.api.ts:16) | /platform/settings/logo → uploadLogo (platform-settings/routes/platform-settings.route.ts:52) | platform.settings.manage | — |
| PATH-OK | DELETE /platform/settings/logo | `platformSettingsApi.removeLogo` (features/super-admin/services/platform-settings.api.ts:22) | /platform/settings/logo → removeLogo (platform-settings/routes/platform-settings.route.ts:62) | platform.settings.manage | — |
| PATH-OK | GET /platform/subscriptions | `platformBillingApi.list` (features/subscriptions/services/platform-billing.api.ts:19) | /platform/subscriptions → view (subscriptions/routes/billing.platform.routes.ts:13) | platform.subscriptions.view | — |
| PATH-OK | GET /platform/subscriptions/:p | `platformBillingApi.school` (features/subscriptions/services/platform-billing.api.ts:21) | /platform/subscriptions/:schoolId → view (subscriptions/routes/billing.platform.routes.ts:24) | platform.subscriptions.view | — |
| PATH-OK | PUT /platform/subscriptions/:p/extend | `platformBillingApi.extend` (features/subscriptions/services/platform-billing.api.ts:23) | /platform/subscriptions/:schoolId/extend → manage (subscriptions/routes/billing.platform.routes.ts:26) | platform.subscriptions.manage | ExtendPeriodDto |
| PATH-OK | PUT /platform/subscriptions/:p/plan | `platformBillingApi.changePlan` (features/subscriptions/services/platform-billing.api.ts:22) | /platform/subscriptions/:schoolId/plan → manage (subscriptions/routes/billing.platform.routes.ts:25) | platform.subscriptions.manage | PlatformChangePlanDto |
| PATH-OK | GET /platform/subscriptions/invoices | `platformBillingApi.invoices` (features/subscriptions/services/platform-billing.api.ts:24) | /platform/subscriptions/invoices → view (subscriptions/routes/billing.platform.routes.ts:15) | platform.subscriptions.view | — |
| PATH-OK | PUT /platform/subscriptions/invoices/:p/mark-paid | `platformBillingApi.markPaid` (features/subscriptions/services/platform-billing.api.ts:26) | /platform/subscriptions/invoices/:id/mark-paid → manage (subscriptions/routes/billing.platform.routes.ts:17) | platform.subscriptions.manage | MarkInvoicePaidDto |
| PATH-OK | PUT /platform/subscriptions/invoices/:p/void | `platformBillingApi.voidInvoice` (features/subscriptions/services/platform-billing.api.ts:25) | /platform/subscriptions/invoices/:id/void → manage (subscriptions/routes/billing.platform.routes.ts:16) | platform.subscriptions.manage | VoidInvoiceDto |
| PATH-OK | GET /platform/subscriptions/stats | `platformBillingApi.stats` (features/subscriptions/services/platform-billing.api.ts:20) | /platform/subscriptions/stats → view (subscriptions/routes/billing.platform.routes.ts:14) | platform.subscriptions.view | — |
| PATH-OK | GET /report-cards | `reportCardApi.listForClass` (features/report-cards/services/report-card.api.ts:12) | /report-cards → view (report-cards/routes/report-card.routes.ts:30) | — | — |
| PATH-OK | GET /report-cards | `reportCardApi.listReleased` (features/report-cards/services/report-card.api.ts:30) | /report-cards → view (report-cards/routes/report-card.routes.ts:30) | — | — |
| PATH-OK | GET /report-cards/:p | `reportCardApi.getReleased` (features/report-cards/services/report-card.api.ts:24) | /report-cards/:id → view (report-cards/routes/report-card.routes.ts:54) | — | — |
| PATH-OK | GET /report-cards/:p/document/download | `reportCardApi.downloadPdf` (features/report-cards/services/report-card.api.ts:49) | /report-cards/:id/document/download → view (report-cards/routes/report-card.routes.ts:59) | report_cards.pdf | — |
| PATH-OK | PUT /report-cards/:p/remarks | `reportCardApi.saveRemarks` (features/report-cards/services/report-card.api.ts:21) | /report-cards/:id/remarks → generate (report-cards/routes/report-card.routes.ts:61) | report_cards.generate, report_cards.principal_remark | — |
| PATH-OK | POST /report-cards/:p/review/approve | `reportDeskApi.approve` (features/report-desk/services/report-desk.api.ts:37) | /report-cards/:id/review/approve → review (report-cards/routes/report-card.routes.ts:50) | — | — |
| PATH-OK | POST /report-cards/:p/review/claim | `reportDeskApi.claim` (features/report-desk/services/report-desk.api.ts:36) | /report-cards/:id/review/claim → review (report-cards/routes/report-card.routes.ts:49) | — | — |
| PATH-OK | GET /report-cards/:p/review/clarifications | `reportDeskApi.clarifications` (features/report-desk/services/report-desk.api.ts:31) | /report-cards/:id/review/clarifications → review (report-cards/routes/report-card.routes.ts:47) | report_cards.review, report_cards.generate | — |
| PATH-OK | POST /report-cards/:p/review/clarify | `reportDeskApi.clarify` (features/report-desk/services/report-desk.api.ts:41) | /report-cards/:id/review/clarify → review (report-cards/routes/report-card.routes.ts:46) | report_cards.review, report_cards.generate | — |
| PATH-OK | POST /report-cards/:p/review/correct | `reportDeskApi.correct` (features/report-desk/services/report-desk.api.ts:34) | /report-cards/:id/review/correct → correctReview (report-cards/routes/report-card.routes.ts:44) | — | — |
| PATH-OK | POST /report-cards/:p/review/reassign | `reportDeskApi.reassign` (features/report-desk/services/report-desk.api.ts:40) | /report-cards/:id/review/reassign → review_manage (report-cards/routes/report-card.routes.ts:53) | — | — |
| PATH-OK | POST /report-cards/:p/review/recall | `reportDeskApi.recall` (features/report-desk/services/report-desk.api.ts:35) | /report-cards/:id/review/recall → recallReview (report-cards/routes/report-card.routes.ts:45) | — | — |
| PATH-OK | POST /report-cards/:p/review/return | `reportDeskApi.return` (features/report-desk/services/report-desk.api.ts:38) | /report-cards/:id/review/return → review (report-cards/routes/report-card.routes.ts:51) | — | — |
| PATH-OK | POST /report-cards/:p/review/return-approved | `reportDeskApi.returnApproved` (features/report-desk/services/report-desk.api.ts:39) | /report-cards/:id/review/return-approved → review (report-cards/routes/report-card.routes.ts:52) | — | — |
| PATH-OK | POST /report-cards/:p/review/submit | `reportDeskApi.submit` (features/report-desk/services/report-desk.api.ts:33) | /report-cards/:id/review/submit → submitReview (report-cards/routes/report-card.routes.ts:43) | — | — |
| PATH-OK | GET /report-cards/:p/review/workspace | `reportDeskApi.workspace` (features/report-desk/services/report-desk.api.ts:30) | /report-cards/:id/review/workspace → view (report-cards/routes/report-card.routes.ts:48) | — | — |
| PATH-OK | GET /report-cards/desk/overview | `reportDeskApi.overview` (features/report-desk/services/report-desk.api.ts:28) | /report-cards/desk/overview → view (report-cards/routes/report-card.routes.ts:34) | — | — |
| PATH-OK | GET /report-cards/desk/queue | `reportDeskApi.queue` (features/report-desk/services/report-desk.api.ts:29) | /report-cards/desk/queue → view (report-cards/routes/report-card.routes.ts:35) | — | — |
| PATH-OK | POST /report-cards/exports | `reportExportApi.create` (features/report-cards/services/report-export.api.ts:7) | /report-cards/exports → export (report-cards/routes/report-export.routes.ts:13) | report_cards.export;report_cards.pdf | — |
| PATH-OK | GET /report-cards/exports/:p | `reportExportApi.status` (features/report-cards/services/report-export.api.ts:9) | /report-cards/exports/:id → export (report-cards/routes/report-export.routes.ts:14) | report_cards.export;report_cards.pdf | — |
| PATH-OK | GET /report-cards/exports/:p/download | `reportExportApi.download` (features/report-cards/services/report-export.api.ts:11) | /report-cards/exports/:id/download → export (report-cards/routes/report-export.routes.ts:15) | report_cards.export;report_cards.pdf | — |
| PATH-OK | POST /report-cards/exports/:p/retry | `reportExportApi.retry` (features/report-cards/services/report-export.api.ts:13) | /report-cards/exports/:id/retry → export (report-cards/routes/report-export.routes.ts:16) | report_cards.export;report_cards.pdf | — |
| PATH-OK | POST /report-cards/generate | `reportCardApi.generate` (features/report-cards/services/report-card.api.ts:15) | /report-cards/generate → generate (report-cards/routes/report-card.routes.ts:40) | — | — |
| PATH-OK | POST /report-cards/publish | `reportCardApi.publish` (features/report-cards/services/report-card.api.ts:18) | /report-cards/publish → publish (report-cards/routes/report-card.routes.ts:41) | — | — |
| PATH-OK | GET /report-cards/template-assignments | `reportCardApi.listTemplateAssignments` (features/report-cards/services/report-card.api.ts:53) | /report-cards/template-assignments → templates (report-cards/routes/template-assignments.routes.ts:12) | report_cards.templates.manage | — |
| PATH-OK | PUT /report-cards/template-assignments | `reportCardApi.putTemplateAssignment` (features/report-cards/services/report-card.api.ts:56) | /report-cards/template-assignments → templates (report-cards/routes/template-assignments.routes.ts:13) | report_cards.templates.manage | — |
| PATH-OK | DELETE /report-cards/template-assignments/:p | `reportCardApi.removeTemplateAssignment` (features/report-cards/services/report-card.api.ts:59) | /report-cards/template-assignments/:id → templates (report-cards/routes/template-assignments.routes.ts:14) | report_cards.templates.manage | — |
| PATH-OK | GET /roles | `roleApi.list` (features/school/services/role.api.ts:6) | /roles → list (roles/routes/roles.routes.ts:20) | roles.view | — |
| PATH-OK | GET /school-settings | `schoolSettingsApi.getSettings` (features/school/services/school-settings.api.ts:13) | /school-settings → view (school-settings/routes/school-settings.routes.ts:43) | — | — |
| PATH-OK | PUT /school-settings | `schoolSettingsApi.updateSettings` (features/school/services/school-settings.api.ts:18) | /school-settings → manage (school-settings/routes/school-settings.routes.ts:44) | — | UpdateSchoolSettingsDto |
| PATH-OK | POST /school-settings/letterhead | `schoolSettingsApi.uploadLetterhead` (features/school/services/school-settings.api.ts:55) | /school-settings/letterhead → manage (school-settings/routes/school-settings.routes.ts:54) | report_cards.letterhead | — |
| PATH-OK | POST /school-settings/signature | `schoolSettingsApi.uploadSignature` (features/school/services/school-settings.api.ts:43) | /school-settings/signature → manage (school-settings/routes/school-settings.routes.ts:51) | — | — |
| PATH-OK | POST /school-settings/stamp | `schoolSettingsApi.uploadStamp` (features/school/services/school-settings.api.ts:28) | /school-settings/stamp → manage (school-settings/routes/school-settings.routes.ts:50) | — | — |
| PATH-OK | GET /schools | `schoolApi.getMySchool` (features/school/services/school.api.ts:21) | /schools → view (school/routes/school.routes.ts:43) | school.view | — |
| PATH-OK | PUT /schools | `schoolApi.updateMySchool` (features/school/services/school.api.ts:26) | /schools → update (school/routes/school.routes.ts:44) | school.update | UpdateSchoolDto |
| PATH-OK | GET /schools/banks | `paymentApi.listBanks` (features/payments/services/payment.api.ts:28) | /schools/banks → payments (school/routes/school.routes.ts:67) | school.payments.manage | — |
| PATH-OK | GET /schools/dashboard | `schoolApi.getDashboard` (features/school/services/school.api.ts:95) | /schools/dashboard → dashboard (school/routes/school.routes.ts:77) | school.dashboard.view | — |
| PATH-OK | GET /schools/documents | `schoolApi.getMyDocuments` (features/school/services/school.api.ts:45) | /schools/documents → documents (school/routes/school.routes.ts:53) | school.documents.manage | — |
| PATH-OK | POST /schools/documents | `schoolApi.uploadDocument` (features/school/services/school.api.ts:79) | /schools/documents → documents (school/routes/school.routes.ts:54) | school.documents.manage | UploadDocumentDto |
| PATH-OK | POST /schools/logo | `schoolApi.uploadLogo` (features/school/services/school.api.ts:36) | /schools/logo → update (school/routes/school.routes.ts:46) | school.update | — |
| PATH-OK | POST /schools/payment-setup | `schoolApi.setupPayment` (features/school/services/school.api.ts:89) | /schools/payment-setup → payments (school/routes/school.routes.ts:61) | school.payments.manage | SetupPaymentDto |
| PATH-OK | POST /schools/payment-setup/verify | `paymentApi.verifyBankAccount` (features/payments/services/payment.api.ts:31) | /schools/payment-setup/verify → payments (school/routes/school.routes.ts:71) | school.payments.manage | VerifyBankAccountDto |
| PATH-OK | GET /schools/public/:p | `schoolApi.getPublicInfo` (features/school/services/school.api.ts:100) | /schools/public/:subdomain → getPublicSchoolInfo (school/routes/school.routes.ts:40) | — | — |
| PATH-OK | GET /schools/setup-checklist | `schoolApi.getSetupChecklist` (features/school/services/school.api.ts:92) | /schools/setup-checklist → update (school/routes/school.routes.ts:78) | school.update | — |
| PATH-OK | GET /sessions | `sessionApi.list` (features/school/services/session.api.ts:15) | /sessions → list (sessions/routes/session.routes.ts:32) | sessions.view | — |
| PATH-OK | POST /sessions | `sessionApi.create` (features/school/services/session.api.ts:21) | /sessions → createSession (sessions/routes/session.routes.ts:33) | sessions.manage | CreateSessionDto |
| PATH-OK | PUT /sessions/:p/set-current | `sessionApi.setCurrent` (features/school/services/session.api.ts:24) | /sessions/:id/set-current → setCurrentSession (sessions/routes/session.routes.ts:35) | sessions.manage | — |
| PATH-OK | GET /sessions/current | `sessionApi.getCurrent` (features/school/services/session.api.ts:18) | /sessions/current → current (sessions/routes/session.routes.ts:22) | sessions.view | — |
| PATH-OK | POST /sessions/terms | `sessionApi.createTerm` (features/school/services/session.api.ts:27) | /sessions/terms → createTerm (sessions/routes/session.routes.ts:28) | sessions.manage | CreateTermDto |
| PATH-OK | PUT /sessions/terms/:p/set-current | `sessionApi.setCurrentTerm` (features/school/services/session.api.ts:33) | /sessions/terms/:termId/set-current → setCurrentTerm (sessions/routes/session.routes.ts:30) | sessions.manage | SetCurrentTermDto |
| PATH-OK | GET /staff | `staffApi.list` (features/staff/services/staff.api.ts:14) | /staff → list (staff/routes/staff.routes.ts:33) | staff.view | — |
| PATH-OK | POST /staff | `staffApi.create` (features/staff/services/staff.api.ts:18) | /staff → create (staff/routes/staff.routes.ts:34) | staff.manage | CreateStaffDto |
| PATH-OK | GET /staff/:p | `staffApi.getById` (features/staff/services/staff.api.ts:16) | /staff/:id → get (staff/routes/staff.routes.ts:36) | staff.view | — |
| PATH-OK | PUT /staff/:p | `staffApi.update` (features/staff/services/staff.api.ts:20) | /staff/:id → update (staff/routes/staff.routes.ts:38) | staff.manage | UpdateStaffDto |
| PATH-OK | GET /staff/:p/assignments | `staffApi.getAssignments` (features/staff/services/staff.api.ts:42) | /staff/:id/assignments → assignments (staff/routes/staff.routes.ts:37) | staff.view | — |
| PATH-OK | PUT /staff/:p/branches | `staffApi.setBranches` (features/staff/services/staff.api.ts:28) | /staff/:id/branches → setBranches (staff/routes/staff.routes.ts:39) | staff.manage | SetStaffBranchesDto |
| PATH-OK | POST /staff/:p/deactivate | `staffApi.deactivate` (features/staff/services/staff.api.ts:23) | /staff/:id/deactivate → deactivate (staff/routes/staff.routes.ts:42) | staff.manage | DeactivateStaffDto |
| PATH-OK | POST /staff/:p/invite | `staffApi.invite` (features/staff/services/staff.api.ts:34) | /staff/:id/invite → invite (staff/routes/staff.routes.ts:41) | staff.manage;users.invite | InviteStaffDto |
| PATH-OK | POST /staff/:p/reactivate | `staffApi.reactivate` (features/staff/services/staff.api.ts:25) | /staff/:id/reactivate → reactivate (staff/routes/staff.routes.ts:43) | staff.manage | — |
| PATH-OK | PUT /staff/:p/roles | `staffApi.changeRoles` (features/staff/services/staff.api.ts:31) | /staff/:id/roles → changeRoles (staff/routes/staff.routes.ts:40) | staff.manage | ChangeStaffRolesDto |
| PATH-OK | GET /staff/assignable-branches | `staffApi.assignableBranches` (features/staff/services/staff.api.ts:40) | /staff/assignable-branches → assignableBranches (staff/routes/staff.routes.ts:31) | staff.manage | — |
| PATH-OK | GET /staff/assignable-roles | `staffApi.assignableRoles` (features/staff/services/staff.api.ts:37) | /staff/assignable-roles → assignableRoles (staff/routes/staff.routes.ts:30) | staff.manage | — |
| PATH-OK | GET /staff/me/classes | `staffApi.getMyClasses` (features/staff/services/staff.api.ts:44) | /staff/me/classes → myClasses (staff/routes/staff.routes.ts:29) | STAFF | — |
| PATH-OK | GET /students | `studentApi.list` (features/students/services/student.api.ts:25) | /students → list (students/routes/student.routes.ts:60) | students.view | — |
| PATH-OK | POST /students | `studentApi.create` (features/students/services/student.api.ts:38) | /students → create (students/routes/student.routes.ts:61) | students.manage | CreateStudentDto |
| PATH-OK | GET /students/:p | `studentApi.getById` (features/students/services/student.api.ts:30) | /students/:id → get (students/routes/student.routes.ts:63) | students.view | — |
| PATH-OK | PUT /students/:p | `studentApi.update` (features/students/services/student.api.ts:49) | /students/:id → update (students/routes/student.routes.ts:64) | students.manage | UpdateStudentDto |
| PATH-OK | POST /students/:p/deactivate | `studentApi.deactivate` (features/students/services/student.api.ts:54) | /students/:id/deactivate → deactivate (students/routes/student.routes.ts:65) | students.manage | DeactivateStudentDto |
| PATH-OK | POST /students/:p/photo | `studentApi.uploadPhoto` (features/students/services/student.api.ts:64) | /students/:id/photo → uploadPhoto (students/routes/student.routes.ts:69) | students.manage | — |
| PATH-OK | POST /students/import | `studentApi.importCsv` (features/students/services/student.api.ts:79) | /students/import → single (students/routes/student.routes.ts:54) | students.import | — |
| PATH-OK | GET /students/me | `studentApi.getMe` (features/students/services/student.api.ts:33) | /students/me → me (students/routes/student.routes.ts:56) | STUDENT | — |
| PATH-OK | GET /subscriptions | `billingApi.summary` (features/subscriptions/services/billing.api.ts:13) | /subscriptions → summary (subscriptions/routes/billing.routes.ts:21) | billing.view | — |
| PATH-OK | PUT /subscriptions/auto-renew | `billingApi.setAutoRenew` (features/subscriptions/services/billing.api.ts:36) | /subscriptions/auto-renew → autoRenew (subscriptions/routes/billing.routes.ts:34) | billing.manage | ToggleAutoRenewDto |
| PATH-OK | POST /subscriptions/cancel | `billingApi.cancel` (features/subscriptions/services/billing.api.ts:32) | /subscriptions/cancel → cancel (subscriptions/routes/billing.routes.ts:32) | billing.manage | CancelSubscriptionDto |
| PATH-OK | POST /subscriptions/change-plan | `billingApi.changePlan` (features/subscriptions/services/billing.api.ts:18) | /subscriptions/change-plan → changePlan (subscriptions/routes/billing.routes.ts:23) | billing.manage | ChangePlanDto |
| PATH-OK | POST /subscriptions/downgrade | `billingApi.requestDowngrade` (features/subscriptions/services/billing.api.ts:28) | /subscriptions/downgrade → requestDowngrade (subscriptions/routes/billing.routes.ts:30) | billing.manage | RequestDowngradeDto |
| PATH-OK | DELETE /subscriptions/downgrade | `billingApi.cancelDowngrade` (features/subscriptions/services/billing.api.ts:30) | /subscriptions/downgrade → cancelDowngrade (subscriptions/routes/billing.routes.ts:31) | billing.manage | — |
| PATH-OK | GET /subscriptions/invoices | `billingApi.invoices` (features/subscriptions/services/billing.api.ts:22) | /subscriptions/invoices → listInvoices (subscriptions/routes/billing.routes.ts:26) | billing.view | — |
| PATH-OK | POST /subscriptions/invoices/:p/pay | `billingApi.payInvoice` (features/subscriptions/services/billing.api.ts:26) | /subscriptions/invoices/:id/pay → payInvoice (subscriptions/routes/billing.routes.ts:28) | billing.manage | — |
| PATH-OK | DELETE /subscriptions/payment-methods/:p | `billingApi.removePaymentMethod` (features/subscriptions/services/billing.api.ts:40) | /subscriptions/payment-methods/:id → removeMethod (subscriptions/routes/billing.routes.ts:37) | billing.manage | — |
| PATH-OK | POST /subscriptions/preview | `billingApi.preview` (features/subscriptions/services/billing.api.ts:15) | /subscriptions/preview → preview (subscriptions/routes/billing.routes.ts:22) | billing.view | PreviewChangeDto |
| PATH-OK | POST /subscriptions/resume | `billingApi.resume` (features/subscriptions/services/billing.api.ts:34) | /subscriptions/resume → resume (subscriptions/routes/billing.routes.ts:33) | billing.manage | — |
| PATH-OK | GET /subscriptions/verify | `billingApi.verify` (features/subscriptions/services/billing.api.ts:20) | /subscriptions/verify → verify (subscriptions/routes/billing.routes.ts:24) | billing.manage | — |
| PATH-OK | GET /users | `superAdminApi.listPlatformAdmins` (features/super-admin/services/super-admin.api.ts:18) | /users → listPlatformUsers (user/routes/user.routes.ts:66) | platform.users.view | — |
| PATH-OK | POST /users/:p/deactivate | `superAdminApi.deactivateUser` (features/super-admin/services/super-admin.api.ts:21) | /users/:id/deactivate → deactivatePlatformUser (user/routes/user.routes.ts:72) | platform.users.manage | DeactivateUserDto |
| PATH-OK | GET /users/me | `userApi.getMe` (features/user/services/user.api.ts:15) | /users/me → getProfile (user/routes/user.routes.ts:38) | — | — |
| PATH-OK | PUT /users/me | `userApi.updateProfile` (features/user/services/user.api.ts:25) | /users/me → updateProfile (user/routes/user.routes.ts:39) | — | UpdateProfileDto |
| PATH-OK | PUT /users/me/password | `userApi.changePassword` (features/user/services/user.api.ts:33) | /users/me/password → changePassword (user/routes/user.routes.ts:42) | — | ChangePasswordDto |
| PATH-OK | GET /users/me/permissions | `userApi.getMyPermissions` (features/user/services/user.api.ts:17) | /users/me/permissions → myPermissions (user/routes/user.routes.ts:52) | — | — |
| PATH-OK | POST /users/schools/:p/admin/reset-password | `schoolManagementApi.resetAdminPassword` (features/super-admin/services/school-management.api.ts:54) | /users/schools/:schoolId/admin/reset-password → resetSchoolAdminPassword (user/routes/user.routes.ts:59) | platform.users.manage | ResetAdminPasswordDto |

## 3. Backend routes with no web caller

| Route | Permission / persona |
|---|---|
| POST /auth/logout-all | — |
| POST /auth/invite/send | users.invite |
| GET /auth/invites | users.invite |
| POST /auth/invites/:id/revoke | users.invite |
| POST /auth/invites/:id/resend | users.invite |
| DELETE /users/me/avatar | — |
| GET /users/me/access | — |
| GET /users/me/sessions | — |
| DELETE /users/me/sessions/:id | — |
| GET /users/:id | platform.users.view |
| POST /users/:id/reactivate | platform.users.manage |
| GET /plans/:id | — |
| GET /audit | audit.view |
| GET /staff/export | staff.view |
| GET /staff/me | STAFF |
| POST /roles | roles.manage |
| GET /roles/:id | roles.view |
| GET /roles/:id/members | roles.view |
| PUT /roles/:id | roles.manage |
| DELETE /roles/:id | roles.manage |
| GET /branches | branches.view |
| GET /branches/mine | branches.view |
| POST /branches | branches.manage |
| GET /branches/:id | branches.view |
| GET /branches/:id/members | branches.manage |
| PUT /branches/:id | branches.manage |
| PUT /branches/:id/deactivate | branches.manage |
| PUT /branches/:id/reactivate | branches.manage |
| DELETE /branches/:id | branches.manage |
| GET /analytics/capabilities | analytics.view, analytics.finance.view, analytics.export |
| GET /analytics/overview | — |
| GET /analytics/students | — |
| GET /analytics/enrolments | — |
| GET /analytics/staff | — |
| GET /analytics/attendance | — |
| GET /analytics/academics | — |
| GET /analytics/finance | — |
| GET /analytics/exports/:key | — |
| GET /finance/settings | — |
| PUT /finance/settings | — |
| GET /finance/reconciliation/accounts | — |
| GET /finance/reconciliation/statements | — |
| POST /finance/reconciliation/statements | — |
| DELETE /finance/reconciliation/statements/:id | — |
| GET /finance/reconciliation/bank-lines | — |
| GET /finance/reconciliation/book-lines | — |
| GET /finance/reconciliation/suggestions | — |
| POST /finance/reconciliation/auto-match | — |
| POST /finance/reconciliation/matches | — |
| DELETE /finance/reconciliation/matches/:id | — |
| POST /finance/reconciliation/bank-lines/:id/entry | — |
| POST /finance/reconciliation/book-lines/clear | — |
| GET /finance/reconciliation/summary | — |
| GET /finance/reconciliation/reconciliations | — |
| POST /finance/reconciliation/reconciliations | — |
| POST /finance/reconciliation/reconciliations/:id/reopen | — |
| GET /finance/settlements/unsettled | — |
| GET /finance/settlements | — |
| POST /finance/settlements/report/preview | — |
| POST /finance/settlements/report | — |
| POST /finance/settlements | — |
| GET /finance/settlements/:id | — |
| POST /finance/settlements/:id/reverse | — |
| GET /finance/accounts | — |
| POST /finance/accounts | — |
| GET /finance/accounts/:id | — |
| PUT /finance/accounts/:id | — |
| POST /finance/accounts/:id/deactivate | — |
| POST /finance/accounts/:id/reactivate | — |
| DELETE /finance/accounts/:id | — |
| GET /finance/journals | — |
| POST /finance/journals | — |
| GET /finance/journals/:id | — |
| POST /finance/journals/:id/reverse | — |
| POST /finance/opening-balances | — |
| POST /finance/transfers | — |
| GET /finance/periods | — |
| GET /finance/periods/:id/close-checklist | — |
| POST /finance/periods/:id/close | — |
| POST /finance/periods/:id/reopen | — |
| GET /finance/reports/account-balances | — |
| GET /finance/reports/cash-book | — |
| GET /students/import/template | students.import |
| POST /students/import/preview | students.import |
| GET /students/lookup | students.lookup |
| POST /students/:id/reactivate | students.manage |
| POST /students/:id/undo-graduation | students.manage |
| POST /students/:id/transfer | students.transfer |
| PUT /guardians/:id/students/:studentId | guardians.manage |
| DELETE /guardians/:id/students/:studentId | guardians.manage |
| PUT /classes/subjects/:id | classes.manage |
| POST /grades/sheets/:classSubjectId/submit | — |
| POST /grades/sheets/:classSubjectId/approve | — |
| POST /grades/sheets/:classSubjectId/publish | — |
| POST /grades/sheets/:classSubjectId/lock | — |
| GET /sessions/calendar/events | sessions.view |
| POST /sessions/calendar/events | sessions.manage |
| PUT /sessions/calendar/events/:eventId | sessions.manage |
| DELETE /sessions/calendar/events/:eventId | sessions.manage |
| PUT /sessions/:id | sessions.manage |
| GET /events/types | STAFF, STUDENT, GUARDIAN |
| POST /events/types | events.types.manage |
| PATCH /events/types/:typeId | events.types.manage |
| DELETE /events/types/:typeId | events.types.manage |
| GET /events | STAFF, STUDENT, GUARDIAN |
| GET /events/:id/audience | events.manage |
| GET /events/:id | STAFF, STUDENT, GUARDIAN |
| POST /events | events.manage |
| PATCH /events/:id | events.manage |
| DELETE /events/:id | events.manage |
| POST /events/:id/cover | events.manage |
| DELETE /events/:id/cover | events.manage |
| POST /events/:id/publish | events.publish |
| POST /events/:id/reschedule | events.publish |
| POST /events/:id/cancel | events.publish |
| POST /events/:id/notify | events.publish |
| GET /report-cards/templates | report_cards.view, school_settings.view |
| GET /report-cards/template-preview | report_cards.view, school_settings.view |
| GET /report-cards/overview | — |
| GET /report-cards/class-pdf | report_cards.pdf |
| GET /report-cards/class-pdf/status/:jobId | report_cards.pdf |
| POST /report-cards/unpublish | — |
| GET /report-cards/:id/preview | — |
| GET /report-cards/:id/pdf | report_cards.pdf |
| GET /finance/reports | finance.reports.view;modules.fees |
| GET /finance/dashboard | finance.reports.view;modules.fees |
| GET /finance/reports/:key/export | — |
| GET /finance/reports/:key | — |
| GET /expenses/reports/expenses | — |
| GET /expenses/reports/creditors | — |
| GET /expenses/petty-cash | — |
| GET /expenses | — |
| POST /expenses | — |
| GET /expenses/:id | — |
| PUT /expenses/:id | — |
| DELETE /expenses/:id | — |
| POST /expenses/:id/submit | — |
| POST /expenses/:id/approve | — |
| POST /expenses/:id/reject | — |
| POST /expenses/:id/void | — |
| POST /expenses/:id/payments | — |
| POST /expenses/:id/payments/:paymentId/reverse | — |
| GET /vendors | — |
| POST /vendors | — |
| GET /vendors/:id | — |
| PUT /vendors/:id | — |
| POST /vendors/:id/deactivate | — |
| POST /vendors/:id/reactivate | — |
| DELETE /vendors/:id | — |
| GET /budgets | — |
| POST /budgets | — |
| GET /budgets/:id | — |
| GET /budgets/:id/vs-actual | — |
| PUT /budgets/:id | — |
| PUT /budgets/:id/lines | — |
| POST /budgets/:id/activate | — |
| POST /budgets/:id/close | — |
| DELETE /budgets/:id | — |
| GET /recurring-expenses | — |
| POST /recurring-expenses | — |
| POST /recurring-expenses/run | — |
| GET /recurring-expenses/:id | — |
| PUT /recurring-expenses/:id | — |
| POST /recurring-expenses/:id/pause | — |
| POST /recurring-expenses/:id/resume | — |
| DELETE /recurring-expenses/:id | — |
| GET /payroll/transfers | — |
| GET /payroll/transfers/runs/:runId | — |
| POST /payroll/transfers/runs/:runId/start | — |
| POST /payroll/transfers/runs/:runId/send | — |
| POST /payroll/transfers/runs/:runId/manual-payments | — |
| POST /payroll/transfers/reconcile | — |
| POST /payroll/transfers/:id/retry | — |
| POST /payroll/transfers/:id/cancel | — |
| GET /payroll/components | — |
| POST /payroll/components | — |
| GET /payroll/components/:id | — |
| PUT /payroll/components/:id | — |
| POST /payroll/components/:id/deactivate | — |
| POST /payroll/components/:id/reactivate | — |
| DELETE /payroll/components/:id | — |
| GET /payroll/profiles | — |
| POST /payroll/profiles | — |
| GET /payroll/profiles/:staffId | — |
| GET /payroll/runs | — |
| POST /payroll/runs | — |
| GET /payroll/runs/:id | — |
| POST /payroll/runs/:id/calculate | — |
| POST /payroll/runs/:id/submit | — |
| POST /payroll/runs/:id/cancel | — |
| POST /payroll/runs/:id/approve | — |
| POST /payroll/runs/:id/reject | — |
| POST /payroll/runs/:id/reverse | — |
| POST /payroll/runs/:id/pay | — |
| GET /payroll/payslips | — |
| GET /payroll/payslips/:id | — |
| GET /payroll/payslips/:id/document | — |
| GET /payroll/loans | — |
| POST /payroll/loans | — |
| GET /payroll/loans/:id | — |
| POST /payroll/loans/:id/cancel | — |
| GET /payroll/remittances | — |
| GET /payroll/remittances/due | — |
| POST /payroll/remittances | — |
| POST /payroll/remittances/:id/reverse | — |
| GET /my/payslips | payroll.payslips.view;modules.payroll |
| GET /my/payslips/:id | payroll.payslips.view;modules.payroll |
| GET /my/payslips/:id/document | payroll.payslips.view;modules.payroll |
| POST /fees/invoices/generate | — |
| POST /fees/invoices/issue | — |
| POST /fees/invoices/opening-balances | — |
| POST /fees/invoices/late-fees/run | — |
| DELETE /fees/invoices/:id | — |
| POST /fees/invoices/:id/issue | — |
| POST /fees/invoices/:id/void | — |
| PUT /fees/invoices/:id/instalments | — |
| GET /fees/invoices/:id/instalments | — |
| DELETE /fees/invoices/:id/instalments | — |
| GET /fees/adjustments | — |
| POST /fees/adjustments | — |
| GET /fees/adjustments/:id | — |
| POST /fees/adjustments/:id/approve | — |
| POST /fees/adjustments/:id/reject | — |
| GET /fees/reports/ageing | — |
| GET /fees/reports/collections | — |
| GET /fees/statements/:studentId | — |
| GET /fees/types/:id | — |
| PUT /fees/types/:id | — |
| DELETE /fees/types/:id | — |
| GET /fees/structures | — |
| POST /fees/structures | — |
| GET /fees/structures/:id | — |
| PUT /fees/structures/:id | — |
| DELETE /fees/structures/:id | — |
| GET /fees/discount-rules | — |
| POST /fees/discount-rules | — |
| PUT /fees/discount-rules/:id | — |
| DELETE /fees/discount-rules/:id | — |
| GET /fees/students/:studentId/discounts | — |
| POST /fees/students/:studentId/discounts | — |
| DELETE /fees/students/:studentId/discounts/:discountId | — |
| POST /payments | — |
| POST /payments/allocation-preview | — |
| POST /payments/online/settlements | — |
| GET /payments/credit/:studentId | — |
| POST /payments/credit/apply | — |
| GET /payments/refunds | — |
| POST /payments/refunds | — |
| GET /payments/refunds/:id | — |
| POST /payments/refunds/:id/approve | — |
| POST /payments/refunds/:id/reject | — |
| POST /payments/refunds/:id/pay | — |
| GET /payments/:id | — |
| GET /payments/:id/receipt | — |
| POST /payments/:id/confirm | — |
| POST /payments/:id/reject | — |
| POST /payments/:id/reverse | — |
| GET /notifications/platform-inbox | — |
| PATCH /notifications/platform-inbox/:recipientId/read | — |
| GET /school-settings/preferences | — |
| PUT /school-settings/preferences | — |
| GET /message-templates | — |
| GET /message-templates/:key | — |
| PUT /message-templates/:key/:channel | — |
| DELETE /message-templates/:key/:channel | — |
| POST /message-templates/:key/:channel/preview | — |
| GET /automations | — |
| GET /automations/:id | — |
| PATCH /automations/:id | — |
| POST /automations/:id/dry-run | — |
| POST /automations/:id/run | — |
| GET /automations/:id/runs | — |
| GET /platform/schools/overview | platform.overview.view |
| GET /platform/schools/provisioning | platform.schools.provisioning |
| POST /platform/schools/:id/provisioning/retry | platform.schools.provisioning.retry |
| PUT /platform/schools/:id | platform.schools.manage |
| GET /platform/subscriptions/payment-exceptions | platform.subscriptions.view |
| PUT /platform/subscriptions/payment-exceptions/:id/resolve | platform.subscriptions.manage |
| GET /platform/subscriptions/schools/:schoolId/invoices | platform.subscriptions.view |
| GET /platform/audit | platform.audit.view |
| GET /platform/webhooks | platform.webhooks.view |
| GET /platform/webhooks/summary | platform.webhooks.view |
| GET /platform/webhooks/:id | platform.webhooks.view |
| POST /platform/webhooks/:id/retry | platform.webhooks.retry |
| GET /platform/analytics/capabilities | platform.analytics.view |
| GET /platform/analyticsundefined | platform.analytics.view |
| GET /platform/analytics/subscriptions | platform.analytics.view;platform.subscriptions.view |
| GET /platform/analytics/tenant | platform.analytics.view |
| GET /feedback/my | — |
| GET /feedback/:id | platform.feedback.manage |
| DELETE /feedback/:id | platform.feedback.manage |

## 4. Web source files not reachable from any page, layout or proxy

- `app/robots.ts`
- `app/site-map.ts`
- `components/layout/install-app-prompt.tsx`
- `components/layout/service-worker-registration.tsx`
- `components/ui/avatar.tsx`
- `components/ui/card.tsx`
- `components/ui/loading-button.tsx`
- `components/ui/sonner.tsx`
- `components/ui/table.tsx`
- `config/image-hosts.ts`
- `features/auth/schemas/verify-email.schema.ts`
- `features/classes/components/subject-tags.tsx`
- `features/classes/services/index.ts`
- `features/grades/hooks/use-grade-sheets.ts`
- `features/grades/lib/sheet-rules.ts`
- `features/grades/services/grades-contract.api.ts`
- `features/grades/types/sheet-contract.types.ts`
- `features/guardians/components/guardian-status-dialog.tsx`
- `features/guardians/components/guardian-students-panel.tsx`
- `features/notifications/components/send-notification-dialog.tsx`
- `features/school/components/onboarding/review-step.tsx`
- `features/school/components/onboarding/subjects-step.tsx`
- `features/school/components/rejected-screen.tsx`
- `features/school/components/settings/coming-soon-tab.tsx`
- `features/school/components/under-review-screen.tsx`
- `features/school/schemas/school-settings.schema.ts`
- `features/staff/components/teacher-assignments-panel.tsx`
- `lib/feature-flags.ts`
- `lib/get-subdomain.ts`
- `stores/tenant.store.ts`
- `types/error-codes.ts`
