import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReportCardHtml, REPORT_CARD_TEMPLATES, esc, safeImage, safeColor, ordinal } from "../../src/infrastructure/pdf/report-card.html";
import { ReportCardRenderer, sampleData, templateDataFor } from "../../src/modules/report-cards/services/report-card-renderer.service";
import { PdfCacheService, PdfCacheStore } from "../../src/modules/report-cards/services/pdf-cache.service";
import { loadClassPdfItems } from "../../src/modules/report-cards/services/class-pdf-items";
import { classPdfJobId } from "../../src/modules/report-cards/services/class-pdf-job-id";
import { ReportCardPreviewUseCase, ReportCardPdfUseCase, ListTemplatesUseCase, TemplatePreviewUseCase, ClassPdfUseCase, ClassPdfStatusUseCase, ClassPdfJobRunner, ClassPdfQueuePort } from "../../src/modules/report-cards/usecases/report-card-render.usecases";
import { GenerateReportCardsUseCase } from "../../src/modules/report-cards/usecases/generate-report-cards.usecase";
import { admin, access, fakeRepo, worldWith, pub, auditLog, generateUc, noRevisions, fakeRevisions, seedReleased } from "./helpers";

const ctx = { school: { name: "Alpha", logoUrl: "https://files.example.test/logo.png", motto: "Be good", address: "1 Road" }, branding: { primaryColor: "#1f6f43", secondaryColor: null, stampUrl: null, signatureUrl: null }, letterhead: undefined };

test("every piece of text is escaped: a hostile name, remark or school name cannot add markup", () => {
    const evil = `<img src=x onerror=alert(1)>"'&`;
    const d = { ...sampleData(ctx), school: { ...ctx.school, name: evil, motto: evil, address: evil }, className: evil, termName: evil, sessionName: evil, teacherRemark: evil, principalRemark: evil, missingSubjects: [evil] };
    d.student = { ...d.student, firstName: evil, admissionNumber: evil };
    d.subjects = [{ ...d.subjects[0], subjectName: evil, remark: evil, grade: evil }];
    for (const t of REPORT_CARD_TEMPLATES) {
        const html = renderReportCardHtml(t, { ...d, letterhead: { imageUrl: "https://files.example.test/lh.png", contentTopMm: 50, contentBottomMm: 30 } });
        assert.equal(html.includes("<img src=x"), false, t);
        assert.equal(/onerror\s*=\s*alert/.test(html.replace(/&lt;img src=x onerror=alert\(1\)&gt;/g, "")), false, t);
        assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;"), t);
    }
});

test("images must be https; colours must be hex", () => {
    assert.equal(safeImage("https://a.test/x.png"), "https://a.test/x.png");
    for (const bad of ["http://a.test/x.png", "file:///etc/passwd", "javascript:alert(1)", "data:image/png;base64,AAAA", "//a.test/x.png", "not a url", "", null, undefined]) assert.equal(safeImage(bad as any), null, String(bad));
    assert.equal(safeColor("#1f6f43", "#000"), "#1f6f43");
    for (const bad of ["red", "#12", "url(x)", "#fff;}</style><script>", null]) assert.equal(safeColor(bad as any, "#000"), "#000");
    const html = renderReportCardHtml("classic", { ...sampleData(ctx), school: { ...ctx.school, logoUrl: "file:///etc/passwd" }, branding: { ...ctx.branding, primaryColor: "red;}</style><script>x</script>", signatureUrl: "http://a.test/s.png" } });
    assert.equal(html.includes("file:///"), false); assert.equal(html.includes("<script>"), false); assert.equal(html.includes("http://a.test"), false);
});

test("ordinals", () => {
    assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "101st", "111th"]);
    assert.equal(ordinal(null), "-"); assert.equal(esc(null), "");
});

