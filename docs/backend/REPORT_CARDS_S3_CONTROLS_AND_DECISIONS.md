# Report Cards S3 — controls, decisions and rollout

| Field | Value |
|---|---|
| Issue | #177 |
| Applies to | R2.4 web-first report-card architecture; W3–W5 dependencies |
| Source baseline | feature/report-cards at 55313033618a44cbafa08bae1d9a5e2f419a543e |
| Status | Architecture decisions owner-approved 2026-12-28; documentation only; implementation and measurement not authorized |
| Owner decision record | Issue #177 comment #8143446908 |
| Scope | Individual on-demand PDF downloads, class PDF exports, multi-class/school-wide fan-out exports |
| Explicit exclusions | No application code, schema/migrations, queue/worker implementation, harness execution, staging/production access, Redis inspection, measurements, infrastructure changes or deployment |

This document is the authoritative S3 design register. All S3-specific controls use the distinct S3-Dxx namespace; unqualified R2.4 D1–D9 identifiers are never reused for S3 decisions. R2.4 D1–D9 remain a separate decision series.

## 1. Product and architectural decisions

### 1.1 Export products

- **Individual download:** one released report-card revision produces one PDF on first request. The document is write-once for its revision/document identity and retained for the lifetime of that identity. Release does not eagerly render a PDF.
- **Class export:** one PDF per class. A class job is independently retryable and bounded by a configurable maximum card count.
- **Multi-class/school-wide export:** one ZIP containing separate class PDFs and a manifest. Do not concatenate an entire school into one monolithic PDF. Each class remains an independently retryable child job.
- **Partial completion:** if some class jobs fail, the export state and manifest must identify every included and failed class. A partial ZIP may contain successful class PDFs only if the UI and manifest unmistakably label it partial; it must never be presented as complete. Failed classes can be retried without re-rendering successful outputs.

### 1.2 Requester permissions and privacy

- Only an authenticated user in the relevant school tenant with the explicit report-card export capability may create or download class/multi-class/school-wide exports.
- School administrators receive that capability by default through the existing role/capability model. Other staff, including teachers, receive it only when explicitly granted by the school.
- Parents and students cannot create or download administrative bulk exports.
- Platform administrators do not receive routine access to student report contents or bulk exports merely by virtue of platform role. Exceptional support access must use the existing audited, explicitly authorized support-access process; no bypass is introduced.
- Enforce tenant, class scope and requester authorization independently at request creation, status polling and download. A hidden UI control is not an authorization boundary.
- Family access to released report revisions remains governed by the family projection and parent/student-to-student scope. Superseded released revisions remain visible by default with a superseded/potentially outdated label; a school may explicitly withdraw family visibility without deleting the immutable revision or audit history. Drafts and unreleased revisions are never exposed.

### 1.3 Retention and download delivery

- Individual on-demand PDF bytes are write-once and retained for the lifetime of the released revision/document identity.
- Temporary class PDF and multi-class ZIP artifact bytes are retained for **24 hours after terminal ready/partial-failure state**, then deleted.
- Export request/status and audit metadata follow the existing audit-record retention policy. Metadata must not store report contents.
- Downloads require fresh authorization. Any signed/download URL is short-lived, with a maximum validity of **15 minutes**; artifacts are never public.
- Retention cleanup must be idempotent and must not delete an artifact while a valid authorized download is in progress. This is a technical acceptance requirement, not a reason to extend the 24-hour policy silently.

## 2. Three workstreams

| Workstream | Scope | Queue / dispatch | Dependency | Fair dispatcher |
|---|---|---|---|---|
| **S3-A — individual downloads** | One report-card PDF per job; first-request creation; write-once document | Separate individual queue and bounded worker allocation | W3 document identity/state; W4 controls/telemetry | Not required |
| **S3-B — class exports** | Existing class-PDF route/queue with per-school and per-requester bounds | Separate class-export queue; bounded class worker allocation | S2 retry/recovery; W4 controls/telemetry | Not required; do not claim cross-school fairness |
| **S3-C — multi-class/school-wide fan-out** | Tenant-scoped export request, child class jobs, ZIP packaging and manifest | Per-school FIFO lanes feeding bounded BullMQ in-flight window | W4 telemetry; W5 export-request record and fair dispatcher | Required before W5 ships or is enabled |

