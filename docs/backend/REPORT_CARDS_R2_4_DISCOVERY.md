# Report Cards R2.4 — Discovery: template versioning and secure PDF jobs

| | |
|---|---|
| Issue | #154 |
| Branch | `docs/report-cards-s3-owner-decisions` (review branch from `feature/report-cards` at `55313033618a44cbafa08bae1d9a5e2f419a543e`); discovery source: `feature/report-cards-r2.4-discovery` |
| Type | Discovery and documentation only. No application, schema, migration, queue, dependency or web change. |
| Status | Discovery and D1–D9 product decisions approved by the owner on 2026-12-22. **Web-first / demand-driven PDF architecture approved by the owner on 2026-12-28** (Issue #154); D1, D5, D9 and acceptance A3 amended, scope boundary and implementation sequence revised (section 12). The former three owner decisions were resolved by the owner on 2026-12-28 (section 12.4). Implementation of W1 onward has not been authorized; S1 and S2 are already implemented and merged. |
| Revision | Corrected three times after independent review (Issue #154 comments of 2026-12-22): initial queue/auth/archive/draft/evidence corrections, hash-security clarification, then full job-scope identity, legacy snapshot policy, fair scheduling and revision-backed class-PDF source requirements. Reconciled once more on 2026-12-28 for the owner-approved web-first architecture (documentation only; section 12). |

**Evidence labels.** *Implemented* = present in source. *Partial* / *Missing* = as stated. *Runtime-unverified* = depends on Redis, storage, the PDF browser, the worker process or a populated tenant schema and was not exercised. *Runtime-checked (scratch)* = exercised once by a throwaway script outside the repository (section 6.3); it proves library behaviour, not application behaviour.

Paths are under `apps/api/` unless stated. Line numbers are at the base commit.

> **Reconciliation notice (2026-12-28).** Sections 1-6 describe the code at the base commit `0f496e4`; S1 and S2 were merged afterwards (`a05fcd9`), so findings 5-7 and gap rows C1-E1 are historical as written. The owner approved a web-first architecture on 2026-12-28. **Section 12 is the authoritative record of what changed.** Where an amended item (D1, D5, D9, A3, the S3/S6/S8 scope, the "separate, not R2.4" boundary, sections 8.3, 9 and 10) differs from section 12, section 12 governs, and the amended text is marked "Amended 2026-12-28".

---

## 1. Summary of findings

1. **R2.4 has no foundation in the schema yet.** `ReportCardRevision.templateVersionId` and `brandingSnapshotId` exist as nullable columns with the comment "R2.4 (no FK yet)" (`prisma/tenant.prisma:660-661`). No `ReportTemplate*`, `ReportBrandingSnapshot`, `ReportDocument` or `ReportPdfJob` model exists anywhere in `prisma/`, `src/` or migrations. Release (`ReportCardLifecycleService.releaseApproved`) never writes either column, and `contentHashOf` does not cover them.
2. **Released reports do not render identically after branding or template changes.** The released *content* is frozen (revision snapshot, remarks); the *presentation* is resolved live on every render from `SchoolSettings`, `School.logoUrl` and the school's current template (`ReportCardRenderer.context`, `resolve`; `report-card-renderer.service.ts:64-92`). A school that changes template, colours, motto or address changes how every previously released card prints.
3. **The HTML renderer itself is single-version.** `RENDER_VERSION = "1"` (`pdf-cache.service.ts:33`) is only a cache-busting constant. Old layouts are not callable. A stored "template version" record alone cannot reproduce an old layout after a renderer change; either issued PDF bytes or addressable renderer versions are needed (decision D1).
4. **Correction to the R2.1 design premise: branding asset bytes are probably not mutable in place.** The design (`REPORT_CARDS_PHASE0_DESIGN.md` §1.3) and `pdf-cache.service.ts` header say logo, stamp, signature and letterhead "reuse the same URL paths". In source, `SupabaseStorageService.upload` writes to `{folder}/{uuid}{ext}` with `upsert: false` (`supabase-storage.service.ts:23-27`), and nothing in `school` or `school-settings` ever deletes an uploaded asset. Each upload therefore produces a new URL and leaves the old object in place. A snapshot that records asset URLs (plus a content hash) is feasible, but only while no deletion/lifecycle job exists and the public bucket is never rewritten. This is code-derived and **runtime-unverified** (bucket policies, manual edits and any future cleanup are not visible in source). The cache key's `updatedAt` proxy still cannot tell *which* asset was printed.
5. **The class-PDF job ID is the content hash and carries no tenant.** `enqueue(hash, …)` (`report-card-render.usecases.ts:123`) on one global BullMQ queue `report-card-class-pdf` (`class-pdf.queue.ts:25`). BullMQ silently ignores a second `add` with an existing `jobId`.
   - **Runtime-checked (scratch), BullMQ 5.79.2, Redis 7.0.15:** a second add with the same ID but a different school's payload never ran, and its poll saw the first job's `completed` state and data.
   - Practical collision likelihood is low (the hash includes both `updatedAt` timestamps and the data). It is **structurally unguarded**, and the acceptance criterion ("cannot share a job identity") is not met.
   - **The obvious fix is invalid.** A two-segment custom ID such as `{schoolId}:{hash}` is rejected by BullMQ 5 (colon is the Redis key separator). **Runtime-checked (scratch), BullMQ 5.79.2:** `school1:deadbeefdeadbeef` threw `Custom Id cannot contain :`. The R2.1 design proposed the same shape (`REPORT_CARDS_PHASE0_DESIGN.md:576`, `"{schoolId}:{reportPdfJobId}"`), so that row must not be implemented as written. Section 8.1 specifies a valid format.
   - **Latent defect in the current ID, same cause family.** BullMQ also rejects integer-like custom IDs (`Custom Id cannot be integers`; probed: `123456` and `1234567890123456` rejected, `0123456789012345` and `9999999999999999` accepted). The current ID is 16 hex characters, so a hash made only of digits 0-9 that round-trips as an integer would make `enqueue` throw. Probability is roughly 1 in 2,000 hashes (inferred from the rule; only the four samples above were probed). It would surface as a 500 on a class-PDF miss.
6. **Status polling is not bound to a tenant or class.** `ClassPdfStatusUseCase` rejects families and then returns `queue.getJob(jobId).getState()` for any ID (`report-card-render.usecases.ts:129-134`). Any staff caller holding `report_cards.view` (including an ASSIGNED class teacher) can learn whether an arbitrary 16-hex ID exists in the shared queue and its state, regardless of school or class. Impact is existence/state only (no bytes), but it is the REM-011 finding and is open. The status route also lacks the `report_cards.pdf` plan gate that `/class-pdf` has (`report-card.routes.ts:34-35`).
7. **Retry/recovery is unsafe today, within a single school.** Three independent defects:
   - A **failed** job keeps its ID for `removeOnFail: 500` jobs. **Runtime-checked (scratch):** re-adding the same ID did not run again and the state stayed `failed`. The route re-enqueues the same hash on the next request, so a failed class PDF cannot be retried until the failed job ages out of the retention window (the window is a count, not a time).
   - A **completed** job is retained under the same ID (`removeOnComplete: 500`). `PdfCacheService.writeAndEvict` treats an upload failure as non-fatal. If the file is missing afterwards, the poll says `done`, the repeated request is a cache miss, `enqueue` is a no-op, and the client loops on 202 → `done` → 202. Inferred from source plus the scratch result; the storage half is runtime-unverified.
   - The worker re-gathers cards, so its hash can differ from the job ID if a card changed in between; the status says `done` but the original request still misses (acknowledged in the worker comment, `class-pdf.worker.ts:12-18`).
8. **Load limits exist only as incidental constants.** Worker `concurrency: 1` per worker process (`class-pdf.worker.ts:28`), browser `MAX_AT_ONCE = 2` (`browser.service.ts:43`), `attempts: 2` with 5 s exponential backoff, 120 s class render timeout (`pdf-generator.service.ts:12`). There is no per-school fairness, queue-depth cap, class-size cap, request rate limit, job TTL, or stalled/lock configuration. One school's large class blocks every school behind it on the single global queue.
9. **The PDF cache is not an archive and can thrash.** Folders are `schools/{schoolId}/report-cards/{termId}/{single|classes}/{id}/`, each holding at most one file: every write deletes every other `.pdf` in the folder (`pdf-cache.service.ts:142-148`). Alternating requests that legitimately differ (staff `?template=` override vs the school template; `include=published` vs `include=all` on the same class folder) evict each other and force re-renders. `listFolder` is limited to 100 names (`supabase-storage.service.ts:124`).
10. **Single-card staff PDFs and class PDFs still read the legacy dual-written columns**, not the revision tables: `loadCard` staff branch uses `snapshotOf(row)` and `row.teacherRemark`; `loadClassPdfItems` uses `repo.cardsOfStudents` and `isVisibleCard(c.status)`. Families read `currentReleased` revisions. This works while dual-write holds, but the R2.2 "contract" migration would silently break R2.4 paths and the two readers can diverge.
11. **Frontend has no R2.4 surface and no consumer of class PDF at all.** The only template UI is `ReportCardTemplateTab` (school-wide choice plus letterhead upload). `grep` finds no web use of `class-pdf`. `report-card.api.ts` still calls routes that do not exist (`/report-cards/bulk`, `/me`, `/my-children`, `/:id/send`), which was the deferred frontend reconciliation. **Amended 2026-12-28:** the parent/student web view and the client reconciliation it needs are now part of R2.4 scope (W1, section 12). The letterhead upload in the web app posts to `/school/settings/letterhead` while the API route is `/school-settings/letterhead` (see 3.6).

---

## 2. Current-state inventory

### 2.1 Schema and migrations

| Item | State | Evidence |
|---|---|---|
| School-wide template choice: `SchoolSettings.reportCardTemplate` (default `classic`), `reportCardLetterheadUrl`, `letterheadContentTopMm/BottomMm`, `updatedAt` | Implemented | `prisma/tenant.prisma:509-530`; migration `20260818233340_add_report_card_letterhead` |
| Singleton `SchoolSettings` | Implemented | migration `20261116110000_school_settings_singleton`; `SchoolSettingsRepositoryImpl.upsert` |
| Logo: lives on the **public** `School` row (`logoUrl`), not tenant settings | Implemented | `ReportCardRenderer.context` reads `schoolRepository.findById`; `UploadLogoUseCase` |
| Stamp / signature: tenant `SchoolSettings.stamp`, `signature` (public bucket URLs) | Implemented | `UploadStampUseCase`; mapper `school-settings.mapper.ts:47-48` |
| `ReportCardRevision.templateVersionId`, `brandingSnapshotId` | **Partial** — nullable, no FK, never written, not in `contentHash` | `tenant.prisma:660-661`; `contentHashOf` in `report-card-lifecycle.service.ts:30` |
| `ReportRelease` (class/term release record) | Implemented | `tenant.prisma` model `ReportRelease`; migration `20261211090000_report_card_revisions` |
| `ReportTemplate`, `ReportTemplateVersion`, `ReportTemplateAssignment`, `ReportBrandingSnapshot`, `ReportDocument`, `ReportPdfJob` | **Missing** (proposed in `REPORT_CARDS_PHASE0_DESIGN.md` §5, lines 337-343) | repo-wide search finds none in `prisma/`, `src/`, migrations |
| Public-schema changes | None needed for any R2.4 item identified; all proposed entities are tenant-scoped | — |
| Tenant migration execution | Blocked by an **operational gate**: R0.2 migration-runner repair is unproven and out of scope (`REPORT_CARDS_R2_3_DECISIONS.md:178`) | — |

### 2.2 Settings and template resolution

| Item | State | Evidence |
|---|---|---|
| Template catalog (four code templates) | Implemented | `infrastructure/pdf/report-card.html.ts` `REPORT_CARD_TEMPLATES`, `TEMPLATE_CATALOG` |
| Resolution order: `?template=` (staff only) → saved school setting → `classic`; letterhead needs image **and** plan feature `report_cards.letterhead`, else `fellBack` to classic (explicit request is refused) | Implemented | `ReportCardRenderer.resolve` (`:84-92`), `requestedFor` in `report-card-render.usecases.ts` |
| Families always get the school template | Implemented | `requestedFor` |
| Template choice is read **at render time**, not stored with the revision | Gap vs R2.4 | `resolve`, `context` |
| Settings writes: `PUT /school-settings` (`reportCardTemplate`, `reportCardLetterheadUrl`, offsets) needs `school_settings.manage`; stamp/signature/letterhead upload endpoints exist | Implemented | `school-settings.routes.ts:50-54`, `update-school-settings.usecase.ts` |
| `reportCardLetterheadUrl` accepts any URL via `webUrl(true)`; the renderer only loads `https:` images from the Supabase host (`allowedImageHosts`, `report-cards.container.ts:48`; `browser.service.ts:63-69`). Any object on that host (including another school's public path) is loadable | Observation | `school-settings.dto.ts:27-28` |
| Assignment by class, level, branch or period | **Missing.** Inputs exist: `Class.level`, `Class.branchId`, `Term` (`classOf` selects `level`, `branchId`) | `report-cards.repository.ts` `classOf` |

### 2.3 Renderer, HTML and cache

| Item | State | Evidence |
|---|---|---|
| Content comes only from the frozen snapshot plus remarks; no live sheet reads | Implemented; unit-tested | `templateDataFor`; `render.test.ts:255` |
| Output escaping, https-only images, hex colours; scripts disabled; request interception allows only `data:` and https from allowed hosts | Implemented; browser behaviour **runtime-unverified** | `report-card.html.ts` (`esc`, `safeImage`, `safeColor`); `browser.service.ts` `render` |
| Cache key `sha256(RENDER_VERSION, template, data, school.updatedAt, settings.updatedAt)` truncated to 16 hex (64 bits); **no tenant or asset identity** | Implemented; over-invalidates (any settings change) and under-identifies (which asset bytes) | `pdfHash` (`pdf-cache.service.ts:67`) |
| Cache path includes `schoolId`, so storage isolation between schools is by path | Implemented (path); bucket-level access runtime-unverified | `report-card-renderer.service.ts:116,132` |
| Single-flight de-duplication | Implemented **in-process only**; not across worker/API processes | `PdfCacheService.inflight` |
| Eviction on every write, best-effort, background, non-fatal upload | Implemented; see thrash finding | `writeAndEvict`, `evictOld` |
| Issued PDF retained as a record | **Missing** | cache header comment; `evictOld` |
| Renderer addressable by version | **Missing** (one HTML module) | `REPORT_CARD_TEMPLATES` |

### 2.4 Routes and use cases

| Route | Guard | State |
|---|---|---|
| `GET /report-cards/templates`, `/template-preview` | `report_cards.view` or `school_settings.view`; staff only in use case | Implemented |
| `GET /report-cards/:id/preview` | `report_cards.view` | Implemented; family sees released revision |
| `GET /report-cards/:id/pdf` | `report_cards.view` + plan `report_cards.pdf`; same card visibility predicate; synchronous render on miss | Implemented; the plan gate runs before ownership (handoff F-4, open) |
| `GET /report-cards/class-pdf` | `report_cards.view` + plan `report_cards.pdf`; staff only; `mayViewClass` (ALL / BRANCH of class / class teacher); hit → 200, miss → 202 + job | Implemented; runtime-unverified |
| `GET /report-cards/class-pdf/status/:jobId` | `report_cards.view` only; families refused | **Partial** (no tenant/class binding) |
| Per-card PDF requests vs class jobs | Per-card is synchronous with in-process single-flight; class is queued | Different mechanisms, no shared limiter |

### 2.5 Queue, worker, Redis

| Item | State | Evidence |
|---|---|---|
| Queue `report-card-class-pdf`, global, one Redis connection shared with all queues | Implemented | `class-pdf.queue.ts:25`; `connection.ts` |
| Job ID = content hash; job data `{schoolId, tenantSchema, termId, classId, template, include}` | Implemented | `class-pdf.queue.ts`; `report-card-render.usecases.ts:123` |
| Options: `attempts: 2`, exponential 5 s, `removeOnComplete: 500`, `removeOnFail: 500` | Implemented | `class-pdf.queue.ts:27-34` |
| Worker `concurrency: 1`; runs inside `TenantContext.run({tenantSchema, schoolId})`; **no access check** (trusted), no `lockDuration`, no job timeout other than the 120 s render timeout; Sentry only on final failure | Implemented; **runtime-unverified** | `class-pdf.worker.ts` |
| Redis key construction | **Library-defined** (`bull:report-card-class-pdf:{jobId}`); the application builds no keys and has no tenant prefix; no Redis `maxmemory`/eviction policy is configured in the repo (`docker-compose.yml` uses plain `redis:7`) | `class-pdf.queue.ts`; `docker-compose.yml` |
| Worker shutdown | `worker.ts` calls `initWorkers()` with no graceful close; owned by R0.7 (`feat/r0.7-worker-lifecycle`), not on this branch | `worker.ts` |
| Bull Board exposure of job data (`schoolId`, `tenantSchema`) | `/admin/queues` requires `platform.queues.view` | `app.ts` |
| Retention | Count-based (500 per outcome, across all tenants); no time TTL | `class-pdf.queue.ts` |

### 2.6 Storage

| Item | State | Evidence |
|---|---|---|
| PDF cache in the **private** bucket, `putAt` with `upsert: true` | Implemented | `supabase-storage.service.ts:110-113`, container `pdfCacheStore` |
| Branding assets in the **public** bucket under `schools/{schoolId}/{stamp|signature|letterhead|logos}/` | Implemented | upload use cases |
| Asset names are UUID-based, never overwritten, never deleted by any code | Implemented (source); bucket behaviour runtime-unverified | `SupabaseStorageService.upload`; searches of `modules/school*` |
| Access control for PDFs is route/use-case level only; no signed URLs for PDFs (bytes streamed through the API) | Implemented | controller `pdf`, `classPdf` |
| Cleanup | Eviction only inside the same folder; no term/school-level cleanup; no TTL | `evictOld` |

### 2.7 Web and contracts

| Item | State | Evidence |
|---|---|---|
| `packages/contracts/src/report-cards.ts`: `ReportCardTemplateKeys`, `ReportCardPreview`, `ClassPdfQueryRequest`, `ClassPdfQueued`, `ClassPdfJobStatus`, `ClassPdfJobParamsRequest` (regex `^[0-9a-f]{16}$`) | Implemented | `report-cards.ts:78-119`; same regex in `report-card.dto.ts:11` |
| Template settings UI | Implemented (school-wide only) | `apps/web/src/features/school/components/settings/report-card-template-tab.tsx` |
| Class-PDF consumer, issued-PDF viewer, assignment UI | **Missing** | no web references |
| Report card API client calls non-existent routes | Existing defect, **out of scope** | `report-card.api.ts` |
| Letterhead upload path mismatch (`/school/settings/letterhead` vs `/school-settings/letterhead`) | Existing defect, **out of scope**; noted because slice 3 touches settings UI | `school-settings.api.ts:53` vs `school-settings.routes.ts:54` |

### 2.8 Tests

| Area | Coverage | Limit |
|---|---|---|
| `tests/report-cards/render.test.ts` | Escaping, template fallbacks, preview, snapshot-only data, single-PDF cache hit/evict, class PDF queue, BRANCH scope, status staff-only | Fake queue, fake cache store; no Redis, no storage, no browser, no second school |
| `report-cards.http.db.test.ts:177` | Guardian gets 403 on `/pdf` (plan gate) | Asserts the gate, not isolation |
| Policy/read-scope tests | Visibility predicates | Not about queue identity |
| PostgreSQL-backed tests | Exist for revisions, lifecycle, source lock, desk, rollout | None for template, branding or PDF jobs |
| CI | `.github/workflows/ci.yml` provides Postgres 16 and Redis 7 services and runs `npm test -w apps/api` | No report-card test performs a BullMQ or Redis operation: `tests/report-cards` only uses the in-memory fake queue (`render.test.ts:61`) and, in several `*.http.db.test.ts` files, `redisConnection.disconnect()` in cleanup |

---

## 3. Threat and consistency review

Each item: **risk** → **current evidence** → **exposure**.

### 3.1 Tenant isolation and job identity
- **Job ID collision across schools.** Hash excludes `schoolId`/`tenantSchema`; queue is global; BullMQ ignores duplicate IDs. *Runtime-checked (scratch):* B's job never ran and B's poll saw A's state. *Exposure:* low probability, unbounded consequence (B never gets a PDF while the status says `done`, and B's repeated request keeps missing); also a cross-tenant observation channel.
- **Different identities that should be separate.** Today one ID conflates *queue job identity*, *cache identity* and the *status handle*. The cache identity (content hash) is correct to keep content-addressed; the queue/status identity needs tenant (and ideally request) scope.
- **Job data is trusted.** The worker uses `schoolId`/`tenantSchema` from the payload without re-verification. This is safe only if the producer is the route. Nothing else can enqueue (no other producer found), but a poisoned payload (Redis compromise, a future producer) would run in any tenant context. Mitigation belongs in the design (tenant-scoped job row verified by the worker), not as a new trust assumption.

### 3.2 Enumeration and authorization at enqueue and poll
- **Enqueue** is correctly authorised: staff only, `report_cards.view`, plan `report_cards.pdf`, `mayViewClass` (ALL, BRANCH of the class's branch, class teacher). Families are refused first. *Runtime-unverified over HTTP* (the use-case tests use fakes).
- **Poll** checks only "not a family". No tenant, class or requester binding. 16 hex = 64 bits: random guessing is impractical, but IDs are not secrets (they appear in poll URLs, logs, Sentry `extra`, Bull Board). A `done` response also tells a caller from another school that identical content has been rendered elsewhere.
- **Poll vs gate mismatch:** `/class-pdf` requires `report_cards.pdf`, status does not. Minor, but a downgraded school can still poll.
- **`/:id/pdf` ordering (F-4):** plan gate before ownership returns 403 to a guardian for a card they cannot see; this does not reveal card existence but is inconsistent with preview (404).

### 3.3 Cache and storage path isolation
- Paths embed `schoolId`, so the *path* cannot collide across schools. The hash is only the file name inside a school/term/class folder. Storage RLS/bucket policy is not visible in source: **runtime-unverified**. Because the service-role key is used (`env.supabase.serviceKey`), isolation is application-enforced only.
- **Eviction thrash and races** (see 3.7): one folder, one retained file, concurrent writers with different hashes can each evict the other's just-written file.
- **Cross-readability of the public bucket:** assets are public URLs; the renderer permits any path on the Supabase host. A school that sets `reportCardLetterheadUrl` to another school's object path will print it. Low impact (public anyway) but it defeats "tenant-bound" claims about assets.

### 3.4 Stale template and branding
- **Live resolution** (finding 2). Letterhead offsets, colours, motto, address, school name all come from current settings.
- **Over-invalidating key:** any `SchoolSettings` or `School` update (including unrelated fields) changes `updatedAt` and re-renders everything.
- **Under-identifying key:** it records *that something changed*, not *which asset bytes* were used. It cannot prove that two renders used the same logo.
- **Plan downgrade:** a released card printed with `custom_letterhead` silently becomes classic after a downgrade (`fellBack`). For historical documents this is a rendering change caused by a billing event.
- **Staff override divergence:** staff `?template=` on a released card yields a PDF that differs from the family's; both live in the same cache folder.

### 3.5 Immutability of released output
- Content immutability is strong (revision trigger, content hash, R2.2/R2.3 tests). Presentation immutability is absent. Only an *issued PDF* (bytes) or *versioned renderer + frozen config + frozen assets* can satisfy "render identically".
- `RENDER_VERSION` bumps retire all cache entries; without archived bytes, a renderer change alters every old released card's output.

### 3.6 Race conditions and duplicate jobs
- **API vs worker double render:** single-flight is per process; the API (single card) and worker (class) never share it. Two API instances can both render the same card.
- **Enqueue de-dupe window:** between `peek` miss and `enqueue`, a second request can also enqueue; the identical ID makes this benign. After a tenant-scoped ID is introduced, de-dupe must be preserved deliberately (see slice S3).
- **Gather-then-hash drift:** route computes the hash from one read; the worker recomputes from another. If a card is amended/released between them the job's output lands under a different hash than the one the client will request.
- **Worker retry after partial work:** `attempts: 2`; a first attempt that uploaded but failed afterwards will be redone. Writes are idempotent by path (`upsert: true`).
- **Release vs PDF:** class PDF `include=published` reads legacy `status`; the PDF read does not take the R2.3 source lock (not verified for every path). The effect is a PDF that is a consistent mix at worst (each card reads one row); not an integrity problem, but "all-required per class" is not reflected in the PDF.

### 3.7 Retries, retention and cleanup
- Failed jobs cannot be retried by re-requesting (finding 7, runtime-checked). Completed jobs are retained and can mask a missing file (finding 7, inferred).
- Retention is count-based across all tenants (500): high volume from one school ages out other schools' records and changes what `unknown` means in the poll; a `unknown` is ambiguous (never existed vs aged out vs cross-tenant).
- No cleanup of PDFs when terms close, cards are withdrawn, or schools are deleted/released (no storage cleanup was found in the school lifecycle use case by search; runtime-unverified).
- `listFolder` caps at 100 entries; eviction therefore cannot clear a folder with more.

### 3.8 Process and browser safety (runtime-unverified)
`--no-sandbox`, `--single-process` and `--no-zygote` mean a renderer crash takes the whole browser; recovery relies on the `disconnected` handler resetting a cached instance. A timeout in `page.pdf` after `page.setContent` leaves a held slot only until the `finally` closes the page. None of this was exercised here.

---

## 4. Gap matrix

| # | R2.4 item / acceptance | Current evidence | Remaining gap | Status |
|---|---|---|---|---|
| A1 | Immutable template **version** snapshots | Columns `templateVersionId` unused, no model | Model + write at release + hash coverage + renderer addressability | Missing |
| A2 | Immutable **branding** snapshots (separate from A1) | `brandingSnapshotId` unused; asset URLs are UUID-named and not deleted (source) | Content-addressed snapshot of name, motto, address, colours, asset URLs (+ hash), letterhead offsets; written at release | Missing |
| A3 | Previously released reports render identically after branding/template changes. **Amended 2026-12-28:** *web consistency* = the same frozen revision content plus the frozen template/branding configuration of that revision; no promise of pixel-identical rendering across future frontend deployments. *Byte stability* applies only to a generated individual PDF, which is retained write-once once created (D1 as amended) | Live resolution; renderer single-version; cache is not an archive | Frozen template/branding snapshots (S4/S5) read by both the web view and every PDF; write-once individual PDF on first request (D1 as amended); renderer version addressable for a document not yet generated | **Not met** |
| B | Template assignment by class, level, branch, period | One school-wide setting | Assignment model, precedence, resolver, permission, UI (D3, D7) | Missing |
| C1 | Tenant-namespaced PDF job IDs | Hash-only ID, global queue | Tenant-scoped job identity; separate cache identity | **Not met** (REM-009) |
| C2 | Identical content in two schools cannot share a job identity | Runtime-checked collision semantics | As C1 plus a two-school test against real Redis | **Not met** |
| D1 | Tenant/class-bound status polling | Poll by raw ID after "not family" | Lookup in tenant schema, `mayViewClass` for the job's class, unknown → 404 | **Not met** (REM-011) |
| D2 | A school cannot use polling to discover another school's job | Same | Same plus uniform not-found for foreign and absent IDs | **Not met** |
| E1 | Retry/recovery | Failed ID is sticky; completed ID can mask a missing file | Explicit retry/requeue semantics, job record with attempt/last error, hit-validation before trusting `done` | **Not met** |
| E2 | Load limits | Incidental constants | Defined per-school and global limits, class-size cap, queue depth, TTL (D6) | Missing |
| E3 | "PDF failures can be retried/recovered safely within defined load limits" | Neither "safely" nor "defined" holds | E1 + E2 + tests under load | **Not met** |
| F | Preserve R2.3 behaviour | Not touched | Every slice must keep R2.3 tests green | Constraint |
| W-A | *Added 2026-12-28.* Parent/student web view of a released report from the released revision | Server projection exists (`familyCard`, `currentReleased`); web client calls non-existent routes and waits for a `pdfUrl` no API returns | View model from the revision, client reconciliation, responsive page (W1) | Implemented in W1 (PR for #202, awaiting review) |
| W-B | *Added 2026-12-28.* Web view and release independent of Redis, worker, Chromium and storage | Release has no PDF step; the web read path has not been tested without them | Explicit availability tests (W1) | Proven by W1 tests (dependency isolation by construction and mocks; no real outage test) |
| W-C | *Added 2026-12-28.* Individual PDF queued and bounded, not unbounded inline rendering | `GET /:id/pdf` renders inline in the API process (`browserService`, `MAX_AT_ONCE = 2`, no cap on waiters seen) | Queued on-demand document with bounds and telemetry (W3, W4) | **Not met** |
| W-D | *Added 2026-12-28.* Staff reads of a released report use the released revision | `loadCard` staff branch reads legacy mirror columns (`report-card-render.usecases.ts:74-76`) | Reader migration (W1) | Implemented in W1 (PR for #202, awaiting review) |

---

## 5. Reconciliation with approved decisions and distinctions the issue asks for

**Source hierarchy.** The R2.1 design (`REPORT_CARDS_PHASE0_DESIGN.md`) is a *proposal*. R2.2 record: template/branding stay NULL until R2.4 (`modules/report-cards.md:165`; `REPORT_CARDS_R2_2_PIECE_3_IMPLEMENTATION_NOTE.md:39`). R2.3 decisions (`REPORT_CARDS_R2_3_DECISIONS.md`) approve the review workflow, strict-separation option, published-route retention, Desk UI, permission rollout and explicitly put "R2.4 Template Studio/PDF archive" and class-PDF tenant isolation **out of scope** (lines 117, 178). No approved decision settles any R2.4 design question; this discovery therefore derives none of D1-D8 from prior approvals. I did not reopen any R2.3 decision. **PD-14 (assignment granularity) and PD-13 (issued-PDF storage/retention) were explicitly deferred to R2.4** (`REPORT_CARDS_PHASE0_DESIGN.md:719,726`). I found no recorded PD-5 volume figures outside the design's own request for them.

**Distinctions.**
- *Template definition/version* = what layout/config was chosen (base key, config, `renderVersion`). *Branding/assets snapshot* = the data and files printed (names, colours, asset URLs/hashes, offsets). They change for different reasons (a school edits its motto without changing template) and need separate records (A1 vs A2). This also lets two templates share one branding snapshot.
- *Preserving* released output = keep what was issued (bytes, or inputs sufficient to reproduce). *Regenerating* = produce a new rendering on purpose (new template, a correction). R2.4 must provide preservation without making regeneration impossible: a **regenerate** is a new `ReportDocument` for a revision, never an overwrite.
- *Current school-wide selection* (the existing setting) becomes the **default** rung of an assignment model; it should keep working untouched for schools that configure nothing.
- *Per-card PDF* vs *class/batch PDF*: a per-card PDF can be an issued record of a specific revision; a class PDF is a derived convenience built from many revisions (and optionally drafts with `include=all`). They need different identity, retention and limits.
- *Viewing* vs *downloading* (**added 2026-12-28**): viewing a released report in the web app is the primary experience, depends on neither the PDF queue nor the PDF plan feature, and reads the released revision. A PDF is an on-demand export of the same revision, queued, gated by `report_cards.pdf`, and retained once generated.
- Five identities, currently collapsed into one hash, must be separated: **queue job identity**, **authorization** (who may enqueue/poll: tenant + class scope), **status lookup handle**, **storage identity** (path), **cache identity** (content hash).

---

## 6. Verification performed for this document

### 6.1 Method
Source inspection of the files cited above at `0f496e4`; `git` history inspection; one scratch runtime probe (6.3). **No application tests, typecheck or build were run** and no application code changed, so no claim here rests on a passing application test.

### 6.2 Documentation checks
See section 11.

### 6.3 Scratch runtime probe (not part of the repository)
A throwaway script (kept outside the repository, in the session scratchpad) used the repo's installed `bullmq` 5.79.2 against a local Redis 7.0.15 started for the probe on port 6390 and shut down afterwards. It used the same job options as `class-pdf.queue.ts` and a no-op worker (no browser, no storage, no tenant context).

| Probe | Result |
|---|---|
| Add job `deadbeefdeadbeef` for school A, let it complete; add the same ID for school B | Only A's payload ran; B's `getJob` returned state `completed` with `data.school = "A"` |
| Add a job that throws twice (`attempts: 2`) so it ends `failed`; add the same ID again with a payload that would succeed | Did not run; state stayed `failed` |

A second scratch run (same library, Redis and port, default job options) probed custom-ID validation:

| Probe | Result |
|---|---|
| `school1:deadbeefdeadbeef` | Rejected: `Custom Id cannot contain :` |
| `school1:abc:def` (three segments) | **Accepted** and stored verbatim. This is an undocumented quirk and must not be relied on |
| `123456`, `1234567890123456` | Rejected: `Custom Id cannot be integers` |
| `0123456789012345`, `9999999999999999`, `deadbeefdeadbeef` | Accepted |
| `job-` + 64 hex (sha256) | Accepted, stored verbatim (68 characters) |

This establishes BullMQ's duplicate-ID and ID-validation behaviour with the application's options. It does **not** establish application behaviour of the route, worker, storage or browser.

### 6.4 Still runtime-unverified
Redis persistence/eviction in deployment, worker behaviour under load and crash, puppeteer rendering and `--single-process` stability, Supabase bucket policies, storage list/delete behaviour, behaviour of the public asset bucket under future cleanup, HTTP-level class-PDF authorization (only use-case tests with fakes exist), and every populated-tenant migration question.

---

## 7. Approved product decisions

The owner approved D1–D9 on 2026-12-22, with the D4 clarification below. These decisions authorize the design direction only; implementation still requires a separate explicit go-ahead.

| ID | Decision | Why it cannot be derived | Recommended default |
|---|---|---|---|
| **D1** | How released output is preserved: (a) store the **issued PDF bytes** at release; (b) keep renderer versions addressable and re-render; (c) both | PD-13 explicitly deferred to R2.4; trades storage cost against fidelity and against renderer-code maintenance | **Amended 2026-12-28 (owner):** (c) with a lazy issue. The individual issued PDF is created **on first request** for a released revision and is **write-once** for that revision/document identity; nothing is generated automatically at release. Keep the current and previous `renderVersion` addressable so a report whose PDF has not yet been generated, or whose file is lost, can still be produced from the frozen snapshots. Consequence: PDF bytes are pinned only from first generation. *Previously:* store the issued single-card PDF at release through a durable handoff written in the release transaction. |
| **D2** | Template scope in R2.4: only the four built-in keys versioned, or school-defined templates with editable config (sections, labels) | R2.1 §7 describes configurable templates; arbitrary designer is a stated non-goal; the amount of configuration is undecided | Built-in keys only, with a versioned "selection + config" record; no editor or school-defined templates in R2.4 (Studio is a later slice) |
| **D3** | Assignment model: dimensions, **precedence**, period semantics, and **when** the template is resolved (draft, submit, release) | PD-14 deferred; not set by R2.3 | Default (school) → branch → level → class, most specific wins; optional term/period restriction; resolve and freeze **at release** (preview shows current resolution); a later assignment change never alters released revisions |
| **D4** | Legacy report backfill | SchoolOS has no existing report-card data or released reports to preserve. | **Approved:** no backfill, reconstructed snapshots, or legacy-report migration is required. Create immutable template and branding snapshots for report revisions released after R2.4 is implemented. |
| **D5** | Retention of archived PDFs and class PDFs | Storage cost, legal/records expectations, PD-13 | **Owner decision 2026-12-28:** retention applies to individual PDFs **once generated** (kept for the life of the revision record, never evicted); no PDF exists until requested. Temporary class and bulk-export artifact bytes are retained for **24 hours after terminal ready/partial-failure state**, then deleted. Export status/audit metadata follows the existing audit-record retention policy and must not contain report contents. |
| **D6** | Numeric S3 control values: per-school concurrency, maximum cards per class job, queue depth, request rate, global window and queued-job TTL | PD-5 volume figures were requested (design says "No default") and none were found; numbers are an owner/ops call | Keep production S3 values explicitly undecided until actual on-demand workload and staging evidence exist; require validated, explicit production configuration and fail startup when required bounds are missing or inconsistent. Do not select defaults from school counts. S2 retry/stall semantics remain governed by the already merged S2 implementation and are not an S3 capacity limit. |
| **D7** | Who manages templates/assignments | Design proposes `report_cards.templates.manage` or reuse of `school_settings.manage`; a new permission triggers the dry-run rollout rules approved in R2.3 G8 | Reuse `school_settings.manage` for the school default; introduce one new sensitive permission only when assignment overrides ship, with the same dry-run-first rollout |
| **D8** | Class-PDF source and **draft handling**: released cards re-rendered from their frozen revision data and snapshots, or merged archived PDFs; and how `include=all` draft rows (which have no release-time snapshot) are rendered | Affects fidelity, cost, and whether class PDFs are "records"; draft handling is a product rule | Released cards: re-render from frozen data and the revision's own snapshots (class PDF stays derived, never an archive). Draft rows: rendered with the **current** resolved assignment/default and live branding at request time, always watermarked DRAFT, never archived, never recorded as an issued document (details in 8.4) |
| **D9** | What users see when a report is released but its archived PDF is not ready (section 8.3; amended 2026-12-28 to on-demand generation), and whether release should wait for the archive | Not decided anywhere; affects family experience and release semantics | **Amended 2026-12-28 (owner):** release does **not** wait and viewing does not depend on any document state. The API exposes `document.state` = `not_requested`, `pending`, `ready`, `failed` for the individual PDF; viewing and release never depend on it. The interim "not yet archived" render is dropped: the web view is the immediate experience and a download is `pending` until generated. *Previously:* states `pending`/`ready`/`failed` with an interim on-demand render or "being prepared". |

**Technical choices for reviewer sign-off (not product, listed for completeness):** (i) job ID format: a colon-free, non-numeric derived ID (S1, section 8.1) replacing `^[0-9a-f]{16}$` in both `report-card.dto.ts:11` and `packages/contracts/src/report-cards.ts:106` — a contract change that needs a compatibility window; (ii) the not-found contract in section 8.2 versus today's 200 `unknown`; (iii) whether the worker sits on a per-school sub-queue/rate limiter or a single queue with a per-school admission check.

---

## 8. Implementation sequence (revised 2026-12-28 for web-first)

Independently reviewable; each slice keeps R2.3 behaviour and tests. None of W1 onward is started or authorized by this document. Migration-bearing slices cannot be applied to live tenants until the operational gate in section 10 is cleared. **Amended 2026-12-28:** this table replaces the earlier S0-S8 table; the mapping from old to new slice names is in section 12.3. The previous S6 outbox design (section 8.3) is superseded by the on-demand document design in 8.3 and 8.5.

| Slice | Content | Boundary | Depends on | Migration |
|---|---|---|---|---|
| **S0** | D1–D9 approved (2026-12-22); web-first architecture approved (2026-12-28) | Decisions only | — | none |
| **S1** — Job identity and poll authorization | **Implemented and merged** (a05fcd9; Issue #160): complete-scope `rcpdf-` job ID, tenant/class-bound status polling | — | — | none |
| **S2** — Retry/recovery semantics | **Implemented and merged** (a05fcd9; Issue #168): bounded retry, age retention, cache-validated `done`, lock/stall settings | — | S1 | none |
| **W1** — Web view API and client | Released-revision view model (derived from `ReportCardTemplateData`, one model for web and PDF); parent/student/guardian web pages on real routes; remove the `pdfUrl` dependency and the calls to non-existent routes; staff reads of released reports from the released revision (replaces the legacy-mirror read); **not** gated by `report_cards.pdf`; independent of Redis, worker, Chromium and storage | API + contracts + web; **no schema** | S1, S2 (merged) | **None**. Implemented on `feature/report-cards-r2.4-w1-web-view`, awaiting owner review: see `REPORT_CARDS_R2_4_W1_IMPLEMENTATION_NOTE.md` |
| **W2** — Frozen branding and template snapshots (was S4 + S5) | `ReportBrandingSnapshot` and template-version records, written in the release transaction; `brandingSnapshotId`/`templateVersionId` FKs; web view and every PDF read the revision's own snapshots. The web view is not offered to schools as the canonical record before W2 ships | tenant schema + renderer | W1 (may be built in parallel); D2, D4; **gate** | tenant migration (additive) |
| **W3** — On-demand individual PDF (reduced S6) | `ReportDocument` created **on first request** (not at release), queued and bounded, write-once, states `not_requested`/`pending`/`ready`/`failed`, S1 identity/poll contract, S2 retry semantics, `report_cards.pdf` gate on download, retention per D5 as amended (8.3, 8.5) | schema + worker + routes | W2; **gate** | tenant migration (additive) |
| **W4** — Bounds and telemetry (S3a) | Per-school concurrent and queued caps and a class-size cap for individual and class jobs; request-rate scope; metrics. Configurable; **no numeric production limit is set or implied**; tuned from observed usage as schools onboard. No multi-school fair dispatcher is required for individual downloads | API + queue/worker config | W3 for individual jobs; the class-export part may start after S2 | none |
| **W5** — Multi-class / school-wide export with fair scheduling (S3b) | Export request fanning out into per-class jobs, **shipped only together with** the approved fair per-school dispatcher (round-robin across non-empty school lanes, bounded consecutive dispatches). Output format, requester permissions and artifact retention are **open owner decisions (12.4)** | schema + API + worker | W4; open decisions 12.4 (1) and (3) | tenant migration (additive) |
| **W6** — Assignment and settings UI (was S7 + S8) | `ReportTemplateAssignment`, resolver at release, permission, settings UI | schema + API + web | W2, D3, D7; **gate** | tenant migration (additive) |
| **Separate, not R2.4** | Letterhead upload path mismatch; contract migration dropping legacy columns (R2.4 readers move to revision tables first, see finding 10); the broader frontend areas other than the report-card parent/student/staff views | — | — | — |

**Implementation status (2026-12-31):** W1–W6 are implemented on PR #209; details, limits and blocked items are in `REPORT_CARDS_R2_4_W2_W6_IMPLEMENTATION_NOTE.md`. Family withdrawal hides the whole card from family access (owner-approved, Issue #177).

**Recommended order:** S0 → S1 → S2 (done) → W1 → W2 → W3 → W4 → W5 → W6; W1 and W2 can proceed in parallel. **S3 stays paused as an implementation item.** The fair dispatcher design is retained as a requirement for W5 only. Multi-class/school-wide export must not ship without it. W1-W3 must not depend on the fair dispatcher.

---

### 8.1 S1 job identity (replaces the `{schoolId}:{hash}` proposal)

**Defect in the earlier proposal.** BullMQ 5 rejects a custom `jobId` with a colon (the Redis key separator; runtime-checked, section 6.3) and rejects integer-like IDs. A job ID must therefore be colon-free and not purely numeric.

**Recommended format:** `rcpdf-` + lowercase hex of `sha256(canonicalJobScope)` (full 64 hex; 70 characters). `canonicalJobScope` is an unambiguous, versioned encoding of `{ schoolId, termId, classId, effectiveTemplate, include, contentHash }` (for example stable-key-order JSON with explicit null/default normalization, then UTF-8 SHA-256). Do not concatenate variable fields without length-prefixing or an unambiguous encoding. Properties:
- colon-free and non-numeric (the `rcpdf-` prefix removes the integer case entirely, including the latent one in finding 5);
- deterministic, so **same exact job-scope de-duplication is preserved** (two staff asking for the same class/term with the same effective template, inclusion mode and content share one job); a different class, term, template or inclusion mode cannot alias merely because the rendered content hash matches;
- different schools, classes, terms, effective templates or inclusion modes get different IDs even when their content hashes match;
- the tenant identity is included in the deterministic hash, providing namespace separation and avoiding exposure of the raw content hash; **this unkeyed hash is not secret, is not an authorization token, and may be computable by anyone who knows both inputs**. Tenant identity checks and caller-context class-scope authorization in section 8.2 remain mandatory;
- **cache identity stays separate:** the storage path and `pdfHash` content hash are unchanged by S1. The job ID is queue/status identity only.

**Required verification:** add a real-BullMQ/real-Redis test using the production canonical-scope helper. Assert same complete scope yields the same ID; changing each of school, term, class, effective template or include yields a different ID; identical content in two schools produces two independent jobs and polls; and BullMQ accepts the production ID. A fake queue is insufficient for these identity/Redis claims.

**Alternative:** an opaque persisted job UUID (a tenant `ReportPdfJob` row, the R2.1 design). It gives tenant binding by schema, per-request retry, attempt history and a durable status that survives Redis loss, but needs a schema change and so cannot be S1. The derived ID is the no-schema bridge; if the persisted row is later adopted, the queue ID becomes that UUID and this format is retired. Either way the queue ID, status handle, authorization and cache identity remain separate things.

**Interaction with S2.** A deterministic ID is still sticky (finding 7). S2 must remove or replace a failed or completed job of the same ID before re-adding it, or add a request/generation component. Do not treat S1 alone as retry-safe.

**Compatibility.** The DTO and contract regexes change from `^[0-9a-f]{16}$` to `^rcpdf-[0-9a-f]{64}$`. During one release window the poll endpoint accepts the old format and answers it as not found (old jobs are not looked up), so an in-flight client degrades to "re-request the PDF" rather than failing validation.

### 8.2 S1 authorization and not-found contract

Two separate layers, in this order.

**Layer 1 — route gates (unchanged, existing 403 behaviour).** Missing authentication, no tenant, no `report_cards.view` permission, a family persona, and a school without the `report_cards.pdf` plan feature are refused with the API's established responses (401/403/plan error) before any job lookup. The plan gate is **added** to the status route so it matches `/class-pdf`. No new policy is proposed for these cases.

**Layer 2 — job lookup, after Layer 1 passes.** These cases must be **indistinguishable**: the same not-found response, with the same status code and body and no job state:
1. the ID does not exist (never created, aged out);
2. the job belongs to another school;
3. the job belongs to this school, but its class is outside the caller's class scope.

How it is decided (merely comparing a supplied class ID is not sufficient):
- read the job by its ID; compare `job.data.schoolId` to the caller's tenant (from the verified request, never from the client);
- take `classId` and `termId` **from the job data**, then resolve the class **in the caller's tenant context** (`repo.classOf`) and apply the existing `mayViewClass` rule (ALL / BRANCH using the class's own branch / ASSIGNED class teacher), with the same fail-closed behaviour for an unknown branch;
- only if all three pass, return the state. A foreign tenant, a missing class and an out-of-scope class all return the not-found response without calling `getState()`.

The existing `ClassPdfUseCase` already resolves the class before enqueue; the poll must repeat that check, because a caller's scope or the class's branch can change between enqueue and poll.

**One not-found response.** Cases 1-3 return one identical response. To keep that simple and safe, an own-school job that merely expired is answered the same way (today it is a 200 `{status:"unknown"}`; whether the single response is that 200 or an HTTP 404 is technical choice ii). What must hold is that no response distinguishes a foreign job from an absent one or from an out-of-scope class.

### 8.3 W3 on-demand individual PDF and revision-backed PDF sources (amended 2026-12-28)

**Superseded.** The earlier design wrote a pending `ReportDocument` per released card inside the release transaction, with post-commit dispatch, a lease and a reconciliation sweep, so every release implied N renders. The owner has replaced it: **no PDF is generated at release.** The release transaction writes only the W2 snapshot rows (cheap database writes).

**Design (recommended; for review).** The database stays the source of truth for a document that has been *requested*.

1. **Identity.** One document per (released revision, kind `single`), with `templateVersionId`, `brandingSnapshotId` and the `renderVersion` frozen on the row when it is created. Unique constraint on (revisionId, kind): a repeat or concurrent request finds the existing row. An amendment is a new revision and therefore a new document; earlier documents are kept (D5).
2. **States.** `not_requested` (no row), `pending` (row exists, queued or rendering), `ready` (object written and verified, `sha256` and `byteSize` recorded), `failed` (retry cap reached, `lastError`). The state is shown only for the PDF; viewing and release never depend on it.
3. **First request.** A permitted caller asks for the PDF: the route creates the row (or finds it), enqueues an idempotent job with a colon-free, non-numeric ID derived from the document ID, and answers 202 with an opaque, server-derived handle. Polling follows the S1 contract: tenant check, then the caller's current scope on the revision's card, one indistinguishable not-found for foreign, absent or out-of-scope handles.
4. **Write-once.** A `ready` document is never overwritten, including after a renderer-version bump. Order: write object, verify it exists, then mark `ready`. An object without a `ready` row is harmless and is overwritten on retry. Replacing a `ready` document is not part of this design and would need a separate decision.
5. **Worker claim and retry.** Compare-and-set claim with a lease; attempts counted; S2 retry and recovery semantics apply (a `failed` document is retried by a new request within bounds; `ready` is trusted only after the object is verified). A bounded sweep re-dispatches `pending` rows whose lease lapsed (documents somebody asked for), following the R0.6 tenant-bounded pattern; there is no sweep over unrequested reports because none are owed.
6. **Bounds.** Individual jobs are queued and bounded by the W4 per-school concurrent/queued caps and telemetry. They do not require the multi-school fair dispatcher. Whether they share the class-export queue or use their own is an implementation detail to be settled in W3 review; a class export must not delay individual downloads indefinitely.
7. **Authorization.** Same as today's card visibility: a family member sees only the current released revision of their own child; staff by class scope. Plan gate `report_cards.pdf` applies to the download and the handle, not to the web view.
8. **Reversal.** A withdrawn revision keeps its document row and bytes (history; D5); withdrawal is a revision state, not a file deletion.

**Revision-backed class-PDF source requirement (unchanged).** `include=published` must load the released revision for each card (frozen content, remarks, `templateVersionId`, `brandingSnapshotId`) and render each page from that revision's snapshots; it must not use `repo.cardsOfStudents` or legacy `snapshotOf(row)` for released cards. The same applies to the staff reader of a single released report (W1). Add explicit tests for: (a) an amended card where the old and current revisions differ; (b) several cards in one class with different release-time snapshot pairs; (c) draft cards in `include=all` using the D8 current/live path without creating a `ReportDocument`; (d) mixed released revisions plus drafts. The broader legacy-column contract migration stays out of scope.

**Prerequisites and non-guarantees.** W3 needs W2's snapshot rows and the live-migration gate. Not verified at runtime: lease/CAS timing, Redis-loss recovery, storage write-then-verify, and behaviour at observed (not assumed) volumes.

### 8.5 W1 web view and individual download rules (added 2026-12-28)

- **One record, no duplicate content.** The web view is rendered from the released `ReportCardRevision` (snapshot, remarks, totals) through the same structured model the PDF templates use (`ReportCardTemplateData`, `templateDataFor`). No second table of report content is created.
- **Frozen presentation.** After W2 the model takes branding and template configuration from the revision's own snapshots. Before W2 the presentation is live (as PDFs are today), so the web view is not announced as the canonical record until W2 ships.
- **Availability.** The web view and release must work with Redis, the PDF worker, Chromium and storage unavailable: the view route does not import or call the queue, the browser or the PDF cache. Verified by an explicit test (section 9, item 12).
- **Entitlement.** The web view is not gated by `report_cards.pdf`; PDF download and PDF status remain gated.
- **Projection.** Families keep the hand-listed allowlist (`family-projection.ts`); no internal field, hash, reason or actor reaches a family response.
- **Superseded revisions (owner decision 2026-12-28).** The current released revision is primary. A previously released revision remains family-accessible by default and is labelled superseded/potentially outdated. A school may explicitly withdraw family visibility without deleting the immutable revision or audit history. Existing parent/student-to-student scope still applies; drafts and unreleased revisions are never exposed.

### 8.4 D8 draft handling and mixed class PDFs

- **Drafts have no snapshot.** `include=all` includes draft revisions (`loadClassPdfItems`, `include === "all"`), which by design have no release-time template/branding snapshot. A draft row is rendered with the **current** assignment/default (the D3 resolver evaluated at request time) and **live** branding, exactly as every render works today.
- **Never mistakable for an issued report.** Draft pages keep the existing DRAFT watermark (`draft` flag, `.watermark` in `report-card.html.ts`). In addition: they are never written to `ReportDocument`, never counted as archived, never stored outside the derived class cache, and a class PDF containing any draft page is served with a non-issued filename marker (e.g. `-DRAFT`) and its response carries a flag such as `containsDrafts: true`. Released pages never carry the watermark.
- **Mixed look, a renderer gap.** `renderReportCardsHtml` takes the theme and background from the **first** card only (`report-card.html.ts:117-121`). Under D8, released cards in one class can reference different snapshots (for example an amendment released after an assignment change), and drafts use the current resolution, so one document can need several looks. W2/W3 (formerly S5/S6) therefore require multi-theme class rendering (one section per distinct template-version and branding-snapshot pair, then drafts), or the owner accepts refusing mixed classes. This is a renderer change and part of the slice that introduces snapshots (W2), not S1-S2.
- **`include=published`** includes only released cards and uses each one's own snapshots; it never contains drafts.

## 9. Verification plan

Tests named here are *proposed*; none exists yet. "DB" = real PostgreSQL via existing `*.db.test.ts` helpers. "Redis" = real Redis (CI already provisions Redis 7); mark any behaviour not exercised as runtime-unverified.

1. **Job identity (real BullMQ + real Redis)** — a test that calls the **real** `Queue.add` against the pinned `bullmq` version and the CI Redis service (not a mocked `queue.add` spy) and asserts: the production ID is accepted; a `school:hash` style ID would be rejected (pins the colon rule); an integer-like ID is rejected and the `rcpdf-` prefix removes that case; the same complete canonical job scope yields the same ID and one job; changing school, term, class, effective template or include yields a different ID; two schools with identical content but distinct tenant scopes create independent jobs, both run, both caches populate, and neither poll sees the other. Replaces the single-school fake queue in `render.test.ts` for identity. A fake-queue test may remain for use-case wiring only.
2. **Authorization and polling (HTTP + DB)** — follows section 8.2, two layers. *Layer 1 (existing 403 behaviour, asserted unchanged):* unauthenticated, no `report_cards.view`, a family persona, and a school without `report_cards.pdf` are refused with the API's established responses and no job lookup occurs. *Layer 2 (after Layer 1 passes):* a foreign school's job ID, an absent ID, and a same-school job whose class is out of scope (BRANCH of another branch; ASSIGNED to another teacher's class) all return the **identical** not-found response, byte for byte, with no job state in the body or headers. Positive cases: ALL, the class's BRANCH and the class teacher get the state. Also: scope changed between enqueue and poll (caller loses the class) is refused; the class is resolved from job data in the caller's tenant context, not from a client-supplied class ID.
3. **Cache/storage path isolation** — path contains the caller's `schoolId` only; attempt to request another school's class via crafted `classId`; assert the class lookup/scope fails before any storage read. Storage tests run against a local fake with Supabase semantics, and **real-bucket behaviour stays runtime-unverified** unless a disposable project is provided.
4. **Immutable historical render (DB)** — release a revision; change template, colours, motto, address and **replace the asset bytes at the same and at new URLs** (letterhead, logo, stamp, signature); re-render the released revision; assert byte-identical or hash-identical output (using the archived bytes, and separately the snapshot-based re-render with a pinned renderer version). Include a plan downgrade after release.
5. **Retry/recovery/load/fairness (Redis, worker)** — failed job is retryable by a new request; a completed job whose cache file was deleted is re-rendered; job abandoned mid-run is recovered via stalled handling; per-school cap and class-size cap enforced. Exercise the chosen fair scheduler with school A already holding a backlog, then enqueue work for school B; assert B is dispatched within the next round of non-empty school lanes and A cannot consume consecutive dispatch slots while B is waiting. Also run concurrent two-school load and assert both make progress; duplicate concurrent requests produce one job per exact tenant/job scope. Browser rendering is stubbed in CI; a separate manual/optional run with the real browser covers puppeteer behaviour and is reported as such.
6. **Eviction and thrash** — alternate staff `?template=` and school template requests on one card; alternate `include=published|all` on one class; assert no loop of enqueue/miss and that archived bytes are never evicted.
7. **Web contract/UI** — contract test pinning the new job ID and status response shapes in `packages/contracts`; UI tests for status polling states (queued/done/failed/not found) and the settings assignment form (existing `apps/web/tests` pattern).
8. **On-demand document (DB + Redis, fault injection; amended 2026-12-28)** — release creates **no** `ReportDocument` and renders nothing; the first request creates one `pending` row and one job; concurrent and repeated requests produce one row and one job (unique key, idempotent job ID); enqueue failure leaves a `pending` row that the bounded sweep re-dispatches; worker crash mid-render produces one `ready` document (CAS claim, idempotent path); a `ready` document is never overwritten, including after a `renderVersion` change; a `failed` document is retried by a new request within the S2 bounds; the API reports `not_requested`/`pending`/`ready`/`failed` accurately and never reports `pending`/`failed` as ready; a foreign, absent or out-of-scope handle returns the same not-found (S1 contract); the download needs `report_cards.pdf`, the web view does not.
9. **Draft vs issued class PDFs** — `include=all` renders drafts with the current resolution, DRAFT watermark and `containsDrafts`; no `ReportDocument` is created; released pages use their own snapshots; a mixed class renders one section per snapshot pair (or is refused per the owner's choice).
12. **Web view (HTTP + DB; added 2026-12-28)** — a family member sees only the current released revision of their own child; another child, another class, a draft and a withdrawn-only card return 404; the response is the hand-listed projection with no internal field; an amendment shows the new revision; the view works with Redis, the PDF worker, Chromium and storage unavailable and without the `report_cards.pdf` entitlement; web and PDF are built from one view model (parity test over the same fixture); after W2, changing branding or template after release leaves the view unchanged; a staff read of a released report equals the family read of the same revision, including while an amendment is open.
13. **Individual download bounds (Redis; added 2026-12-28)** — the per-school caps and the class-size cap enforce on individual and class jobs; a burst of requests for one revision creates one job; telemetry records queue depth, wait and failures. Fair-dispatch tests (item 5) are required for W5, not W3.
10. **R2.3 regression** — the full `tests/report-cards` suite must pass unchanged at every slice.
11. **Migration tests (before any live tenant)** — additive-migration test on a populated tenant schema fixture and idempotency (W2, W3, W5, W6 tables). No D4 legacy report backfill is required because no report-card data exists yet.

---

## 10. Non-goals and operational gates

**Non-goals for R2.4 as scoped here.** A drag-and-drop template designer or school-defined layouts (unless D2 changes); the broader legacy-column contract migration (only the reads of released reports move to the revision tables); frontend areas other than the report-card parent/student/staff views (the report-card client reconciliation is now **in scope**, W1); R2.3 workflow changes or re-opening its decisions; R0.6/R0.7 worker lifecycle work (owned by their branches); changing grading, ranking or snapshot content; scheduled releases; bulk re-issue of historical PDFs; a new PDF engine.

**Operational gates.**
- **No live tenant migration** (and no `migrate:apply-to-existing-schools`) until the R0.2 migration-runner repair is proven and separately approved.
- No deployment, no production Redis or storage changes from this work.
- New permissions follow the approved dry-run-first rollout (R2.3 G8).
- Redis/queue changes must preserve R0.5 connection-budget guarantees and must not pre-empt R0.6/R0.7.
- Numeric limits in D6 stay provisional and are tuned from observed usage as schools onboard; none is derived from assumed school counts (owner, 2026-12-28).
- S3 implementation and staging measurement stay paused; no harness run, staging/production access or infrastructure change follows from the web-first approval.

---

## 11. Documentation checks and evidence

A commit cannot contain its own SHA, so the **exact commit SHAs, changed-file lists and branch/base comparison are posted in the Issue #154 completion comment**. This section records what was checked and with which commands.

**Source-branch history:** the initial discovery and three correction commits were made on `feature/report-cards-r2.4-discovery`. This accepted document was carried forward into the current documentation review branch `docs/report-cards-s3-owner-decisions`, based on `feature/report-cards` at `55313033618a44cbafa08bae1d9a5e2f419a543e`. The historical command output below describes the original discovery work only and must not be read as current PR evidence.

Commands and results:

| # | Command | Result |
|---|---|---|
| 1 | `git branch --show-current` | `feature/report-cards-r2.4-discovery` |
| 2 | `git diff --name-only 0f496e4 HEAD` (after the discovery commit) | `docs/backend/REPORT_CARDS_R2_4_DISCOVERY.md` only |
| 3 | `git diff --cached --check` | no whitespace errors |
| 4 | A script extracted 38 backticked file names from this document and checked each exists in the tree; 13 bare names were resolved with `git ls-files \| grep -v generated \| grep -c "/<name>$"` | all 13 returned 1; all 38 exist |
| 5 | Initial discovery-time `git ls-remote` | Historical result only: discovery branch at `ae85064aae4d073ad6ca1f8a0fffa081d621f8dd`; `feature/report-cards` at `0f496e45346f0c8d71068ce51701969b776fe3ea`. This is not the current branch comparison. |
| 6 | Correction commit: `git diff --name-only HEAD~1 HEAD`, `git diff --check`, path re-check, `git ls-remote` | results recorded in the Issue #154 completion comment |
| 7 | Web-first reconciliation commit (2026-12-28): `git diff --name-only HEAD~1 HEAD`, `git diff --check`, backticked-path existence check against `origin/feature/report-cards`, branch/base comparison | results recorded in the Issue #154 completion comment |

**Not run, and why.** No application tests, `npm run typecheck`, `npm run build` or lint were run, because no application code, schema, migration, queue, dependency or web file changed. No claim in this document rests on a passing application test. No migration, deployment or database/Redis/storage change to any shared environment was made.

**Runtime probes performed (limits).** Two throwaway scripts outside the repository, using the repo's installed `bullmq` 5.79.2 and a local Redis 7.0.15 (port 6390, `--save ""`, shut down afterwards): (a) duplicate-ID behaviour for completed and failed jobs with the application's job options; (b) custom job-ID validation (section 6.3). They show **library behaviour only**. They did not run the application route, the worker, a tenant context, storage, a browser, or CI's Redis service. They are not committed, so the proposed real-BullMQ test (section 9, item 1) is the durable version.

---

## 12. Web-first reconciliation record (owner approval of 2026-12-28)

Documentation only. Source: owner approval comment on Issue #154 (2026-12-28) and the technical assessment it approved. Nothing here authorizes implementation of W1 onward.

### 12.1 Approved decisions
1. The released report revision is the canonical record. The web view and every PDF export derive from that same immutable revision and its frozen template/branding snapshots; no duplicate report-content records are created.
2. Releasing a report does not wait for PDF generation. Parent/student web viewing stays available when Redis, the PDF worker, Chromium or storage is unavailable.
3. Parent/student web viewing is R2.4 scope, not a deferred frontend reconciliation.
4. Web viewing is not gated by the `report_cards.pdf` entitlement. PDF downloads remain gated.
5. Individual PDF generation is queued and bounded, not unbounded inline API rendering. The S1 tenant/scope-safe identity and polling contract and the S2 retry/recovery semantics are retained.
6. D1(c) is amended: an individual issued PDF is created on first request, write-once for that revision/document identity, retained once generated, and not generated automatically at release.
7. D5 is clarified: retention applies to individual PDFs once generated; bulk/class export artifacts may use a separately defined, time-limited policy.
8. D9 states become `not_requested`, `pending`, `ready`, `failed`; viewing and release do not depend on them.
9. A3: web consistency means the same frozen revision content plus frozen template/branding configuration. Pixel-identical rendering across future frontend deployments is not promised; archived PDF bytes are the byte-stable artifact.
10. Staff reads of released reports use the released revision, not the mutable legacy mirror columns.

### 12.2 S3 and bulk-export sequencing
- S3 stays paused as an implementation item; staging measurement stays paused.
- The fair per-school scheduling design (Redis per-school lanes, one job per school per turn) is retained as a requirement **before multi-class/school-wide fan-out exports ship** (W5).
- Class exports stay on the existing queue and need proportionate, configurable bounds and telemetry (W4).
- Individual downloads are queued and bounded but do not require the multi-school fair dispatcher.
- No numeric production capacity limit, queue bound, rate window, TTL or alert threshold is set or derived from assumed school counts. These remain unresolved until actual on-demand workload and staging operator evidence are available and a separate measurement authorization is granted.
- The complete S3 control design and owner decision register are maintained in docs/backend/REPORT_CARDS_S3_CONTROLS_AND_DECISIONS.md and the authoritative owner decision is Issue #177 comment #8143446908.

### 12.3 What changed, by item
| Item | Before | After |
|---|---|---|
| D1 | Issued PDF stored at release via durable handoff | Issued PDF on first request, write-once (amended) |
| D5 | Issued single-card PDFs retained for the life of the revision | Same, once generated; bulk artifacts separate (clarified) |
| D9 | `pending`/`ready`/`failed`, interim render | `not_requested`/`pending`/`ready`/`failed`; no interim render; viewing independent |
| A3 | Render identically after branding/template change | Web: same frozen content + frozen configuration; PDF: byte-stable once generated |
| Scope boundary | Frontend report-card reconciliation "separate, not R2.4" | Parent/student/staff report-card views in scope (W1) |
| Old S3 | Fair admission and scheduling before S4+ | Re-scoped: W4 caps and telemetry; fair dispatcher only before W5 |
| Old S4, S5 | Branding snapshot, template version | W2 |
| Old S6 | `ReportDocument` written in the release transaction, outbox, eager archive | W3: created on first request |
| Old S7, S8 | Assignment; settings UI and download client | W6 (download client moved into W1/W3) |
| New | — | W1 web view and client; W5 multi-class/school-wide export |
Unchanged: D2, D3, D4, D6 (still provisional), D7, D8; revision immutability; tenant isolation; R2.3 behaviour; the S1 job-identity and poll contract; the S2 retry/recovery semantics; the live-migration gate.

### 12.4 Owner decisions resolved on 2026-12-28
The following decisions were made by the owner in Issue #177 comment #8143446908. They are no longer open questions and must not be re-requested:

1. **Bulk export format:** one PDF per class; multi-class/school-wide requests produce a ZIP containing separate class PDFs and a manifest. No monolithic school-wide PDF. Partial results must be explicitly labelled; failed classes can be retried without re-rendering successful classes.
2. **Bulk export permissions:** authenticated school-tenant users with the explicit report-card export capability only. School administrators receive the capability by default through the existing role/capability model; other staff, including teachers, only when explicitly granted. Parents/students cannot request or download administrative bulk exports. Platform administrators have no routine report-content access; exceptional support access must use the existing audited support-access process. Tenant, class scope and requester authorization are checked at creation, polling and download.
3. **Superseded family revisions:** the prior released revision remains accessible by default and is labelled superseded/potentially outdated. The school may explicitly withdraw family visibility without deleting the immutable revision or audit history. Drafts/unreleased revisions remain unavailable.
4. **Temporary export retention:** class and ZIP artifact bytes are deleted 24 hours after terminal ready/partial-failure state. Status/audit metadata follows existing audit-record retention and contains no report contents. Downloads require fresh authorization and short-lived URLs of at most 15 minutes. Individual on-demand PDFs remain write-once and retained for the lifetime of their released revision/document identity.

No production numeric S3 limits, observation-window duration or alert thresholds were approved; these remain unresolved pending evidence and separate authorization.

### 12.5 Risks carried forward
Two renderers (web and HTML/PDF) can drift; mitigated by one view model and a parity test (section 9, item 12). PDF bytes are pinned only from first generation. Term-end bursts of individual downloads are bounded by W4 but their size is unmeasured and no figure is assumed. All runtime behaviour remains unverified; see 6.4.


### 12.6 S3 owner decision record and implementation boundary
The detailed S3 control register, separation of owner decisions from technical recommendations, dependencies, failure/recovery model, acceptance tests and rollout gates are maintained in docs/backend/REPORT_CARDS_S3_CONTROLS_AND_DECISIONS.md. That document is authoritative for S3-specific identifiers and status labels. S3 identifiers use the S3-Dxx namespace and must never be confused with R2.4 D1–D9.

**Owner-approved architecture:** separate bounded individual-download and class-export queues; a per-school FIFO/atomic round-robin dispatcher is required before W5 multi-class/school-wide fan-out; web viewing and release remain independent of Redis/PDF infrastructure; production configuration fails closed when required bounds are missing or inconsistent; browser/page capacity is configurable but production values are not yet selected. Worker-process separation is deferred pending telemetry.

**Still unresolved:** production concurrency/queue/rate/size/TTL/window values, alert thresholds, measurement observation-window duration and any capacity-derived defaults. The 120-school target is solely a readiness measurement target and is not a workload assumption or capacity limit. No staging/harness run, Redis inspection, production measurement, implementation or deployment is authorized by this documentation record.