test("every theme prints the same data: parts, totals, grade, positions, overall, attendance, missing subjects, remarks", () => {
    const d = { ...sampleData(ctx), missingSubjects: ["Music"], draft: false };
    for (const t of REPORT_CARD_TEMPLATES) {
        const html = renderReportCardHtml(t, d);
        for (const must of ["Mathematics", "Tolu Adeyemi", "ADM/2026/014", "JSS 2", "4th of 32", "CA", "Exam", "/40", "/60", "644", "80.5", "Very good", "57 of 60 days present", "3 absent", "Not yet available: Music", "hardworking", "Well done", "First Term"]) assert.ok(html.includes(must), `${t} is missing "${must}"`);
        assert.equal(html.includes("DRAFT"), false);
    }
});

test("a draft is marked; a failed subject is highlighted; an absent part shows ABS; no attendance means no attendance line", () => {
    const d = sampleData(ctx);
    d.subjects[0] = { ...d.subjects[0], isPass: false, parts: [{ position: 1, name: "CA", maxScore: 40, score: 10, absent: false }, { position: 2, name: "Exam", maxScore: 60, score: 0, absent: true }] };
    d.attendance = null;
    const html = renderReportCardHtml("classic", { ...d, draft: true });
    assert.ok(html.includes("DRAFT")); assert.ok(html.includes(">ABS<")); assert.ok(html.includes('class="tot fail"')); assert.equal(html.includes("days present"), false);
});

test("the letterhead theme uses the school's image and offsets; an unknown template name falls back to classic in the generator", () => {
    const html = renderReportCardHtml("custom_letterhead", { ...sampleData(ctx), letterhead: { imageUrl: "https://files.example.test/lh.png", contentTopMm: 55, contentBottomMm: 35 } });
    assert.ok(html.includes("https://files.example.test/lh.png")); assert.ok(html.includes("--top:55mm")); assert.ok(html.includes("--bottom:35mm"));
});

/** An in-memory queue (no real Redis/BullMQ), so the enqueue/poll contract is observable in tests. Jobs resolve "done" the moment the test calls `run`. */
function fakeClassPdfQueue(): ClassPdfQueuePort & { jobs: Array<{ jobId: string; job: any }>; states: Map<string, "queued" | "done" | "failed"> } {
    const jobs: Array<{ jobId: string; job: any }> = [];
    const states = new Map<string, "queued" | "done" | "failed">();
    return {
        jobs, states,
        async enqueue(jobId, job) { jobs.push({ jobId, job }); if (!states.has(jobId)) states.set(jobId, "queued"); },
        async find(jobId) {
            const j = jobs.find(x => x.jobId === jobId);
            return j ? { data: { schoolId: j.job.schoolId, tenantSchema: j.job.tenantSchema, termId: j.job.termId, classId: j.job.classId }, state: async () => states.get(jobId) ?? "unknown" } : null;
        },
    };
}

/** An in-memory PdfCacheStore (no real storage), so cache behaviour is observable in tests. */
function fakeCacheStore(): PdfCacheStore & { files: Map<string, Buffer> } {
    const files = new Map<string, Buffer>();
    return {
        files,
        async get(path) { return files.get(path) ?? null; },
        async put(path, data) { files.set(path, data); },
        async listFolder(folder) { return [...files.keys()].filter(k => k.startsWith(`${folder}/`)).map(k => k.slice(folder.length + 1)); },
        async deleteMany(paths) { for (const p of paths) files.delete(p); },
    };
}