Web report-card viewing and publishing/release do not depend on any of these queues, Redis, Chromium or PDF storage. PDF failure must not make web viewing unavailable.

## 3. Decision register

Status vocabulary:
- **OWNER-APPROVED** — product/architecture decision explicitly made by the owner.
- **TECHNICAL RECOMMENDATION** — proposed implementation mechanism; validate in code and tests before treating it as implemented.
- **DEFERRED** — intentionally postponed until evidence or a later milestone.
- **UNRESOLVED** — requires actual workload/infra evidence and separate owner authorization.

| ID | Decision / control | Status | Decision |
|---|---|---|---|
| S3-D01 | Per-school concurrent job cap | UNRESOLVED | Required control for class/fan-out work; numeric value not selected. |
| S3-D02 | Per-school outstanding (queued + active) cap | UNRESOLVED | Required admission protection; numeric value not selected. |
| S3-D03 | Maximum cards per class job | UNRESOLVED | Must be bounded before enqueue; numeric value not selected. Individual jobs are fixed at one card. |
| S3-D04 | Request-rate limits and scope/window | UNRESOLVED | Per-requester and per-school protection required; exact rates/windows require evidence. |
| S3-D05 | Global in-flight window / per-queue worker allocation | UNRESOLVED | Must be bounded and reconciled with browser-pool and DB connection budgets; no numeric value selected. |
| S3-D06 | Queued-job TTL / expiry policy | UNRESOLVED | Must be explicit for queued class/fan-out work; value and expiry UX require workload/operational evidence. Individual document state remains authoritative. |
| S3-D07 | Alert thresholds and trigger to revisit fairness for individual downloads | UNRESOLVED | Instrument first; thresholds and observation window are not selected. |
| S3-D08 | Fan-out request bounds (classes per request; outstanding export requests per school) | UNRESOLVED | Must be configurable and bounded before W5; numeric values not selected. |
| S3-D09 | Admission when Redis is unavailable | OWNER-APPROVED | Refuse new PDF admissions with stable HTTP 503 PDF_UNAVAILABLE; web view and report release continue unaffected. |
| S3-D10 | Production defaults and startup validation | OWNER-APPROVED | Production startup fails closed if required S3 bounds/concurrency settings are missing, invalid or inconsistent. No guessed/unbounded fallback. Dev/test may use explicit small bounded settings. This does not approve production numbers. |
| S3-D11 | Worker-process separation | DEFERRED | Keep current worker-process topology for the first implementation. Instrument RSS/event-loop delay; revisit a dedicated PDF process only if measured contention, memory pressure, deployment isolation or recovery evidence justifies it. |
| S3-D12 | Browser/page pool capacity | OWNER-APPROVED | Expose bounded browser/page capacity as validated configuration with telemetry. Production slot count remains unresolved under S3-D05. |
| S3-D13 | Individual and class queue isolation | OWNER-APPROVED | Keep individual-download and class-export work in separate queues with explicit concurrency allocation so one class backlog cannot indefinitely block individual requests and vice versa. |
| S3-D14 | Multi-school fan-out dispatch algorithm | OWNER-APPROVED | Per-school FIFO lanes plus atomic round-robin dispatch, one child class job per school turn. |
| S3-D15 | Fairness unit | OWNER-APPROVED | Job-count fairness. Do not introduce cost-weighted deficit round-robin without measured workload evidence and a new owner decision. |
| S3-D16 | Telemetry access and privacy | OWNER-APPROVED | Queue-pressure summaries behind authenticated platform-admin capability, not unauthenticated health. No school/class/term/student/job identifiers in metric labels; use short non-reversible tenant pressure labels only where aggregation requires them. |
| S3-D17 | Individual-download fairness | OWNER-APPROVED | No fair dispatcher prerequisite for S3-A. Revisit per-school lanes only if observed individual-download waiting shows material cross-school interference; the trigger threshold remains S3-D07. |
| S3-D18 | Class-export cross-school fairness | OWNER-APPROVED | S3-B is bounded but is not advertised as fair across schools until S3-C is implemented and enabled. |
| S3-D19 | Export progress source of truth | OWNER-APPROVED | Tenant-scoped export-request record is authoritative for fan-out progress/rebuild. Redis is a dispatch mechanism, not the source of truth. |
| S3-D20 | S3 admission implementation | TECHNICAL RECOMMENDATION | Atomic Redis/Lua admission, live-job accounting and bounded reconciliation are proposed mechanisms; validate race, crash and drift behaviour before implementation acceptance. |
| S3-D21 | Fan-out lane claim/recovery | TECHNICAL RECOMMENDATION | Lease-based claim before BullMQ enqueue, terminal-event release and reconciliation; test multi-process races and lost-claim recovery. |
| S3-D22 | Scheduler feature flag / rollback | TECHNICAL RECOMMENDATION | Keep S3-C disabled by default (for example, scheduler off) until W5 acceptance gates pass; rollback disables new dispatch without invalidating existing export records. |
| S3-D23 | Worker/browser concurrency cross-check | TECHNICAL RECOMMENDATION | Validate combined individual + class concurrency against browser slots, process memory and the existing DB connection budget; run the repository DB-budget check when worker concurrency changes. |
| D-EXP-01 | Class and multi-class export output | OWNER-APPROVED | One PDF per class; multi-class/school-wide request produces a ZIP of separate class PDFs plus manifest; partial output is explicitly marked and retryable. |
| D-EXP-02 | Bulk export permissions | OWNER-APPROVED | School admins default; other staff only when explicitly granted; parents/students excluded; platform admins have no routine report-content access; enforce tenant/class scope at create, poll and download. |
| D-EXP-03 | Family access to superseded revisions | OWNER-APPROVED | Prior released revisions remain visible by default with superseded label; school may withdraw family visibility without deleting revision/audit history. |
| D-EXP-04 | Temporary bulk artifact retention | OWNER-APPROVED | Class/ZIP bytes retained 24 hours after terminal ready/partial-failure state; metadata follows audit policy; signed links at most 15 minutes; individual PDFs retained for revision lifetime. |

