# Report cards notes (the Report Cards pass)

Replaces the old report-cards module (generate one by one or by queue, PDF at generate time, `my-children`). That module was built on the old grades model and was never switched on. **All paths are under `apps/api`.**

## What a report card is
One student's results for one term, built **only from published or locked mark sheets** (never a draft, submitted or approved sheet). Status: **draft** (built, remarks editable, hidden from families) then **published** (frozen, visible) then **sent** (guardians were told). Taking a card back returns it to draft.
The card keeps a frozen **snapshot** (`ReportCard.snapshot`): subjects with every part score, total, grade, remark and subject position, the totals, the overall grade and position, attendance, and the class, term and student as they were. A mark sheet or scale changed later never changes a card that has been generated; the PDF is drawn from the snapshot.

## Endpoints (`/report-cards`)
| Route | Permission | What it does |
|---|---|---|
| GET `/report-cards?termId&classId&studentId&status&page&limit` | `report_cards.view` | Cards you may see (term defaults to the current term). **Replaces `my-children`**: students and guardians (scope OWN) get published cards only |
| GET `/report-cards/overview?classId&termId` | `report_cards.view` | The build and publish screen for one class: published subjects, every student with their LIVE average and position, card status and `stale` |
| POST `/report-cards/generate` `{ classId, termId?, studentIds? }` | `report_cards.generate` | Build or rebuild DRAFT cards (up to 200 students) |
| GET `/report-cards/:id` | `report_cards.view` | One card with the snapshot; staff also get `stale`, `staleReason`, `unpublishReason`, `can` |
| PUT `/report-cards/:id/remarks` `{ teacherRemark?, principalRemark? }` | `report_cards.generate` (teacher remark) / `report_cards.principal_remark` | Draft only; null or empty clears; 500 characters at most |
| POST `/report-cards/publish` `{ ids, allowMissing? }` | `report_cards.publish` (+ `report_cards.publish_incomplete` when `allowMissing` is true) | Publish and tell guardians. The answer lists every card |
| POST `/report-cards/unpublish` `{ ids, reason }` | `report_cards.publish` | Back to draft, hidden at once. Reason of at least 5 characters |
| GET `/report-cards/:id/preview?template=` | `report_cards.view` | The card as HTML, `{ template, fellBack, html }`, for an iframe. Same markup as the PDF. `?template=` (staff only) tries another template without saving |
| GET `/report-cards/:id/pdf?template=` | `report_cards.view` + plan feature `report_cards.pdf` | The PDF (cached) |
| GET `/report-cards/templates` | `report_cards.view` or `school_settings.view` (staff) | The picker: the four templates, `current`, `available`, `unavailableReason` |
| GET `/report-cards/template-preview?template=` | same | A SAMPLE card in the school's own name, logo and colours, as `{ template, fellBack, html }`. Nothing to generate first |
| GET `/report-cards/class-pdf?classId&termId&template=&include=published\|all` | `report_cards.view` (ALL, BRANCH for the class's branch, or the class teacher) + plan feature `report_cards.pdf` | Every card of the class, ONE PDF, a page break after each (cached). `include=published` (default) only published/sent cards; `include=all` any card with content yet, drafts included (each watermarked). **200** = cached, the PDF. **202** = not cached, a background job was just started; see below |
| GET `/report-cards/class-pdf/status/:jobId` | `report_cards.view` | Poll a class PDF job: `{ status: "queued" \| "done" \| "failed" \| "unknown" }`. Once `"done"`, repeat the `class-pdf` request above — it is now a cache hit |

## Templates, preview and PDF
One renderer (`infrastructure/pdf/report-card.html.ts`) with four themes: **classic**, **modern**, **minimal**, **custom_letterhead**. The preview and the PDF use the same HTML, so what the admin sees is what prints. Every theme prints the same data (every score part, total, grade, subject position, overall grade and position, attendance, subjects not yet available, remarks, signature and stamp); a draft is marked DRAFT; a failed subject is highlighted.
- **How the admin picks:** the settings screen calls `GET /report-cards/templates` for the options and `GET /report-cards/template-preview?template=modern` for each look (show `html` in `<iframe sandbox srcDoc>`; an iframe cannot send the login header, so it is data and not a URL), then saves the choice with the existing School Settings call (`reportCardTemplate`). On a real card, the same `?template=` works on `/:id/preview` and `/:id/pdf` for staff.
- **Which template prints:** the school's saved one. Families never choose. The letterhead template needs the letterhead image and the plan feature `report_cards.letterhead`: asked for without them it is refused (`REPORT_CARD_TEMPLATE_UNAVAILABLE`, with the reason); saved as the default but no longer available (plan downgrade) it prints as classic and `fellBack` is true, so printing never stops.
- **Safety:** every piece of text is HTML-escaped (the old templates were not: a remark or name could inject markup into the page the browser prints); images must be https; colours must be hex. The print browser cannot run scripts and may only load images from our own storage host (and data: URLs), never `file:`, `http:` or other sites. At most 2 PDFs render at once; the rest wait.
- **Replaced:** the four old 600-line template files. `public/template-previews/*.png` were regenerated from the new renderer (neutral sample school).
- **Many cards, one document:** `renderReportCardsHtml(template, dataList)` prints every card's `.page` with `break-after:page` (the last one `auto`), so a whole class is one HTML document and one PDF, not a PDF merge. `renderReportCardHtml(template, data)` (the single-card path, including preview) is now `renderReportCardsHtml(template, [data])`.

## PDF caching
Rendered PDFs are cached in **private** storage (not the public bucket), keyed by a content hash so a repeat request with nothing changed is instant.
- **Key:** sha256 (first 16 hex chars) of `{ RENDER_VERSION, template, templateData JSON, school.updatedAt, schoolSettings.updatedAt }` (`pdf-cache.service.ts`). `templateData` is the exact JSON handed to the renderer (the frozen snapshot plus remarks for a card; the list of them for a class), so a changed remark, a republished-then-republished card (new snapshot), a new template choice, or new branding (logo/stamp/signature/letterhead reuse the same URL, so `updatedAt` stands in for "did branding change") all produce a different key and a fresh render. **`RENDER_VERSION`** (top of `pdf-cache.service.ts`) must be bumped whenever the HTML/CSS renderer changes the printed output, so old cached PDFs are not served after a layout change.
- **Path:** `schools/{schoolId}/report-cards/{termId}/single/{cardId}/{hash}.pdf` for one card, `schools/{schoolId}/report-cards/{termId}/classes/{classId}/{hash}.pdf` for a class. On a successful render the old file(s) in that folder are deleted in the background (best-effort; a failed cleanup just leaves a stale extra file, never breaks the response).
- **Single-flight:** concurrent requests for the exact same key (e.g. two staff opening the same card's PDF at once) share one render instead of rendering twice (`PdfCacheService`'s in-process `inflight` map).
- **Miss → render → best-effort upload → return.** An upload failure is logged and swallowed; the caller still gets their PDF, just not cached for next time.
- `ReportCardPdfUseCase` returns `{ buffer, filename, cached }` (`cached` is for logs/metrics, not sent in the HTTP response, which is just the PDF bytes) — a single card always renders **inline**, synchronously; one card is fast enough that a queue would be pure overhead.

### A whole class renders in the background (never inline)
A class can be large, and a cold-cache first render (one browser page per card, one PDF for the lot) can take long enough to outrun an HTTP/gateway timeout even though it would have succeeded a few seconds later. So `GET /report-cards/class-pdf` only ever does the **cheap** part inline — gather the cards and compute the cache key (`ReportCardRenderer.classPdfKey`, `PdfCacheService.peek`; DB reads only, no browser) — and never the render itself:
- **Cache hit → 200**, the PDF, same turn.
- **Cache miss → 202** `{ status: "queued", jobId, filename, cardCount, pollUrl }` and a job is enqueued on the `report-card-class-pdf` BullMQ queue (`infrastructure/jobs/queues/class-pdf.queue.ts`), job id = the content hash (so two people asking for the exact same thing at once share one job). The route never blocks on the render.
- **`classPdfWorker`** (`infrastructure/jobs/workers/class-pdf.worker.ts`, concurrency 1 — a class render already uses the shared browser pool's 2 render slots) runs inside the school's tenant context (`TenantContext.run`, same pattern as `notificationWorker`) and **re-gathers the cards itself** rather than trusting anything in the job payload, so it is always correct even if a card changed between enqueue and pickup; it then renders and writes into the same cache the route reads from.
- **Poll** `GET /report-cards/class-pdf/status/:jobId` → `{ status: "queued" | "done" | "failed" | "unknown" }` (`ClassPdfStatusUseCase`, backed by BullMQ's `job.getState()`). `"unknown"` means the job expired from the queue (`removeOnComplete`/`removeOnFail`) or never existed; treat it the same as "not ready yet" and re-request the PDF (worst case it queues a fresh render).
- Once `"done"`, **repeat the original `GET /report-cards/class-pdf` call** — it is now a cache hit (200, the PDF). There is no separate "fetch the finished file" endpoint; the status endpoint only ever reports status, never the bytes.
- The queue/worker sit behind a small `ClassPdfQueuePort` interface (`enqueue`, `status`), loaded lazily the same way `TicketStore`/`redisTicketStore` is for impersonation — importing the use case never opens a Redis connection, and tests inject an in-memory fake.
- Visible on the Bull Board dashboard (`/admin/queues`) as `report-card-class-pdf`.

## Permissions
`report_cards.view` (ALL, ASSIGNED = classes you lead as class teacher, OWN = a student's own or a guardian's children's, published only), `report_cards.generate` (ALL, or ASSIGNED = class teacher), `report_cards.principal_remark`, `report_cards.publish` (sensitive). Default roles: **principal** all four; **teacher** view and generate (ASSIGNED); **student** and **guardian** view (OWN); school admin everything.

## Rules
- **Averages and totals:** total = sum of the subject totals; average = total / subjects counted (2 decimals). A subject whose sheet is not published is listed as **missing**, never counted as 0.
- **Overall position:** every student on the class list (active or completed enrolment) is ranked by average, so the position is the real position in the class even when only one card is built. Ties share a position (80, 80, 70 is 1st, 1st, 3rd). A student with no total is not ranked.
- **Stale cards:** each card remembers which sheets (and which publication of each) it came from. If another subject is published later, or a sheet is reopened or published again, the card is **stale**: it cannot be published until it is generated again. Published cards are never changed by regeneration; take them back first.
- **Publish:** a draft that is up to date and has at least one scored subject. Subjects still unpublished block it unless `allowMissing: true`, which also needs the sensitive permission `report_cards.publish_incomplete` (REM-012; audited with the missing subjects). One card's problem never stops the others.
- **Remarks:** teacher remark by the class teacher or an administrator; principal remark by `report_cards.principal_remark`; draft only. Rebuilding a draft keeps its remarks.
- **Guardians are told** on publish through the school's `report_card.ready` message template (editable in Message Templates), over in-app plus email and SMS when the plan and the school's preferences allow them. Each message has an idempotency key (card, publication, guardian, channel). A failure here never undoes publishing (`notifyError` in the answer).
- **Audit:** `report_cards.generated`, `.remarks_saved` (old and new), `.published` (count, ids, allowMissing, guardians told), `.unpublished` (reason).
- Error codes: `REPORT_CARDS_NOTHING_PUBLISHED`, `REPORT_CARD_NOT_EDITABLE`, `REPORT_CARDS_NO_TERM`, `REPORT_CARD_EMPTY`.

## Migration `20261105090000_report_cards`
Adds `ReportCard.classId`, `snapshot`, `generatedById`, `publishedAt`, `publishedById`, `unpublishReason` (+ indexes). Old cards have no snapshot, so any that were published or sent go back to **draft** (nothing is deleted; generate them again). The `generated` status value stays in the database enum but is no longer used.

## Removed
The old report-cards use cases, controller, routes, mapper, `report-card` and `report-card-generation` queues and worker (generation is now a synchronous database-only step; a single card's PDF is made on request, synchronously). `/report-cards/template-previews` (static) is unchanged.
A NEW queue (`report-card-class-pdf`) was added for the whole-class PDF — see "A whole class renders in the background" above. It reuses the existing Redis/BullMQ connection every other queue in the app already uses, so there is nothing new to provision; `initWorkers()` (`infrastructure/jobs/index.ts`) starts it alongside the others, and it is already in the Bull Board dashboard.

## Deploy order (from the repo root, then `apps/api`)
1. `git pull`, `npm install`.
2. **`npm run prisma:generate` and commit `apps/api/src/generated`.** The committed tenant client is older than the schema (it does not know the grades mark sheets either), so grades and report cards only type-check once it is regenerated. CI now regenerates and fails if the committed copy differs. `npm run build` regenerates too.
3. `npm run migrate:apply-to-existing-schools:dry-run`, then `npm run migrate:apply-to-existing-schools`.
4. `npm run sync:registries`, then `npm run sync:school-roles:dry-run`, then `npm run sync:school-roles` (gives existing roles the new permissions).
5. Sync the message templates catalog if your setup needs it (the catalog is code; nothing to run), and make sure the plan feature `report_cards.pdf` is on for plans that should print PDFs.

## Tests (`apps/api/tests/report-cards/`, 46)
`policy.test.ts` (9: totals, average, ties, missing subjects, absent, staleness, publish blockers, status moves, attendance), `generate.test.ts` (6), `publish.test.ts` (12: publish, stale, missing, partial failures, notifier failure, permissions, take back, remarks, DTOs, notifier messages and channels), `read-scope.test.ts` (4: who sees what, overview, detail), `render.test.ts` (16: escaping of hostile text, https-only images and hex colours, every theme prints every field, draft mark, template choice and fallback, the picker, sample preview, PDF arguments, PDF cache hit/eviction on a changed remark, class PDF scope/permission, a miss queuing a job rather than rendering inline, polling job status, `include=all` watermarking drafts in a class PDF). They use in-memory fakes (the PDF cache store is a fake in-memory map, the class PDF queue is a fake in-memory map too — never real storage or Redis). Contract parity tests are in `tests/contracts/`.
**Not run:** the Prisma queries against a real database (sheet reads, the card table, attendance and guardian lookups), HTTP calls to the routes, a real PDF render through the app (the four themes were rendered to PDF and checked by eye in a browser; the app's own print path needs puppeteer's Chromium install script approved), real email or SMS delivery, the `report-card-class-pdf` queue/worker against real Redis/BullMQ.

## Frontend changes
`my-children`, `bulk`, `bulk-status`, `send` and `PUT /:id` are gone. Use the table above. A card response has `snapshot.result.subjects[{ parts, ca, exam, total, grade, remark, isPass, position, outOf }]`, `missing`, `totalScore`, `averageScore`, `overallGrade`, `position`, `outOf`, and `snapshot.attendance`. Types are in `packages/contracts/src/report-cards.ts`.

## Not in scope
Automatic publishing when all sheets are published. Student photos on cards. A school editing its own template layout beyond the four themes and its colours, logo, stamp, signature and letterhead. Pushing the finished class PDF to the requester (email, notification) when the background job completes — they poll and re-request.