// ── use cases ────────────────────────────────────────────────────────────
const NOW = new Date("2026-10-05T09:00:00Z");
async function setup(opts: { settings?: any; plan?: boolean } = {}) {
    const world = worldWith([{ id: "m", name: "Maths", sheet: pub("sm") }], { sm: { a: [30, 50], b: [20, 40], c: [10, 20] } });
    const { repo, rows, builder } = fakeRepo(world); const a = auditLog();
    await generateUc({ repo, rows, builder }, a.svc).uc.execute({ classId: "c1" }, "sch", admin(), { userId: "u1" }, NOW);
    const pdfCalls: any[] = [];
    const settings = { reportCardTemplate: "classic", primaryColor: "#1f6f43", ...opts.settings };
    const cacheStore = fakeCacheStore();
    const pdfCacheService = new PdfCacheService(cacheStore);
    const renderer = new ReportCardRenderer({
        schoolRepository: { findById: async () => ({ name: "Alpha", logoUrl: "https://files.example.test/logo.png" }) } as any,
        schoolSettingsRepository: { find: async () => settings } as any,
        pdfGeneratorService: {
            html: (t: any, d: any) => renderReportCardHtml(t, d),
            generateReportCardPdf: async (t: string, d: any, hosts: string[]) => { pdfCalls.push({ t, d, hosts }); return Buffer.from("%PDF-fake"); },
            generateReportCardsPdf: async (t: string, list: any[], hosts: string[]) => { pdfCalls.push({ t, list, hosts }); return Buffer.from("%PDF-class-fake"); },
        } as any,
        entitlementsService: { checkFeature: async () => ({ allowed: opts.plan !== false }) },
        allowedImageHosts: ["files.example.test"],
        pdfCacheService,
    });
    const revStore = fakeRevisions(rows, repo.cards);
    const deps = { reportCardsRepository: repo, reportCardRenderer: renderer, reportCardRevisionsRepository: revStore.repo };
    const classPdfQueue = fakeClassPdfQueue();
    return {
        rows, revStore, pdfCalls, cacheStore, classPdfQueue,
        preview: new ReportCardPreviewUseCase(deps), pdf: new ReportCardPdfUseCase(deps),
        list: new ListTemplatesUseCase(deps), sample: new TemplatePreviewUseCase(deps),
        classPdf: new ClassPdfUseCase({ ...deps, classPdfQueue, pdfCacheService }),
        classPdfStatus: new ClassPdfStatusUseCase({ classPdfQueue, reportCardsRepository: repo, reportCardRenderer: renderer, pdfCacheService }),
        failingCacheStatus: new ClassPdfStatusUseCase({ classPdfQueue, reportCardsRepository: repo, reportCardRenderer: renderer, pdfCacheService: { peek: async () => { throw new Error("storage down"); } } as any }),
        failingKeyStatus: new ClassPdfStatusUseCase({ classPdfQueue, reportCardsRepository: repo, reportCardRenderer: { classPdfKey: async () => { throw new Error("renderer down"); } } as any, pdfCacheService }),
        classPdfJobRunner: new ClassPdfJobRunner(deps),
        keyOf: async (template?: string) => { const { items } = await loadClassPdfItems(repo, "term1", "c1", "published"); return renderer.classPdfKey("sch", "term1", "c1", items, template); },
    };
}
const family = () => access({ persona: "GUARDIAN", me: "g1", can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } });

test("preview returns the page as data; a draft is marked, a published card is not", async () => {
    const s = await setup();
    const draft = await s.preview.execute(s.rows[0].id, "sch", admin());
    assert.equal(draft.template, "classic"); assert.ok(draft.html.includes("DRAFT")); assert.ok(draft.html.includes("A Pupil") || draft.html.includes("Pupil"));
    s.rows[0].status = "published";
    assert.equal((await s.preview.execute(s.rows[0].id, "sch", admin())).html.includes("DRAFT"), false);
});

test("staff can try another template without saving; families always get the school's own", async () => {
    const s = await setup({ settings: { reportCardTemplate: "minimal" } });
    s.rows[0].status = "published"; seedReleased(s.revStore, s.rows, s.rows[0].id);
    assert.equal((await s.preview.execute(s.rows[0].id, "sch", admin())).template, "minimal");
    assert.equal((await s.preview.execute(s.rows[0].id, "sch", admin(), "modern")).template, "modern");
    assert.equal((await s.preview.execute(s.rows[0].id, "sch", family(), "modern")).template, "minimal");
});