### 3.1 Numeric values deliberately not approved

No production numeric value is approved for S3-D01 through S3-D08, browser slots, queue windows, rate windows, TTL, alerts or observation period. These require:
1. actual on-demand individual-download, class-export and fan-out demand from onboarded schools;
2. representative render duration and card/asset profiles;
3. staging API/worker image and CPU/memory/replica/autoscaling evidence;
4. PostgreSQL pool and Redis capacity/persistence/HA evidence;
5. a separately authorized staging measurement plan and run.

The **120-school target is a readiness measurement target only**, not actual onboarded-school volume, a workload profile, or a capacity assumption. No capacity may be inferred from it.

## 4. Admission and dispatch contract

### 4.1 S3-A and S3-B admission order

1. Authenticate and authorize tenant, family/staff role, capability and class scope (S1 contract).
2. Check for an existing ready document/cache hit; a hit consumes no admission slot.
3. Check for a duplicate live identity; return the existing request/job without consuming another slot.
4. Validate request size (class card count for S3-B).
5. Apply requester rate protection and school rate protection.
6. Apply per-school outstanding bounds and global/per-queue bounded capacity.
7. Create the durable document/request state and enqueue using the canonical S1-safe identity.

A rejected request creates no pending document and no queue job. A document may become ready only after the stored artifact is verified. Enqueue failure after durable request creation is recovered by a bounded reconciliation mechanism; it must not leave an indefinitely pending item with no recovery path.

### 4.2 Stable rejection behaviour

| Cause | Response | Required behaviour |
|---|---|---|
| Outstanding capacity exhausted | HTTP 429 PDF_CAPACITY + Retry-After | No pending document/job created |
| Request rate exceeded | HTTP 429 PDF_RATE_LIMITED | No pending document/job created |
| Class export exceeds configured card maximum | HTTP 422 PDF_TOO_LARGE | Include configured max in safe response |
| Admission kill switch enabled | HTTP 503 PDF_UNAVAILABLE | Stop new PDF admissions; keep web view/release |
| Redis unavailable | HTTP 503 PDF_UNAVAILABLE | Fail closed; do not accept work that cannot be queued |

