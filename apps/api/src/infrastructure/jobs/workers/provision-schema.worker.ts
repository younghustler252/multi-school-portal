import * as Sentry from "@sentry/node";
import type { Job } from "bullmq";
import { createWorker } from "../lifecycle/resource-registry";
import { acquireClientOrEnd, createBoundedPool, PROVISION_JOB_CONCURRENCY } from "../../database/prisma/pool/unmanaged-pool";
import { assertExtraConnectionsDeclared, requiredExtraConnections } from "../../database/prisma/pool/connection-budget";
import { randomUUID } from "crypto";
import { join } from "path";
import { redisConnection } from "../connection";
import { ProvisionSchemaJobData } from "../queues/provision-schema.queue";
import { prisma } from "../../database/prisma/prisma.client";
import { TenantContext } from "../../database/prisma/tenant.context";
import { env } from "../../../config/env";
import { MembershipService } from "../../../modules/auth/services/membership.service";
import { UrlService } from "../../../shared/services/url.service";
import { isValidSchemaName, schemaNameFor } from "../../../shared/utils/schema-name";
import { applyTenantMigrations, inTransaction, isTenantSeeded } from "./tenant-schema-builder";
import { loadLedgerAccountTemplates, seedFinanceBooks } from "../../../modules/ledger/services/ledger-seed";


function getDefaultClasses(category?: string | null): Array<{ name: string; level: string }> {
	if (category === "primary" || category === "primary_secondary") {
		return [
			{ name: "KG 1", level: "Kindergarten" },
			{ name: "KG 2", level: "Kindergarten" },
			{ name: "Primary 1", level: "Primary" },
			{ name: "Primary 2", level: "Primary" },
			{ name: "Primary 3", level: "Primary" },
			{ name: "Primary 4", level: "Primary" },
			{ name: "Primary 5", level: "Primary" },
			{ name: "Primary 6", level: "Primary" },
		];
	}

	const secondary = [
		{ name: "JSS 1", level: "Junior Secondary" },
		{ name: "JSS 2", level: "Junior Secondary" },
		{ name: "JSS 3", level: "Junior Secondary" },
		{ name: "SS 1", level: "Senior Secondary" },
		{ name: "SS 2", level: "Senior Secondary" },
		{ name: "SS 3", level: "Senior Secondary" },
	];

	return secondary;
}

function getDefaultSubjects(category?: string | null): Array<{ name: string; code: string }> {
	const coreSubjects = [
		{ name: "Mathematics", code: "MTH" },
		{ name: "English Language", code: "ENG" },
		{ name: "Basic Science", code: "BSC" },
		{ name: "Social Studies", code: "SST" },
		{ name: "Civic Education", code: "CIV" },
		{ name: "Computer Science", code: "CMP" },
		{ name: "Physical Education", code: "PHE" },
		{ name: "Fine Arts", code: "ART" },
		{ name: "Music", code: "MUS" },
	];

	const primaryOnly = [
		{ name: "Quantitative Reasoning", code: "QNR" },
		{ name: "Verbal Reasoning", code: "VBR" },
		{ name: "Phonics", code: "PHN" },
		{ name: "National Values", code: "NVE" },
	];

	const secondaryOnly = [
		{ name: "Physics", code: "PHY" },
		{ name: "Chemistry", code: "CHM" },
		{ name: "Biology", code: "BIO" },
		{ name: "Economics", code: "ECO" },
		{ name: "Government", code: "GOV" },
		{ name: "Literature", code: "LIT" },
		{ name: "Geography", code: "GEO" },
		{ name: "Agricultural Sc.", code: "AGR" },
		{ name: "Further Maths", code: "FMT" },
		{ name: "French", code: "FRN" },
		{ name: "Yoruba", code: "YRB" },
		{ name: "Igbo", code: "IGB" },
		{ name: "Hausa", code: "HAU" },
	];

	if (category === "primary") {
		return [...coreSubjects, ...primaryOnly];
	}

	if (category === "primary_secondary") {
		return [...coreSubjects, ...primaryOnly, ...secondaryOnly];
	}

	return [...coreSubjects, ...secondaryOnly];
}