test("the letterhead template: refused when asked for without an image or plan; quietly classic when it is only the saved default", async () => {
    const noImage = await setup({ settings: { reportCardTemplate: "classic", reportCardLetterheadUrl: null } });
    await assert.rejects(noImage.preview.execute(noImage.rows[0].id, "sch", admin(), "custom_letterhead"), (e: any) => e.code === "REPORT_CARD_TEMPLATE_UNAVAILABLE" && /Upload your letterhead/.test(e.message));
    const noPlan = await setup({ settings: { reportCardTemplate: "classic", reportCardLetterheadUrl: "https://files.example.test/lh.png" }, plan: false });
    await assert.rejects(noPlan.preview.execute(noPlan.rows[0].id, "sch", admin(), "custom_letterhead"), /plan does not include/);
    const downgraded = await setup({ settings: { reportCardTemplate: "custom_letterhead", reportCardLetterheadUrl: "https://files.example.test/lh.png" }, plan: false });
    const r = await downgraded.preview.execute(downgraded.rows[0].id, "sch", admin());
    assert.equal(r.template, "classic"); assert.equal(r.fellBack, true);
    const ok = await setup({ settings: { reportCardTemplate: "classic", reportCardLetterheadUrl: "https://files.example.test/lh.png" } });
    assert.equal((await ok.preview.execute(ok.rows[0].id, "sch", admin(), "custom_letterhead")).template, "custom_letterhead");
});

test("the picker lists every template, which one is saved, and why the letterhead is not available", async () => {
    const s = await setup({ settings: { reportCardTemplate: "modern", reportCardLetterheadUrl: null } });
    const t = await s.list.execute("sch", admin());
    assert.deepEqual(t.map(x => x.key), ["classic", "modern", "minimal", "custom_letterhead"]);
    assert.equal(t.find(x => x.current)!.key, "modern");
    const lh = t.find(x => x.key === "custom_letterhead")!; assert.equal(lh.available, false); assert.match(lh.unavailableReason!, /Upload your letterhead/);
    assert.ok(t.filter(x => x.key !== "custom_letterhead").every(x => x.available && x.unavailableReason === null));
    await assert.rejects(s.list.execute("sch", family()), /not allowed/);
});

test("sample preview uses the school's own name and colours and is for staff only", async () => {
    const s = await setup();
    const r = await s.sample.execute("sch", admin(), "modern");
    assert.equal(r.template, "modern"); assert.ok(r.html.includes("Alpha")); assert.ok(r.html.includes("#1f6f43")); assert.ok(r.html.includes("Tolu Adeyemi"));
    await assert.rejects(s.sample.execute("sch", family()), /not allowed/);
});

test("the PDF is drawn from the snapshot with the chosen template, only our own storage host may be loaded, and the file name is safe", async () => {
    const s = await setup();
    s.rows[0].status = "published"; (s.rows[0].snapshot as any).student.firstName = "Ann/../<b>";
    const r = await s.pdf.execute(s.rows[0].id, "sch", admin(), "minimal");
    assert.equal(r.buffer.toString(), "%PDF-fake"); assert.match(r.filename, /^[A-Za-z0-9-]+\.pdf$/);
    assert.equal(r.cached, false);
    assert.equal(s.pdfCalls[0].t, "minimal"); assert.deepEqual(s.pdfCalls[0].hosts, ["files.example.test"]);
    assert.equal(s.pdfCalls[0].d.draft, false); assert.equal(s.pdfCalls[0].d.subjects[0].subjectName, "Maths");
    await assert.rejects(s.pdf.execute("ghost", "sch", admin()), /not found/i);
});

test("single PDF: a second identical request is served from cache, a changed remark renders again and evicts the old file", async () => {
    const s = await setup();
    s.rows[0].status = "published";
    const first = await s.pdf.execute(s.rows[0].id, "sch", admin(), "minimal");
    assert.equal(first.cached, false); assert.equal(s.pdfCalls.length, 1);

    const second = await s.pdf.execute(s.rows[0].id, "sch", admin(), "minimal");
    assert.equal(second.cached, true); assert.equal(s.pdfCalls.length, 1, "no re-render on a cache hit");
    assert.equal(second.buffer.toString(), first.buffer.toString());

    const folder = `schools/sch/report-cards/${s.rows[0].termId}/single/${s.rows[0].id}`;
    assert.equal([...s.cacheStore.files.keys()].filter(k => k.startsWith(folder)).length, 1);

    s.rows[0].teacherRemark = "Changed remark";
    const third = await s.pdf.execute(s.rows[0].id, "sch", admin(), "minimal");
    assert.equal(third.cached, false); assert.equal(s.pdfCalls.length, 2, "a changed remark re-renders");
    assert.equal([...s.cacheStore.files.keys()].filter(k => k.startsWith(folder)).length, 1, "the old cached file was evicted");
});