The S1 polling not-found contract remains indistinguishable for absent, foreign-tenant and out-of-scope jobs. Plan/role/tenant gates occur before queue lookup.

### 4.3 S3-C fan-out dispatch

- One fan-out request creates a tenant-scoped export-request record.
- Each requested class becomes one independently identified child class job.
- Each child enters its school's FIFO lane.
- An atomic dispatcher rotates among non-empty school lanes and dispatches at most one child per school turn into a bounded in-flight window.
- If school A has backlog and school B arrives while waiting, B must be dispatched in the next round of non-empty lanes; A must not take consecutive dispatch slots while B is waiting.
- Per-school concurrency caps are enforced at dispatch.
- The export-request record, not Redis, records requested classes, child states, manifest state and retry progress. Redis lane state is rebuildable after loss.

## 5. Queue isolation and worker model

- S3-A individual-document jobs use a separate queue from S3-B class exports.
- S3-B retains the class-PDF queue unless implementation discovery finds a concrete compatibility reason to migrate it; do not merge both workloads into one FIFO.
- S3-C child class jobs pass through per-school lanes before the bounded class-export worker window.
- Individual and class-export work share the browser service/process resources, so combined concurrency must be measured and validated against browser slots, worker RSS/event-loop delay and the existing DB connection budget.
- Worker-process separation is deferred (S3-D11). No Docker/Kubernetes/host deployment changes are part of this design approval.

## 6. Telemetry and tuning

Collect telemetry from the first applicable slice, initially in observation mode before tuned limits are enforced.

- **Demand:** requested/admitted/deduplicated/rejected counts by S3-A/B/C and rejection reason; cache/document hit ratio; arrivals per school as high-water aggregates.
- **Waiting:** admission-to-start wait by queue; browser-pool wait; S3-C lane wait.
- **Work:** render duration by single-card and class-card-count bucket; attempts, failures, stalled recoveries and retry exhaustion; document/export states.
- **Saturation:** outstanding and in-flight high-water per queue; schools at cap; worker RSS; event-loop delay; Redis memory pressure; tenant-pool waiters.
- **Fairness:** maximum consecutive dispatches per school under contention; skipped turns due to school cap; time-to-first-dispatch for newly active school lanes.
- **Privacy:** do not put school, class, term, student or job identifiers in metrics. Per-school aggregation uses short non-reversible pressure labels only. Health remains minimal; queue telemetry is available only through an authenticated platform-admin capability and structured logs with appropriate access controls.

Tune limits from observed use, not assumptions. The owner selects provisional values only after the workload and infrastructure evidence is available, then reviews telemetry over an explicitly chosen observation period. Neither the observation duration nor alert thresholds are currently approved.

## 7. Failure and recovery

- **Redis unavailable:** refuse new PDF admissions; web viewing and report release remain available.
- **Worker crash:** preserve S2 retry/stall recovery; reconcile admission accounting on terminal events or bounded reconciliation.
- **Enqueue lost after durable row:** reconciliation re-dispatches from the document/export record.
- **Redis counter/lane loss:** rebuild S3-A/B accounting from durable state where possible; rebuild S3-C lanes from tenant export-request records.
- **Partial fan-out failure:** expose partial state and manifest; retry failed class children without re-rendering successful class artifacts.
- **Kill switch:** stops new admissions; does not withdraw web view or invalidate already stored artifacts. In-flight handling follows the existing S2 recovery contract.
- **Artifact cleanup:** idempotent 24-hour cleanup for temporary class/ZIP bytes; never deletes immutable individual PDFs or revision history.

## 8. Acceptance criteria

