import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, skipReason, TestSchool, mainBranchId } from "../helpers/test-database";
import { TemplateAssignmentsRepository } from "../../src/modules/report-cards/repositories/template-assignments.repository";
import { TemplateAssignmentsUseCases } from "../../src/modules/report-cards/usecases/template-assignments.usecases";
import { Access } from "../../src/foundation/access.service";

const staff = (perm: "ALL" | "BRANCH" | null) => new Access("school", "u1", "m1", "STAFF", "s1", new Set(), false, new Map(perm ? [["report_cards.templates.manage", perm]] as any : []));
const family = () => new Access("school", "p1", "m2", "GUARDIAN", "g1", new Set(), false, new Map());

describe("R2.4 W6 template assignments API (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let school: TestSchool; const schools: TestSchool[] = []; let branchId = ""; const logged: any[] = [];
	const db = (): any => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
	const uc = () => new TemplateAssignmentsUseCases({ templateAssignmentsRepository: new TemplateAssignmentsRepository(), auditService: { log: async (e: any) => { logged.push(e); } } });
	const run = <T>(fn: () => Promise<T>) => school.run(fn);
	beforeEach(async () => {
		school = await createTestSchool(); schools.push(school); logged.length = 0;
		branchId = await run(async () => mainBranchId(db()));
		await run(() => db().class.create({ data: { id: "c1", name: "JSS 1", level: "JSS1", branchId } }));
	});
	afterEach(async () => { for (const s of schools.splice(0)) await s.drop(); });

	it("only staff with the manage key at ALL scope can list, change or remove", async () => {
		for (const a of [staff(null), staff("BRANCH"), family()]) {
			await assert.rejects(run(() => uc().list(a)), /permission/);
			await assert.rejects(run(() => uc().put({ scopeType: "class", scopeId: "c1", templateKey: "modern" }, "sch", a, { userId: "u" })), /permission/);
		}
	});
	it("assigns by branch, level and class, validates targets and template, upserts, removes, and audits", async () => {
		const a = staff("ALL"), u = { userId: "u1" };
		const r1 = await run(() => uc().put({ scopeType: "class", scopeId: "c1", templateKey: "modern" }, "sch", a, u));
		const r2 = await run(() => uc().put({ scopeType: "class", scopeId: "c1", templateKey: "classic" }, "sch", a, u));
		assert.equal(r1.id, r2.id); assert.equal(r2.templateKey, "classic");
		await run(() => uc().put({ scopeType: "level", scopeId: "JSS1", templateKey: "modern" }, "sch", a, u));
		await run(() => uc().put({ scopeType: "branch", scopeId: branchId, templateKey: "modern" }, "sch", a, u));
		assert.equal((await run(() => uc().list(a))).length, 3);
		await assert.rejects(run(() => uc().put({ scopeType: "class", scopeId: "nope", templateKey: "modern" }, "sch", a, u)), /not found/i);
		await assert.rejects(run(() => uc().put({ scopeType: "level", scopeId: "XX", templateKey: "modern" }, "sch", a, u)), /not found/i);
		await assert.rejects(run(() => uc().put({ scopeType: "class", scopeId: "c1", templateKey: "nonsense" }, "sch", a, u)), /Unknown/);
		await assert.rejects(run(() => uc().put({ scopeType: "class", scopeId: "c1", termId: "missing", templateKey: "modern" }, "sch", a, u)), /not found/i);
		await run(() => uc().remove(r1.id, "sch", a, u));
		await assert.rejects(run(() => uc().remove(r1.id, "sch", a, u)), /not found/i);
		assert.ok(logged.some(l => l.action === "report_cards.template_assigned") && logged.some(l => l.action === "report_cards.template_assignment_removed"));
	});
});