test("class PDF under BRANCH scope: allowed for the class's branch, refused elsewhere (branchId comes from the class lookup)", async () => {
    const s = await setup();
    s.rows[0].status = "published";
    const viewer = (branches: string[]) => access({ can: ["report_cards.view"], scopes: { "report_cards.view": "BRANCH" }, branches });
    const ok = await s.classPdf.execute({ classId: "c1", include: "published" } as any, "sch", "schema1", viewer(["b1"]));   // c1 is in branch b1
    assert.equal(ok.status, "queued");
    await assert.rejects(s.classPdf.execute({ classId: "c1", include: "published" } as any, "sch", "schema1", viewer(["b2"])), /cannot see this class/);
    await assert.rejects(s.classPdf.execute({ classId: "c1", include: "published" } as any, "sch", "schema1", viewer([])), /cannot see this class/, "no branches: nothing");
});

test("class PDF: a miss queues a background job, not an inline render; staff only, drafts excluded by default", async () => {
    const s = await setup();
    await assert.rejects(s.classPdf.execute({ classId: "c1", include: "published" } as any, "sch", "schema1", family()), /not allowed/);

    // nothing published yet -> nothing to print
    await assert.rejects(s.classPdf.execute({ classId: "c1", include: "published" } as any, "sch", "schema1", admin()), /nothing/i);

    s.rows[0].status = "published";
    const r = await s.classPdf.execute({ classId: "c1", include: "published" } as any, "sch", "schema1", admin());
    assert.equal(r.status, "queued"); assert.equal(s.pdfCalls.length, 0, "a miss never renders inline");
    if (r.status !== "queued") throw new Error("unreachable");
    assert.equal(r.cardCount, 1); assert.match(r.filename, /report-cards\.pdf$/);
    assert.equal(s.classPdfQueue.jobs.length, 1);
    assert.deepEqual(s.classPdfQueue.jobs[0].job, { schoolId: "sch", tenantSchema: "schema1", termId: "term1", classId: "c1", template: "classic", include: "published" });
    assert.equal((await s.classPdfStatus.execute(r.jobId, "sch", "schema1", admin())).status, "queued");

    // the background worker runs the job: gathers fresh and renders+caches
    await s.classPdfJobRunner.run("sch", "term1", "c1", "published");
    assert.equal(s.pdfCalls.length, 1);
    s.classPdfQueue.states.set(r.jobId, "done");
    assert.equal((await s.classPdfStatus.execute(r.jobId, "sch", "schema1", admin())).status, "done");

    // the SAME request, repeated, is now a cache hit and returns the PDF straight away (no second job)
    const again = await s.classPdf.execute({ classId: "c1", include: "published" } as any, "sch", "schema1", admin());
    assert.equal(again.status, "ready");
    if (again.status !== "ready") throw new Error("unreachable");
    assert.equal(again.buffer.toString(), "%PDF-class-fake"); assert.equal(again.cached, true);
    assert.equal(s.classPdfQueue.jobs.length, 1, "no second job for an already-cached request");

    await assert.rejects(s.classPdfStatus.execute("0000000000000000", "sch", "schema1", admin()), (e: any) => e.statusCode === 404 || e.status === 404, "an old-format or unknown id is simply not found");
});

test("class PDF job status is staff only: families are refused, staff still get the status", async () => {
	const s = await setup();
	const JOB = `rcpdf-${"a".repeat(64)}`;
	s.classPdfQueue.jobs.push({ jobId: JOB, job: { schoolId: "sch", tenantSchema: "schema1", termId: "term1", classId: "c1", include: "published" } });
	s.classPdfQueue.states.set(JOB, "done");
	s.rows[0].status = "published";
	const key = await (s as any).keyOf();
	s.cacheStore.files.set(`${key.folder}/${key.hash}.pdf`, Buffer.from("%PDF-1.7 real"));
	await assert.rejects(s.classPdfStatus.execute(JOB, "sch", "schema1", family()), (e: any) => e.statusCode === 403);
	await assert.rejects(s.classPdfStatus.execute(JOB, "sch", "schema1", access({ persona: "STUDENT", me: "s1", can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } })), (e: any) => e.statusCode === 403);
	assert.equal((await s.classPdfStatus.execute(JOB, "sch", "schema1", admin())).status, "done");
});