1. **Authorization:** creation, polling and download enforce tenant, capability, class scope and current requester access. Parent/student and platform-admin routine bulk access is refused.
2. **Idempotency:** duplicate individual requests for one released revision produce one document identity/job; ready-document hits consume no admission capacity.
3. **Admission race safety:** concurrent request storms cannot exceed configured requester/school/global bounds; rejection creates no pending row, job or leaked counter.
4. **Queue isolation:** class backlog cannot indefinitely block individual jobs; each queue respects its explicit bounded worker allocation.
5. **Class size:** class jobs above the configured max reject before enqueue with the stable 422 response.
6. **Redis outage:** view route and release succeed; new PDF admissions fail closed with 503; no pending phantom job is created.
7. **Recovery:** worker termination, enqueue failure, counter drift and Redis lane loss recover through bounded reconciliation/S2 semantics.
8. **Fairness:** with school A backlogged and B arriving, B is dispatched in the next non-empty round and A cannot dispatch twice consecutively while B waits. Test at least three schools and concurrent dispatcher processes; assert no double dispatch and no starvation.
9. **Fan-out durability:** lane rebuild from export-request records; partial failure preserves successful class PDFs; retry does not re-render successes.
10. **ZIP/manifest:** each class output is a separate PDF; ZIP manifest accurately lists included/failed classes; partial ZIP is visibly and machine-readably marked partial.
11. **Retention:** class/ZIP bytes expire 24 hours after terminal state; metadata follows audit policy; individual PDFs remain write-once; signed URLs expire within 15 minutes; unauthorized/expired download fails.
12. **Telemetry privacy:** no raw tenant/student/class/job identifiers in metric labels; telemetry route requires platform-admin capability; health remains minimal.
13. **Configuration:** production startup fails for missing, invalid or inconsistent required bounds; no unbounded fallback. Test/dev use explicit bounded settings.
14. **Budget regression:** worker concurrency changes run npm run check:db-budget and preserve R0.5 connection-budget guarantees.
15. **Regression:** R2.3 report-card suite, S1 identity/poll tests, S2 retry/recovery tests, typecheck and relevant API/web contract tests pass.

Real-browser throughput, real staging Redis persistence/HA behaviour and representative workload performance are not CI-proven; they require a separately authorized staging measurement.

## 9. Dependencies and rollout gates

| Milestone | Scope | Gate |
|---|---|---|
| **W1** | Responsive family/staff web view and API/client reconciliation | Must use released revision projection; superseded revision follows owner-approved default visibility/withdrawal rule; no Redis/PDF dependency |
| **W2** | Frozen template and branding snapshots | New releases only; no legacy backfill; migration gate R0.2 remains mandatory |
| **W3** | Durable individual document identity/state and queued on-demand PDF | S1/S2 retained; individual generation bounded; write-once artifact; release does not wait |
| **W4** | S3-A/S3-B admission controls, queue isolation, configurable browser slots and telemetry | Production numeric limits require evidence and separate approval; fail-closed configuration; no cross-school fairness claim for S3-B |
| **W5** | Multi-class/school-wide export request, ZIP/manifest, per-school fair dispatcher | All D-EXP product decisions are resolved; S3-C fairness, recovery, persistence/rebuild, multi-process and privacy tests pass; dispatcher remains disabled until gate passes |
| **W6** | Template assignments/settings UI | Existing permission rollout rules; no unrelated UI work |

**Staging gate:** the measurement harness remains preparation-only. No harness run, staging access, Redis inspection, load test, production access, measurement, infrastructure change or deployment is authorized by this document. A separate owner authorization must identify target allowlist, operator, time window, cleanup/abort owner and artifact retention before any staging execution.

## 10. Decision provenance and supersession

- The owner-approved product/architecture decisions are recorded in Issue #177 comment #8143446908.
- The initial proposal is recorded in Issue #177 comment #8142510000; this document reconciles it with the final owner decisions.
- The R2.4 web-first approval and W1–W6 sequence remain in docs/backend/REPORT_CARDS_R2_4_DISCOVERY.md, section 12.
- Where this document and an earlier proposal comment differ, the owner decision comment and this reconciled register govern.
- This is documentation only. No application behaviour described here should be represented as implemented until code and acceptance evidence exist.
