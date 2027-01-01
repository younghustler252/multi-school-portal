# Report Cards R2.4 S1: tenant-scoped PDF job identity and poll authorization

Issue #160 (implements discovery sections 8.1 and 8.2). Branch `feature/report-cards-r2.4-s1-job-security`, base `0f496e4`. Schema-free.

## Job identity
- `services/class-pdf-job-id.ts`: `classPdfJobId(scope)` = `rcpdf-` + lowercase hex SHA-256 of `JSON.stringify(["class-pdf-job", 1, schoolId, tenantSchema, termId, classId, template, include, contentHash])`. The JSON array is positional and quoted, so neighbouring fields cannot alias; the leading `1` is the canonical version.
- `template` is the effective template name the renderer resolved (after plan fall-back), `include` is the resolved include mode (default applied by the DTO), `contentHash` is the existing `pdfHash`.
- The queued job carries the same resolved `templateName` used in the ID (not the raw `?template=`), so the worker renders exactly the template the identity represents even if the school default changes before it runs.
- IDs contain no `:` and are never integer-like, so BullMQ accepts them. The hash is an identifier, not a secret and not authorization.
- Cache identity is untouched: `classPdfKey` still returns the same `hash` and `folder` (`schools/{schoolId}/report-cards/{termId}/classes/{classId}`); it additionally returns the effective template name. Queue identity, cache identity and authorization are separate.

## Validation and compatibility window
- API DTO (`ClassPdfJobParams`) and shared contract (`ClassPdfJobParamsRequest`) accept `^rcpdf-[0-9a-f]{64}$` and, temporarily, the old `^[0-9a-f]{16}$`.
- An old-format ID is answered 404 without any queue lookup.
- Window: from the release that ships S1 until the next release. Exit: delete `LEGACY_CLASS_PDF_JOB_ID_PATTERN` from the DTO, the contract and the helper; old IDs then fail validation. No web caller of the status route exists in `apps/web`, and old jobs are retained at most 500 and only by count.

## Status polling
Route gates unchanged and run before any lookup: authentication, tenant, `report_cards.view`, family denial (403), and now `requireFeature("report_cards.pdf")`.
After the gates, `ClassPdfStatusUseCase` returns one identical 404 (`Class PDF job not found`) for: legacy or absent ID; job whose `schoolId`/`tenantSchema` differ from the verified request tenant; job whose class does not exist in the caller's tenant; class outside the caller's current ALL/BRANCH/ASSIGNED scope (`mayViewClass`, class's own branch, fail closed on unknown branch). Class and term come from trusted job data, never from the request. `getState()` runs only after all checks, so scope is re-checked on every poll.
Behaviour change: a missing job was `200 {status:"unknown"}`; it is now 404.

## Tests
- `class-pdf-job-id.test.ts`: determinism, per-field change, boundary ambiguity, DTO/contract format.
- `class-pdf-job-id.redis.test.ts`: real BullMQ and Redis (production helper and queue): accepted ID, concurrent duplicates deduplicate, each dimension gives an independent job, identical content in two schools stays independent, colon and numeric IDs rejected by BullMQ. Fails in CI if Redis is unreachable, skips locally.
- `class-pdf-status.http.db.test.ts`: real middleware, PostgreSQL tenant schema and real queue: gates before lookup (zero queue lookups), byte-identical 404s, positive ALL/BRANCH/assigned cases, class-teacher and branch changes after enqueue.
- `render.test.ts`, `parity.test.ts` updated.

## Not changed / limits
No schema, migration, worker, queue options, renderer, cache identity or web change. Finished or failed jobs stay sticky for the retention count (S2). Real worker, Chromium and storage paths were not exercised.