test("class PDF: include=all also prints drafts, watermarked", async () => {
    const s = await setup();
    const r = await s.classPdf.execute({ classId: "c1", include: "all" } as any, "sch", "schema1", admin());
    assert.equal(r.status, "queued");
    await s.classPdfJobRunner.run("sch", "term1", "c1", "all");
    const dataList = s.pdfCalls[0].list;
    assert.equal(dataList.length, 3, "all 3 students' draft cards are included with include=all");
    assert.ok(dataList.every((d: any) => d.draft === true), "every unpublished card prints with the DRAFT watermark in a whole-class PDF too");
});

test("the print data comes only from the frozen snapshot (a changed sheet cannot change it)", async () => {
    const s = await setup();
    const snap: any = s.rows[0].snapshot;
    const data = templateDataFor(snap, { teacherRemark: "t", principalRemark: null }, ctx, true);
    assert.equal(data.totalScore, snap.result.totalScore); assert.equal(data.position, snap.result.position); assert.equal(data.draft, true);
    assert.deepEqual(data.subjects.map(x => x.subjectName), snap.result.subjects.map((x: any) => x.subjectName));
});

const classPdfRequest = (s: Awaited<ReturnType<typeof setup>>, template?: string) => s.classPdf.execute({ classId: "c1", include: "published", ...(template ? { template } : {}) } as any, "sch", "schema1", admin());
const queuedWith = async (s: Awaited<ReturnType<typeof setup>>, template: string | undefined, expected: string) => {
    s.rows[0].status = "published";
    const r = await classPdfRequest(s, template);
    if (r.status !== "queued") throw new Error("expected a queued job");
    const { job, jobId } = s.classPdfQueue.jobs[s.classPdfQueue.jobs.length - 1];
    assert.equal(job.template, expected, "the job carries the resolved template, never the raw query value");
    const key = await (s as any).keyOf(template);
    assert.equal(jobId, classPdfJobId({ schoolId: "sch", tenantSchema: "schema1", termId: "term1", classId: "c1", template: expected, include: "published", contentHash: key.hash }));
    return { r, job, jobId };
};

test("class PDF job: an omitted template with a non-classic school default enqueues the resolved template, matching the job id", async () => {
    const s = await setup({ settings: { reportCardTemplate: "modern" } });
    const { job } = await queuedWith(s, undefined, "modern");
    assert.equal(job.template, "modern");
});

test("class PDF job: an explicit template, and the plan fall-back, enqueue the same resolved value used for the id", async () => {
    const explicit = await setup({ settings: { reportCardTemplate: "modern" } });
    await queuedWith(explicit, "minimal", "minimal");
    const fallback = await setup({ settings: { reportCardTemplate: "custom_letterhead", reportCardLetterheadUrl: "https://files.example.test/lh.png" }, plan: false });
    await queuedWith(fallback, undefined, "classic");
    const classicDefault = await setup();
    await queuedWith(classicDefault, undefined, "classic");
});

test("class PDF job: the worker renders the enqueued template even if the school default changes before it runs, and ids differ per effective template", async () => {
    const settings = { reportCardTemplate: "modern", primaryColor: "#1f6f43" };
    const s = await setup({ settings });
    const { job, jobId } = await queuedWith(s, undefined, "modern");
    settings.reportCardTemplate = "minimal";
    await s.classPdfJobRunner.run(job.schoolId, job.termId, job.classId, job.include, job.template);
    assert.equal(s.pdfCalls[s.pdfCalls.length - 1].t, "modern", "the worker used the identity's template, not the changed setting");
    const other = await setup({ settings: { reportCardTemplate: "minimal" } });
    const { jobId: otherId } = await queuedWith(other, undefined, "minimal");
    assert.notEqual(otherId, jobId);
});