// incomeCode is the chart-of-accounts code (see ledger.templates) where money for this fee is earned.
const defaultFeeTypes = [
	{ code: "SCHOOL_FEES", name: "School Fees", description: "Termly tuition fee", incomeCode: "4000" },
	{ code: "DEVELOPMENT_LEVY", name: "Development Levy", description: "Annual infrastructure and development contribution", incomeCode: "4900" },
	{ code: "PTA_LEVY", name: "PTA Levy", description: "Parent-Teacher Association dues", incomeCode: "4900" },
	{ code: "LESSON_FEE", name: "Lesson/Tutorial Fee", description: "Extra-curricular lesson or tutorial fee", incomeCode: "4900" },
	{ code: "UNIFORM_FEE", name: "Uniform Fee", description: "School uniform cost", incomeCode: "4040" },
	{ code: "EXAM_FEE", name: "Exam Fee", description: "Termly examination fee", incomeCode: "4020" },
];

/*
| The schema name to use for a school: the stored one when it is valid. A school saved with an invalid name (older records
| used "school_<subdomain>" with hyphens) that is NOT built yet gets the canonical name written back first. One that is
| already built under an invalid name must be renamed with `npm run repair:schema-names`; it is never guessed at here.
*/
async function settledSchemaName(schoolId: string): Promise<string> {
	const school = await prisma.school.findUnique({ where: { id: schoolId }, select: { subdomain: true, schemaName: true, schemaProvisionedAt: true } });
	if (!school) throw new Error(`School ${schoolId} not found`);
	if (isValidSchemaName(school.schemaName)) return school.schemaName;

	if (school.schemaProvisionedAt) {
		throw new Error(`School ${schoolId} is provisioned under an invalid schema name "${school.schemaName}". Run: npm run repair:schema-names`);
	}
	const canonical = schemaNameFor(school.subdomain);
	await prisma.school.update({ where: { id: schoolId }, data: { schemaName: canonical } });
	console.log(`🔧 Repaired schema name for school ${schoolId}: "${school.schemaName ?? "(none)"}" -> ${canonical}`);
	return canonical;
}

// Used only for the first-admin step (it reads the public database and the school's own schema)
const membershipService = new MembershipService({
	prismaClient: prisma,
	urlService: new UrlService(),
});

// The worker opens up to PROVISION_JOB_CONCURRENCY plain pools next to the managed ones: its budget must count them (R0.5).
// Runs when this module loads, BEFORE the Worker exists: a worker that is under-declared never takes a job.
assertExtraConnectionsDeclared({
    budgetConfigured: env.databasePool.processConnectionBudget !== undefined,
    declared:         env.databasePool.extraConnections,
    required:         requiredExtraConnections({ jobConcurrency: PROVISION_JOB_CONCURRENCY, poolMaxPerJob: env.unmanagedPools.provisionPoolMax }),
    what:             "the schema-provisioning jobs",
});

