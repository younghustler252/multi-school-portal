# Report Cards R2.4 — Discovery: template versioning and secure PDF jobs

| | |
|---|---|
| Issue | #154 |
| Branch | `feature/report-cards-r2.4-discovery` (from `feature/report-cards` at `0f496e45346f0c8d71068ce51701969b776fe3ea`, the R2.3 Piece 6 merge) |
| Type | Discovery and documentation only. No application, schema, migration, queue, dependency or web change. |
| Status | Discovery and D1–D9 product decisions approved by the owner on 2026-12-22. Implementation has not been authorized. |
| Revision | Corrected three times after independent review (Issue #154 comments of 2026-12-22): initial queue/auth/archive/draft/evidence corrections, hash-security clarification, then full job-scope identity, legacy snapshot policy, fair scheduling and revision-backed class-PDF source requirements. |

**Evidence labels.** *Implemented* = present in source. *Partial* / *Missing* = as stated. *Runtime-unverified* = depends on Redis, storage, the PDF browser, the worker process or a populated tenant schema and was not exercised. *Runtime-checked (scratch)* = exercised once by a throwaway script outside the repository (section 6.3); it proves library behaviour, not application behaviour.

Paths are under `apps/api/` unless stated. Line numbers are at the base commit.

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
11. **Frontend has no R2.4 surface and no consumer of class PDF at all.** The only template UI is `ReportCardTemplateTab` (school-wide choice plus letterhead upload). `grep` finds no web use of `class-pdf`. `report-card.api.ts` still calls routes that do not exist (`/report-cards/bulk`, `/me`, `/my-children`, `/:id/send`), which is the deferred frontend reconciliation and is out of scope here. The letterhead upload in the web app posts to `/school/settings/letterhead` while the API route is `/school-settings/letterhead` (see 3.6).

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
| A3 | Previously released reports render identically after branding/template changes | Live resolution; renderer single-version; cache is not an archive | Issued-PDF archive and/or versioned renderer (D1); regeneration path distinct from preservation | **Not met** |
| B | Template assignment by class, level, branch, period | One school-wide setting | Assignment model, precedence, resolver, permission, UI (D3, D7) | Missing |
| C1 | Tenant-namespaced PDF job IDs | Hash-only ID, global queue | Tenant-scoped job identity; separate cache identity | **Not met** (REM-009) |
| C2 | Identical content in two schools cannot share a job identity | Runtime-checked collision semantics | As C1 plus a two-school test against real Redis | **Not met** |
| D1 | Tenant/class-bound status polling | Poll by raw ID after "not family" | Lookup in tenant schema, `mayViewClass` for the job's class, unknown → 404 | **Not met** (REM-011) |
| D2 | A school cannot use polling to discover another school's job | Same | Same plus uniform not-found for foreign and absent IDs | **Not met** |
| E1 | Retry/recovery | Failed ID is sticky; completed ID can mask a missing file | Explicit retry/requeue semantics, job record with attempt/last error, hit-validation before trusting `done` | **Not met** |
| E2 | Load limits | Incidental constants | Defined per-school and global limits, class-size cap, queue depth, TTL (D6) | Missing |
| E3 | "PDF failures can be retried/recovered safely within defined load limits" | Neither "safely" nor "defined" holds | E1 + E2 + tests under load | **Not met** |
| F | Preserve R2.3 behaviour | Not touched | Every slice must keep R2.3 tests green | Constraint |

---

## 5. Reconciliation with approved decisions and distinctions the issue asks for

**Source hierarchy.** The R2.1 design (`REPORT_CARDS_PHASE0_DESIGN.md`) is a *proposal*. R2.2 record: template/branding stay NULL until R2.4 (`modules/report-cards.md:165`; `REPORT_CARDS_R2_2_PIECE_3_IMPLEMENTATION_NOTE.md:39`). R2.3 decisions (`REPORT_CARDS_R2_3_DECISIONS.md`) approve the review workflow, strict-separation option, published-route retention, Desk UI, permission rollout and explicitly put "R2.4 Template Studio/PDF archive" and class-PDF tenant isolation **out of scope** (lines 117, 178). No approved decision settles any R2.4 design question; this discovery therefore derives none of D1-D8 from prior approvals. I did not reopen any R2.3 decision. **PD-14 (assignment granularity) and PD-13 (issued-PDF storage/retention) were explicitly deferred to R2.4** (`REPORT_CARDS_PHASE0_DESIGN.md:719,726`). I found no recorded PD-5 volume figures outside the design's own request for them.

**Distinctions.**
- *Template definition/version* = what layout/config was chosen (base key, config, `renderVersion`). *Branding/assets snapshot* = the data and files printed (names, colours, asset URLs/hashes, offsets). They change for different reasons (a school edits its motto without changing template) and need separate records (A1 vs A2). This also lets two templates share one branding snapshot.
- *Preserving* released output = keep what was issued (bytes, or inputs sufficient to reproduce). *Regenerating* = produce a new rendering on purpose (new template, a correction). R2.4 must provide preservation without making regeneration impossible: a **regenerate** is a new `ReportDocument` for a revision, never an overwrite.
- *Current school-wide selection* (the existing setting) becomes the **default** rung of an assignment model; it should keep working untouched for schools that configure nothing.
- *Per-card PDF* vs *class/batch PDF*: a per-card PDF can be an issued record of a specific revision; a class PDF is a derived convenience built from many revisions (and optionally drafts with `include=all`). They need different identity, retention and limits.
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
| **D1** | How released output is preserved: (a) store the **issued PDF bytes** at release; (b) keep renderer versions addressable and re-render; (c) both | PD-13 explicitly deferred to R2.4; trades storage cost against fidelity and against renderer-code maintenance | (c) as in design TD-6: store the issued single-card PDF at release; keep the current and previous `renderVersion` addressable for lost-file recovery and previews. The archive is produced through a **durable handoff** (section 8.3); release success never implies the archive exists |
| **D2** | Template scope in R2.4: only the four built-in keys versioned, or school-defined templates with editable config (sections, labels) | R2.1 §7 describes configurable templates; arbitrary designer is a stated non-goal; the amount of configuration is undecided | Built-in keys only, with a versioned "selection + config" record; no editor or school-defined templates in R2.4 (Studio is a later slice) |
| **D3** | Assignment model: dimensions, **precedence**, period semantics, and **when** the template is resolved (draft, submit, release) | PD-14 deferred; not set by R2.3 | Default (school) → branch → level → class, most specific wins; optional term/period restriction; resolve and freeze **at release** (preview shows current resolution); a later assignment change never alters released revisions |
| **D4** | Legacy report backfill | SchoolOS has no existing report-card data or released reports to preserve. | **Approved:** no backfill, reconstructed snapshots, or legacy-report migration is required. Create immutable template and branding snapshots for report revisions released after R2.4 is implemented. |
| **D5** | Retention of archived PDFs and class PDFs | Storage cost, legal/records expectations, PD-13 | Single-card issued PDFs retained for the life of the revision record (never evicted); class PDFs are derived, with a time-limited cache (period to be set by owner; no number implied here) |
| **D6** | Numeric load limits: per-school concurrent jobs, maximum cards per class job, queue depth, request rate, job/TTL, retry count | PD-5 volume figures were requested (design says "No default") and none were found; numbers are an owner/ops call | Define them from PD-5 volumes plus a measured render time (design VR-5); start with explicit conservative constants behind configuration, and treat all as provisional until measured |
| **D7** | Who manages templates/assignments | Design proposes `report_cards.templates.manage` or reuse of `school_settings.manage`; a new permission triggers the dry-run rollout rules approved in R2.3 G8 | Reuse `school_settings.manage` for the school default; introduce one new sensitive permission only when assignment overrides ship, with the same dry-run-first rollout |
| **D8** | Class-PDF source and **draft handling**: released cards re-rendered from their frozen revision data and snapshots, or merged archived PDFs; and how `include=all` draft rows (which have no release-time snapshot) are rendered | Affects fidelity, cost, and whether class PDFs are "records"; draft handling is a product rule | Released cards: re-render from frozen data and the revision's own snapshots (class PDF stays derived, never an archive). Draft rows: rendered with the **current** resolved assignment/default and live branding at request time, always watermarked DRAFT, never archived, never recorded as an issued document (details in 8.4) |
| **D9** | What users see when a report is released but its archived PDF is not ready (section 8.3), and whether release should wait for the archive | Not decided anywhere; affects family experience and release semantics | Release does **not** wait. The report is visible at once; the API exposes `document.state` (`pending`, `ready`, `failed`); until `ready` a download is served as an on-demand render from the revision's frozen snapshots and labelled "not yet archived", or shown as "being prepared" if the owner prefers no interim output |

**Technical choices for reviewer sign-off (not product, listed for completeness):** (i) job ID format: a colon-free, non-numeric derived ID (S1, section 8.1) replacing `^[0-9a-f]{16}$` in both `report-card.dto.ts:11` and `packages/contracts/src/report-cards.ts:106` — a contract change that needs a compatibility window; (ii) the not-found contract in section 8.2 versus today's 200 `unknown`; (iii) whether the worker sits on a per-school sub-queue/rate limiter or a single queue with a per-school admission check.

---

## 8. Proposed bounded implementation sequence

Independently reviewable; each slice keeps R2.3 behaviour and tests. None is started by this document. Migration-bearing slices cannot be applied to live tenants until the operational gate in section 9 is cleared.

| Slice | Content | Boundary | Depends on | Migration |
|---|---|---|---|---|
| **S0** | D1–D9 approved | Owner approved the product decisions on 2026-12-22; no legacy backfill is needed under D4. | — | none |
| **S1** — Job identity and poll authorization (no new tables) | Colon-free, non-numeric tenant-scoped queue/status ID (8.1) with the cache key unchanged; status use case verifies the job's tenant and resolves its class under the caller's scope (8.2); poll gets the `report_cards.pdf` gate; contract/regex change behind compatibility | API + contracts only; no schema | technical choices (i)-(ii) | **None** |
| **S2** — Retry/recovery semantics | Explicit failed/completed handling (remove-and-re-add or a request-scoped ID), cache-hit validation before trusting `done`, retention by age as well as count, `lockDuration`/stall settings, bounded retries; documented states | queue/worker module only | S1; D6 for numbers | none |
| **S3** — Fair admission and scheduling | Per-school concurrent/queued job caps, class-size cap, request rate limit and metrics, plus a fair dispatcher/scheduler that prevents one tenant's backlog from monopolizing worker slots (e.g. bounded round-robin across non-empty per-school lanes, with a documented maximum consecutive dispatches per school). Queue-depth caps alone are not fairness. | API + queue/worker scheduling | S1, D6 and the chosen scheduling design | none |
| **S4** — Branding snapshot (A2) | `ReportBrandingSnapshot` (content-addressed, immutable), written at release, `brandingSnapshotId` FK; renderer reads the snapshot for released revisions | tenant schema + renderer | D1, D4 (new releases only); **gate** | tenant migration (additive) |
| **S5** — Template version record (A1) | `ReportTemplate`/`ReportTemplateVersion` for built-in keys, `templateVersionId` FK and hash coverage; renderer versions addressable | tenant schema + renderer | S4 or in parallel with D2; **gate** | tenant migration (additive) |
| **S6** — Issued PDF archive and revision-backed rendering (A3) | `ReportDocument` row written **in the release transaction** as the durable pending record (outbox); post-commit idempotent dispatch; worker claim/lease; reconciliation sweep; archive path separate from cache; retention per D5; family/staff download from archive when `ready`; **switch both single-card and class-PDF released-card reads to each released revision's frozen snapshot/remarks and its own template/branding snapshots**. Drafts in `include=all` remain explicitly non-issued and use the D8 current-resolution/live-branding path. | schema + renderer + worker + sweeper + routes | S4, S5 (their rows must be written in the same release transaction), D1, D4 (new releases only), D5, D8, D9, S2, S3, a tenant-bounded sweeper (R0.6 pattern); **gate** | tenant migration (additive) |
| **S7** — Assignment | `ReportTemplateAssignment`, resolver at release, permission, settings API | schema + API | S5, D3, D7; **gate** | tenant migration (additive) |
| **S8** — Web | Settings UI for assignment, status/download client; contract tests | web only | S7, S6 | none |
| **Separate, not R2.4** | Frontend report-card API reconciliation; letterhead upload path mismatch; contract migration dropping legacy columns (must be coordinated: R2.4 readers must move to revision tables first — see finding 10) | — | — | — |

Recommended order: S0 → S1 → S2 → S3 (these close the security and recovery acceptance criteria with no schema change and no live-migration dependency) → S4 → S5 → S6 → S7 → S8. S3 must include a demonstrably fair scheduling policy, not only per-school caps. S6 must include the revision-backed reader migration described below. A subset of S1-S3 may be one PR if the reviewer prefers; each must stay free of schema edits.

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

### 8.3 S6 durable archive handoff and revision-backed PDF sources

**Problem.** D1 archives the issued single-card PDF for a release, but rendering is slow, uses a browser, and cannot run inside the release transaction. In addition, current class-PDF generation uses `loadClassPdfItems`/`repo.cardsOfStudents` and legacy dual-written card columns. S6 must not preserve that reader for released output after template/branding snapshots become authoritative. A bare "enqueue after commit" loses the archive when the enqueue throws, the worker is down, or Redis drops the job. Release success must not imply an archive exists unless that is guaranteed.

**Design (recommended; for review, not approved).** The database, not Redis, is the source of truth for "an archive is owed".

1. **Atomic intent.** In the same tenant transaction as `releaseApproved`, insert one `ReportDocument` row per released revision with `status = 'pending'`, the `templateVersionId`, `brandingSnapshotId` and `renderVersion` frozen from the same transaction (S4/S5 rows are also written there: they are cheap DB writes, only the PDF bytes are slow), `attempts = 0`, and a unique constraint on `(revisionId, kind)` so a duplicate release or replay creates no second row. If the transaction rolls back, no intent exists; if it commits, the intent exists. This is the same shape as the repository's existing outbox pattern (`audit_outbox`, `20261116090000_audit_outbox`, `audit-outbox.queue.ts`); that precedent should be reviewed for reuse, but it was not inspected in depth here.
2. **Idempotent dispatch.** After commit, a best-effort dispatcher enqueues a job whose ID is derived from the document ID (colon-free, non-numeric, e.g. `rcdoc-` + 64 hex of `sha256(schoolId + "\0" + documentId)`). Enqueue failure is logged and **not** an error for the release; the row stays `pending`. Re-dispatch is safe because the ID is deterministic.
3. **Worker claim and lease.** The worker moves the row `pending` (or `failed` below the retry cap, or a lapsed `rendering`) to `rendering` with a compare-and-set that records a lease expiry and increments `attempts`; a worker that loses the CAS does nothing. It renders from the frozen snapshots (never from live settings), writes the object to a path derived from the document ID (separate from the cache folder, `upsert` safe because the path is unique per document), verifies the object exists, then records `sha256`, `byteSize` and `status = 'ready'` in one update. Order: **write object, verify, then mark ready**; an object without a `ready` row is harmless and is overwritten on retry.
4. **Reconciliation.** A scheduled sweep (tenant-bounded, following the R0.6 bounded all-school-jobs pattern, not an unbounded loop over every school) finds `pending` rows older than a threshold, `rendering` rows with a lapsed lease, and `failed` rows under the retry cap, and re-dispatches them. This is what recovers from Redis data loss, a dead worker, or a lost enqueue; Redis holds nothing that cannot be rebuilt from the table.
5. **Failure ends visibly.** After the retry cap the row stays `failed` with `lastError` and is surfaced to staff (Desk or release record) with a manual "regenerate document" action that creates a new `ReportDocument` for the same revision (history kept); it is never silently dropped.
6. **State and release semantics.** `ReportCardRevision` release is unchanged and does not depend on the document. The API exposes `document.state` = `pending` | `ready` | `failed` (and `rendering` may be shown as pending). Until `ready`, a download follows decision D9 (recommended: an on-demand render from the revision's own frozen snapshots, labelled "not yet archived"; alternative: "being prepared"). A document counts as the **issued record** only when `status = 'ready'` and its hash is stored. Nothing in the UI or API may describe a `pending` or `failed` report as archived.
7. **Reversal.** A withdrawn revision keeps its document row and bytes (history; D5), and is marked superseded/withdrawn through its revision, not by deleting the file.

**Revision-backed class-PDF source requirement.** In S6, `include=published` must load the released revision for each card (including the revision's frozen content, remarks, `templateVersionId` and `brandingSnapshotId`) and render each page using that revision's snapshots. It must not use `repo.cardsOfStudents` or legacy `snapshotOf(row)` for released cards. Add explicit tests for: (a) an amended card where the old and current revisions differ; (b) multiple cards in one class with different release-time template/branding snapshot pairs; (c) draft cards in `include=all` using the D8 current/live path without creating `ReportDocument`; and (d) mixed released revisions plus drafts. Keep the broader legacy-column contract migration out of scope; this is a targeted read-path migration required to meet R2.4's immutable-output acceptance criterion.

**Load and ordering.** The archive worker shares the browser with class jobs, so it falls under the S3 admission limits. Archive jobs should use their own queue or priority so a large class PDF does not delay archiving, and a release of a whole class creates one pending row per card, so a class of N cards yields N bounded jobs (size from D6/PD-5).

**Prerequisites and non-guarantees.** Needs S4 and S5 in the same transaction, S2 retry semantics and S3 limits, a tenant-bounded sweeper, and the live-migration gate. Not verified at runtime: lease/CAS timing, Redis-loss recovery, storage write-then-verify behaviour, and sweeper cost at PD-5 volumes.

### 8.4 D8 draft handling and mixed class PDFs

- **Drafts have no snapshot.** `include=all` includes draft revisions (`loadClassPdfItems`, `include === "all"`), which by design have no release-time template/branding snapshot. A draft row is rendered with the **current** assignment/default (the D3 resolver evaluated at request time) and **live** branding, exactly as every render works today.
- **Never mistakable for an issued report.** Draft pages keep the existing DRAFT watermark (`draft` flag, `.watermark` in `report-card.html.ts`). In addition: they are never written to `ReportDocument`, never counted as archived, never stored outside the derived class cache, and a class PDF containing any draft page is served with a non-issued filename marker (e.g. `-DRAFT`) and its response carries a flag such as `containsDrafts: true`. Released pages never carry the watermark.
- **Mixed look, a renderer gap.** `renderReportCardsHtml` takes the theme and background from the **first** card only (`report-card.html.ts:117-121`). Under D8, released cards in one class can reference different snapshots (for example an amendment released after an assignment change), and drafts use the current resolution, so one document can need several looks. S5/S6 therefore require multi-theme class rendering (one section per distinct template-version and branding-snapshot pair, then drafts), or the owner accepts refusing mixed classes. This is a renderer change and part of the slice that introduces snapshots, not S1-S3.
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
8. **Archive handoff (DB + Redis, fault injection)** — release commits a `pending` `ReportDocument` atomically (and rolls back with the release); enqueue throws after commit → release still succeeds and the sweep completes the archive; worker down → row stays `pending` and is reported as pending; Redis flushed after dispatch → sweep re-dispatches; duplicate dispatch and worker crash mid-render produce one `ready` document (unique key, CAS claim, idempotent path); retry cap ends `failed` with `lastError` and a manual regenerate creates a new row; API never reports `pending`/`failed` as archived.
9. **Draft vs issued class PDFs** — `include=all` renders drafts with the current resolution, DRAFT watermark and `containsDrafts`; no `ReportDocument` is created; released pages use their own snapshots; a mixed class renders one section per snapshot pair (or is refused per the owner's choice).
10. **R2.3 regression** — the full `tests/report-cards` suite must pass unchanged at every slice.
11. **Migration tests (before any live tenant)** — additive-migration test on a populated tenant schema fixture and idempotency. No D4 legacy report backfill is required because no report-card data exists yet.

---

## 10. Non-goals and operational gates

**Non-goals for R2.4 as scoped here.** A drag-and-drop template designer or school-defined layouts (unless D2 changes); frontend/API reconciliation of the report-card client; the legacy-column contract migration; R2.3 workflow changes or re-opening its decisions; R0.6/R0.7 worker lifecycle work (owned by their branches); changing grading, ranking or snapshot content; scheduled releases; bulk re-issue of historical PDFs; a new PDF engine.

**Operational gates.**
- **No live tenant migration** (and no `migrate:apply-to-existing-schools`) until the R0.2 migration-runner repair is proven and separately approved.
- No deployment, no production Redis or storage changes from this work.
- New permissions follow the approved dry-run-first rollout (R2.3 G8).
- Redis/queue changes must preserve R0.5 connection-budget guarantees and must not pre-empt R0.6/R0.7.
- Numeric limits in D6 stay provisional until measured.

---

## 11. Documentation checks and evidence

A commit cannot contain its own SHA, so the **exact commit SHAs, changed-file lists and branch/base comparison are posted in the Issue #154 completion comment**. This section records what was checked and with which commands.

**Branch history at the time of the latest review:** the initial discovery and three correction commits are on this branch. The current branch head and exact comparison are recorded in the latest Issue #154 completion/review comment; the historical command output below describes the initial discovery commit only and must not be read as current branch evidence.

Commands and results:

| # | Command | Result |
|---|---|---|
| 1 | `git branch --show-current` | `feature/report-cards-r2.4-discovery` |
| 2 | `git diff --name-only 0f496e4 HEAD` (after the discovery commit) | `docs/backend/REPORT_CARDS_R2_4_DISCOVERY.md` only |
| 3 | `git diff --cached --check` | no whitespace errors |
| 4 | A script extracted 38 backticked file names from this document and checked each exists in the tree; 13 bare names were resolved with `git ls-files \| grep -v generated \| grep -c "/<name>$"` | all 13 returned 1; all 38 exist |
| 5 | Initial discovery-time `git ls-remote` | Historical result only: discovery branch at `ae85064aae4d073ad6ca1f8a0fffa081d621f8dd`; `feature/report-cards` at `0f496e45346f0c8d71068ce51701969b776fe3ea`. This is not the current branch comparison. |
| 6 | Correction commit: `git diff --name-only HEAD~1 HEAD`, `git diff --check`, path re-check, `git ls-remote` | results recorded in the Issue #154 completion comment |

**Not run, and why.** No application tests, `npm run typecheck`, `npm run build` or lint were run, because no application code, schema, migration, queue, dependency or web file changed. No claim in this document rests on a passing application test. No migration, deployment or database/Redis/storage change to any shared environment was made.

**Runtime probes performed (limits).** Two throwaway scripts outside the repository, using the repo's installed `bullmq` 5.79.2 and a local Redis 7.0.15 (port 6390, `--save ""`, shut down afterwards): (a) duplicate-ID behaviour for completed and failed jobs with the application's job options; (b) custom job-ID validation (section 6.3). They show **library behaviour only**. They did not run the application route, the worker, a tenant context, storage, a browser, or CI's Redis service. They are not committed, so the proposed real-BullMQ test (section 9, item 1) is the durable version.
