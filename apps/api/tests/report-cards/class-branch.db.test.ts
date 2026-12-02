/*
| THE CLASS OVERVIEW UNDER BRANCH SCOPE, with the REAL repository on a real database.
| The unit tests use a fake repository that hands back `branchId`, so they cannot notice if the real class lookup ever
| stops selecting it (the branch check would then refuse everyone, silently). This proves the whole chain:
| real select -> loaded class -> mayViewClass.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, skipReason, TestSchool } from "../helpers/test-database";
import { seed } from "../attendance/fixtures";
import { access } from "./helpers";
import { ReportCardsRepository } from "../../src/modules/report-cards/repositories/report-cards.repository";
import { GradesSheetsRepository } from "../../src/modules/grades/repositories/grades-sheets.repository";
import { ReportCardBuilder } from "../../src/modules/report-cards/services/report-card-builder.service";
import { ClassOverviewUseCase } from "../../src/modules/report-cards/usecases/report-cards-read.usecases";

describe("class overview under BRANCH scope (real repository, real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let school: TestSchool; let W: any;
    const db = () => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
    const uc = () => { const repo = new ReportCardsRepository(); return new ClassOverviewUseCase({ reportCardsRepository: repo, reportCardBuilder: new ReportCardBuilder({ reportCardsRepository: repo, gradesSheetsRepository: new GradesSheetsRepository() } as any) } as any); };
    const viewer = (...branches: string[]) => access({ can: ["report_cards.view"], scopes: { "report_cards.view": "BRANCH" }, branches });
    const all = () => access({ can: ["report_cards.view"], scopes: { "report_cards.view": "ALL" } });

    before(async () => {
        school = await createTestSchool();
        W = await school.run(async () => {
            const S = await seed();                                                  // class C1 is in the main branch
            const north = await db().branch.create({ data: { name: "North", code: "NORTH" } });
            const C3 = await db().class.create({ data: { name: "JSS 3N", branchId: north.id } });
            return { S, mainId: S.C1.branchId, northId: north.id, C3 };
        });
    });
    after(async () => { await school.drop(); });

    it("the real class lookup returns each class's branchId", () => school.run(async () => {
        const repo = new ReportCardsRepository();
        assert.equal((await repo.classOf(W.S.C1.id))!.branchId, W.mainId);
        assert.equal((await repo.classOf(W.C3.id))!.branchId, W.northId);
    }));
    it("a viewer scoped to a branch can open the overview of that branch's class, and only that", () => school.run(async () => {
        assert.equal((await uc().execute({ classId: W.S.C1.id }, viewer(W.mainId))).class.name, "JSS 1A");
        assert.equal((await uc().execute({ classId: W.C3.id }, viewer(W.northId))).class.name, "JSS 3N");
        await assert.rejects(uc().execute({ classId: W.C3.id }, viewer(W.mainId)), /cannot see this class/);
        await assert.rejects(uc().execute({ classId: W.S.C1.id }, viewer(W.northId)), /cannot see this class/);
    }));
    it("two branches see both; no branches see neither; ALL sees both", () => school.run(async () => {
        for (const id of [W.S.C1.id, W.C3.id]) assert.ok(await uc().execute({ classId: id }, viewer(W.mainId, W.northId)));
        for (const id of [W.S.C1.id, W.C3.id]) await assert.rejects(uc().execute({ classId: id }, viewer()), /cannot see this class/);
        for (const id of [W.S.C1.id, W.C3.id]) assert.ok(await uc().execute({ classId: id }, all()));
    }));
});