export const provisionSchemaWorker = createWorker<ProvisionSchemaJobData>(
	"provision-schema",

	async (job: Job<ProvisionSchemaJobData>) => {
		const { schoolId, schoolName } = job.data;

		// The school's stored schema name is the only name used. (Older records may hold one with hyphens: it is repaired here.)
		const schemaName = await settledSchemaName(schoolId);

		const pool = createBoundedPool({ connectionString: env.DATABASE_URL, purpose: "provision", max: env.unmanagedPools.provisionPoolMax, applicationName: env.databasePool.applicationName });
		const client = await acquireClientOrEnd(pool);      // a failed first connection ends the pool here, before the try/finally below exists
		const lockKey = `provision:${schoolId}`;
		let locked = false;

		try {
			// Only one run per school at a time: a duplicate or retried job waits here, then sees the finished work and stops.
			await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);
			locked = true;

			const current = await prisma.school.findUnique({ where: { id: schoolId }, select: { schemaProvisionedAt: true } });
			if (current?.schemaProvisionedAt) {
				console.log(`⏭️  Skipping provisioning — ${schemaName} already provisioned`);
				return { schemaName, status: "already_provisioned" };
			}
			console.log(`🏗️  Provisioning schema: ${schemaName} for ${schoolName}`);

			// ── 1. Build the school's tables: each migration commits on its own (see tenant-schema-builder.ts) ──
			// An interrupted run leaves its schema in place and the next run continues with the migrations not yet tracked.
			// A schema is NEVER dropped or rebuilt here.
			const tenantMigrationsDir = join(__dirname, "..", "..", "..", "..", "prisma", "tenant-migrations");   // apps/api/prisma, from src/ or dist/
			await applyTenantMigrations(client, schemaName, tenantMigrationsDir, console.log);

			// ── 2. Starting data, all in ONE transaction, after the migrations have committed ──
			// (a new enum value such as PermissionScope BRANCH can only be used once the migration that added it is committed)
			// "Has roles" marks it done, so a retry never seeds twice.
			await inTransaction(client, async () => {
				if (await isTenantSeeded(client)) {
					console.log(`↩️  ${schemaName} already has its starting data, resuming at the first-admin step`);
					return;
				}
				const gradingDefaults = [
					{ minScore: 75, maxScore: 100, grade: "A1", remark: "Excellent" },
					{ minScore: 70, maxScore: 74, grade: "B2", remark: "Very Good" },
					{ minScore: 65, maxScore: 69, grade: "B3", remark: "Good" },
					{ minScore: 60, maxScore: 64, grade: "C4", remark: "Credit" },
					{ minScore: 55, maxScore: 59, grade: "C5", remark: "Credit" },
					{ minScore: 50, maxScore: 54, grade: "C6", remark: "Credit" },
					{ minScore: 45, maxScore: 49, grade: "D7", remark: "Pass" },
					{ minScore: 40, maxScore: 44, grade: "E8", remark: "Pass" },
					{ minScore: 0, maxScore: 39, grade: "F9", remark: "Fail" },
				];

				for (const g of gradingDefaults) {
					await client.query(
						`INSERT INTO "GradingConfig" (id, "minScore", "maxScore", grade, remark, "isDefault", "createdAt", "updatedAt")
						 VALUES (gen_random_uuid(), $1, $2, $3, $4, true, now(), now())`,
						[g.minScore, g.maxScore, g.grade, g.remark],
					);
				}

				console.log(`✅ Grading config seeded: ${schemaName}`);

				// Every school has one main branch from day one (the app hides branch pickers while there is only one)
				await client.query(
					`INSERT INTO "Branch" (id, name, code, "isMain", "isActive", "createdAt", "updatedAt")
					 VALUES (gen_random_uuid(), 'Main Campus', 'MAIN', true, true, now(), now())`,
				);
				console.log(`✅ Main branch created: ${schemaName}`);

				// Books: chart of accounts (copied from the platform templates) and this fiscal year's months
				const ledgerTemplates = await loadLedgerAccountTemplates(prisma as any);
				const books = await seedFinanceBooks(client, ledgerTemplates);   // safe to run again: adds only what is missing
				console.log(`✅ Finance books seeded (${books.accounts} accounts, ${books.periods} periods): ${schemaName}`);

				// Fee types need their income accounts, so they are seeded after the chart of accounts
				for (const [index, feeType] of defaultFeeTypes.entries()) {
					const inserted = await client.query(
						`INSERT INTO "FeeType" (id, code, name, description, "incomeAccountId", "sortOrder", "createdAt", "updatedAt")
						 SELECT gen_random_uuid(), $1, $2, $3, a.id, $5, now(), now()
						 FROM "LedgerAccount" a WHERE a.code = $4`,
						[feeType.code, feeType.name, feeType.description, feeType.incomeCode, index],
					);
					if (inserted.rowCount !== 1) {
						throw new Error(`Fee type ${feeType.code} needs income account ${feeType.incomeCode}, which is not in the chart of accounts`);
					}
				}
				console.log(`✅ Default fee types seeded: ${schemaName}`);

				// ── School roles: copied from the platform's role templates ──
				// KEEP THIS THE LAST WRITE of the starting data: isTenantSeeded() treats "has roles" as "all of it is there".
				// Templates are data the platform team edits; each school gets its own copy
				// and remembers which template (and version) it came from.
				const templates = await prisma.roleTemplate.findMany({
					where: { isActive: true, autoProvision: true },
					include: { permissions: true },
				});

				if (!templates.some(t => t.key === "school_admin")) {
					throw new Error(
						"The 'school_admin' role template is missing. Seed the role templates before provisioning schools.",
					);
				}

				for (const t of templates) {
					const roleId = randomUUID();
					await client.query(
						`INSERT INTO "SchoolRole"
						   (id, name, description, kind, persona, "grantsAll", "sourceTemplateKey", "sourceTemplateVersion", "isCustomized", "createdAt", "updatedAt")
						 VALUES ($1, $2, $3, $4::"RoleKind", $5::"Persona", $6, $7, $8, false, now(), now())`,
						[
							roleId, t.name, t.description,
							t.isLocked ? "SYSTEM_LOCKED" : "SYSTEM_EDITABLE",
							t.persona, t.grantsAll, t.key, t.version,
						],
					);
					for (const p of t.permissions) {
						await client.query(
							`INSERT INTO "SchoolRolePermission" ("roleId", "permissionKey", scope)
							 VALUES ($1, $2, $3::"PermissionScope")`,
							[roleId, p.permissionKey, p.scope],
						);
					}
				}

				console.log(`✅ ${templates.length} roles created: ${schemaName}`);

				// const school = await prisma.school.findUnique({
				// 	where: { id: schoolId },
				// 	select: { schoolCategory: true },
				// });

				// for (const cls of getDefaultClasses(school?.schoolCategory)) {
				// 	await client.query(
				// 		`INSERT INTO "Class" (id, name, level, "createdAt", "updatedAt")
				// 		 VALUES (gen_random_uuid(), $1, $2, now(), now())`,
				// 		[cls.name, cls.level],
				// 	);
				// }

				// for (const subject of getDefaultSubjects(school?.schoolCategory)) {
				// 	await client.query(
				// 		`INSERT INTO "Subject" (id, name, code, "createdAt", "updatedAt")
				// 		 VALUES (gen_random_uuid(), $1, $2, now(), now())`,
				// 		[subject.name, subject.code],
				// 	);
				// }

				// console.log(`✅ Classes + subjects seeded: ${schemaName}`);

			});
			// The lock is held through the end, so two runs can never both create the first admin.
			// ── 3. Give the person who registered real access (needs the committed schema) ──
			await new Promise<void>((resolve, reject) =>
				TenantContext.run({ tenantSchema: schemaName, schoolId }, () => {
					membershipService.provisionFirstAdmin(schoolId).then(() => resolve(), reject);
				}),
			);
			console.log(`✅ School admin access created: ${schemaName}`);

			// ── 4. Only now is the school marked as provisioned ──
			await prisma.school.update({
				where: { id: schoolId },
				data: { schemaProvisionedAt: new Date() },
			});

			console.log(`🎉 Provisioning complete: ${schemaName}`);
			return { schemaName, status: "completed" };
		} finally {
			await client.query("SET search_path TO public").catch(() => undefined);
			if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]).catch(() => undefined);
			client.release();
			await pool.end();
		}
	},

	{ connection: redisConnection, concurrency: PROVISION_JOB_CONCURRENCY },
);

provisionSchemaWorker.on("completed", (job) => {
	console.log(`✅ Provision job ${job.id} completed`);
});

provisionSchemaWorker.on("failed", (job, err) => {
    console.error(`❌ Provision job ${job?.id} failed:`, err.message);
    Sentry.captureException(err, { extra: { jobId: job?.id, jobName: job?.name } });
});

provisionSchemaWorker.on("error", (err) => {
	console.error("❌ Worker error:", err.message);
});