test("class PDF recovery: a completed job is trusted only while its PDF is really cached (missing or invalid bytes mean re-request)", async () => {
    const s = await setup();
    s.rows[0].status = "published";
    const queued = await classPdfRequest(s);
    if (queued.status !== "queued") throw new Error("expected a queued job");
    const key = await (s as any).keyOf();
    const file = `${key.folder}/${key.hash}.pdf`;
    s.classPdfQueue.states.set(queued.jobId, "done");

    assert.equal((await s.classPdfStatus.execute(queued.jobId, "sch", "schema1", admin())).status, "unknown", "completed record but no PDF: not done");
    s.cacheStore.files.set(file, Buffer.from("<html>error page</html>"));
    assert.equal((await s.classPdfStatus.execute(queued.jobId, "sch", "schema1", admin())).status, "unknown", "completed record and a file that is not a PDF: not done");
    s.cacheStore.files.set(file, Buffer.from("%PDF-1.7 real"));
    assert.equal((await s.classPdfStatus.execute(queued.jobId, "sch", "schema1", admin())).status, "done");
    s.classPdfQueue.states.set(queued.jobId, "failed");
    assert.equal((await s.classPdfStatus.execute(queued.jobId, "sch", "schema1", admin())).status, "failed", "a failed job stays failed in the poll");
});

test("class PDF recovery: a cached file that is not a PDF is a miss (re-queued, never served), and a valid one is served without a job", async () => {
    const s = await setup();
    s.rows[0].status = "published";
    const key = await (s as any).keyOf();
    const file = `${key.folder}/${key.hash}.pdf`;
    s.cacheStore.files.set(file, Buffer.from(""));
    assert.equal((await classPdfRequest(s)).status, "queued");
    s.cacheStore.files.set(file, Buffer.from("not a pdf"));
    assert.equal((await classPdfRequest(s)).status, "queued");
    assert.equal(s.classPdfQueue.jobs.length, 2);
    s.cacheStore.files.set(file, Buffer.from("%PDF-1.7 real"));
    const hit = await classPdfRequest(s);
    assert.equal(hit.status, "ready");
    assert.equal(s.classPdfQueue.jobs.length, 2, "a valid cache hit enqueues nothing");
});

test("class PDF recovery: the worker re-renders over an invalid cached file instead of trusting it", async () => {
    const s = await setup();
    s.rows[0].status = "published";
    const key = await (s as any).keyOf();
    const file = `${key.folder}/${key.hash}.pdf`;
    s.cacheStore.files.set(file, Buffer.from("garbage"));
    await s.classPdfJobRunner.run("sch", "term1", "c1", "published");
    assert.equal(s.pdfCalls.length, 1, "it rendered");
    assert.equal(s.cacheStore.files.get(file)!.toString(), "%PDF-class-fake", "and replaced the bad file");
});

test("class PDF status fails closed: a completed job is never done when the cache cannot be read or validated", async () => {
    const s = await setup();
    s.rows[0].status = "published";
    const queued = await classPdfRequest(s);
    if (queued.status !== "queued") throw new Error("expected a queued job");
    s.classPdfQueue.states.set(queued.jobId, "done");
    const key = await (s as any).keyOf();
    s.cacheStore.files.set(`${key.folder}/${key.hash}.pdf`, Buffer.from("%PDF-1.7 real"));
    assert.equal((await s.classPdfStatus.execute(queued.jobId, "sch", "schema1", admin())).status, "done", "control: a valid cache hit is done");
    assert.equal((await s.failingCacheStatus.execute(queued.jobId, "sch", "schema1", admin())).status, "unknown", "a storage error is not done");
    assert.equal((await s.failingKeyStatus.execute(queued.jobId, "sch", "schema1", admin())).status, "unknown", "a validation error is not done");
    s.cacheStore.files.clear();
    assert.equal((await s.classPdfStatus.execute(queued.jobId, "sch", "schema1", admin())).status, "unknown", "no cached file is not done");
});

test("class PDF status cannot be built without its cache dependencies", () => {
    const deps = { classPdfQueue: fakeClassPdfQueue(), reportCardsRepository: {} as any };
    // @ts-expect-error the renderer and cache service are required
    void new ClassPdfStatusUseCase(deps);
    // @ts-expect-error the cache service is required
    void new ClassPdfStatusUseCase({ ...deps, reportCardRenderer: {} as any });
});
