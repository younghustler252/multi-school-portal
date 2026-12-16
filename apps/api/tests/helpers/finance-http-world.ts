/* A real school for finance tests that need BOTH the real database and the real Express app (R3.2).

   Everything the real middleware reads is real data, nothing is mocked:
     public schema   School (subdomain -> tenant), FeatureDefinition + Plan + PlanEntitlement + Subscription (the payroll feature switch)
     tenant schema   Membership + SchoolRole + SchoolRolePermission (who may do what), chart of accounts, finance period, staff, pay profiles, components
     the app         src/app.ts, the exact Express app the server runs: request context, auth, tenant resolution by Host header, validation, RBAC,
                     feature gate, controllers, error handler. Started on an ephemeral port; requests are real HTTP over a socket.
   The ONLY substitute is the salary-transfer provider (money out), replaced by a deterministic FakeTransferProvider: a test must never call a real bank.
   Everything stays inside one disposable schema (test_school_*) and a handful of public rows that are removed in cleanup(). */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { asValue } from "awilix";
import { createTestSchool, TestSchool } from "./test-database";
import type { ITransferProvider, CreateRecipientParams, InitiateTransferParams, TransferResult } from "../../src/infrastructure/payments/interfaces/transfer.provider.interface";
import { PaymentProviderError } from "../../src/infrastructure/payments/interfaces/payment.provider.interface";

/* ───────────────────────── the deterministic provider ───────────────────────── */
export type InitiateScript = (p: InitiateTransferParams) => TransferResult | Promise<TransferResult>;
export class FakeTransferProvider implements ITransferProvider {
    enabled = true;
    recipients: CreateRecipientParams[] = [];
    initiated: InitiateTransferParams[] = [];
    verified: string[] = [];
    /** What initiateTransfer answers; default: accepted and moving. Throw a PaymentProviderError to script a refusal / timeout / duplicate. */
    onInitiate: InitiateScript = p => ({ state: "pending", reference: p.reference, transferCode: `TRF_${p.reference.slice(-6)}` });
    onVerify: (reference: string) => TransferResult = reference => ({ state: "not_found", reference });
    onRecipient: (p: CreateRecipientParams) => { recipientCode: string } = () => ({ recipientCode: `RCP_${randomBytes(4).toString("hex")}` });
    isEnabled() { return this.enabled; }
    async createRecipient(p: CreateRecipientParams) { this.recipients.push(p); return this.onRecipient(p); }
    async initiateTransfer(p: InitiateTransferParams) { this.initiated.push(p); return this.onInitiate(p); }
    async verifyTransfer(reference: string) { this.verified.push(reference); return this.onVerify(reference); }
    reset() { this.enabled = true; this.recipients = []; this.initiated = []; this.verified = []; this.onInitiate = p => ({ state: "pending", reference: p.reference, transferCode: `TRF_${p.reference.slice(-6)}` }); this.onVerify = reference => ({ state: "not_found", reference }); }
}
export { PaymentProviderError };

/* ───────────────────────── the world ───────────────────────── */
export interface Persona { label: string; userId: string; membershipId: string; staffId: string; token: string }
export interface HttpResult { status: number; body: any; headers: http.IncomingHttpHeaders; raw: string }
export interface FinanceWorld {
    school: TestSchool; schoolId: string; subdomain: string; schemaName: string;
    provider: FakeTransferProvider;
    accounts: { cash: string; bank: string; salariesPayable: string; taxPayable: string; pensionPayable: string; generalLiability: string; loansReceivable: string; salariesExpense: string; pensionExpense: string };
    period: { year: number; month: number; today: string };
    /** A staff member with an active pay profile (bank details included), ready for a run. */
    addPaidStaff(opts: { first: string; basicKobo: bigint; bank?: boolean }): Promise<{ staffId: string; profileId: string }>;
    addPersona(opts: { label: string; permissions?: Array<string | { key: string; scope: "ALL" | "OWN" }>; grantsAll?: boolean; staffId?: string }): Promise<Persona>;
    setSetting(key: string, value: boolean | number | string): Promise<void>;
    /** Real HTTP to the real app, as this school (Host header) unless `host` says otherwise. */
    request(method: string, path: string, o?: { token?: string; body?: unknown; host?: string; headers?: Record<string, string>; rawBody?: string }): Promise<HttpResult>;
    /** Run something inside this school's tenant context (what getTenantClient() needs). */
    run<T>(fn: () => Promise<T>): Promise<T>;
    resolve<T = any>(name: string): T;
    db(): any;
    /** Make the payroll feature unavailable / available again for this school (real PlanEntitlement row) and drop the cached decision. */
    setPayrollFeature(on: boolean): Promise<void>;
    /** A second school (own schema, own public rows, payroll feature on) with its own admin, for tenant-isolation tests. */
    addSchool(): Promise<{ schoolId: string; subdomain: string; admin: Persona; cleanup(): Promise<void> }>;
    cleanup(): Promise<void>;
}

export async function buildFinanceWorld(): Promise<FinanceWorld> {
    const pgc = await import("../../src/infrastructure/database/prisma/prisma.client");
    const { container, initContainer } = await import("../../src/container");
    const { TokenService } = await import("../../src/shared/services/token.service");
    const dates = await import("../../src/modules/ledger/domain/ledger.dates");
    initContainer();

    const provider = new FakeTransferProvider();
    container.register({ transferProvider: asValue(provider) });      // before any use case that needs it is first resolved

    const school = await createTestSchool();
    const subdomain = `fin-${randomBytes(4).toString("hex")}`;
    const prisma = pgc.prisma as any;
    await prisma.school.create({ data: { id: school.schoolId, name: "Finance Test School", subdomain, email: `${subdomain}@school.test`, schemaName: school.schemaName, schemaProvisionedAt: new Date(), isActive: true, status: "active" } });
    await prisma.featureDefinition.upsert({ where: { key: "modules.payroll" }, update: {}, create: { key: "modules.payroll", kind: "BOOLEAN", module: "finance", name: "Payroll and payslips", isActive: true } });
    const plan = await prisma.plan.create({ data: { name: `fin-plan-${randomBytes(4).toString("hex")}` } });
    await prisma.planEntitlement.create({ data: { planId: plan.id, featureKey: "modules.payroll", boolValue: true } });
    await prisma.subscription.create({ data: { schoolId: school.schoolId, planId: plan.id, status: "active", currentPeriodStart: new Date(Date.now() - 86_400_000), currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000) } });

    const { default: app } = await import("../../src/app");
    const server = http.createServer(app);
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    const tokens = new TokenService();
    const encrypt = (s: string): string => container.resolve<any>("encryptionService").encrypt(s);
    const today = dates.todayInFinanceZone(new Date());
    const [year, month] = today.split("-").map(Number);

    // Books: the accounts the posting rules resolve by system key, one general liability, and an OPEN period for the current month
    const accounts = await school.run(async () => {
        const d: any = pgc.getTenantClient();
        const mk = async (code: string, name: string, type: string, subtype: string, systemKey: string | null, isMoneyAccount = false) =>
            (await d.ledgerAccount.create({ data: { code, name, type, subtype, systemKey, isMoneyAccount } })).id as string;
        const a = {
            cash: await mk("1000", "Cash", "ASSET", "CASH", null, true), bank: await mk("1010", "Bank", "ASSET", "BANK", null, true),
            loansReceivable: await mk("1110", "Staff loans receivable", "ASSET", "RECEIVABLE", "STAFF_LOANS_RECEIVABLE"),
            salariesPayable: await mk("2100", "Salaries payable", "LIABILITY", "PAYROLL_LIABILITY", "SALARIES_PAYABLE"),
            taxPayable: await mk("2110", "Staff tax payable", "LIABILITY", "TAX_LIABILITY", "TAX_PAYABLE"),
            pensionPayable: await mk("2120", "Pension payable", "LIABILITY", "PAYROLL_LIABILITY", "PENSION_PAYABLE"),
            generalLiability: await mk("2900", "Union dues payable", "LIABILITY", "GENERAL", null),
            salariesExpense: await mk("5000", "Salaries expense", "EXPENSE", "PAYROLL", "SALARIES_EXPENSE"),
            pensionExpense: await mk("5010", "Employer pension expense", "EXPENSE", "PAYROLL", "EMPLOYER_PENSION_EXPENSE"),
        };
        await d.financePeriod.create({ data: { name: `${year}-${String(month).padStart(2, "0")}`, startDate: new Date(Date.UTC(year, month - 1, 1)), endDate: new Date(Date.UTC(year, month, 0)) } });
        return a;
    });

    const lateDrops: TestSchool[] = [];
    const run = <T>(fn: () => Promise<T>) => school.run(fn);
    const db = () => pgc.getTenantClient() as any;

    // The app has a real per-IP global rate limit (100 requests / 15 min). Production code is left alone: each ~80 requests the test client uses the next
    // loopback source address (127.0.0.2, .3, ...), i.e. a "different client". Everything is still real HTTP to the real app.
    let sent = 0;
    const request: FinanceWorld["request"] = (method, path, o = {}) => new Promise((resolve, reject) => {
        const localAddress = `127.0.0.${2 + Math.floor(sent++ / 80)}`;
        const payload = o.rawBody ?? (o.body === undefined ? undefined : JSON.stringify(o.body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
        const req = http.request({
            host: "127.0.0.1", localAddress, port, method, path: `/api/v1${path}`,
            headers: { host: o.host ?? `${subdomain}.localhost`, ...(payload !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
        }, res => {
            let raw = ""; res.on("data", c => (raw += c));
            res.on("end", () => { let body: any = null; try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; } resolve({ status: res.statusCode ?? 0, body, headers: res.headers, raw }); });
        });
        req.on("error", reject);
        if (payload !== undefined) req.write(payload);
        req.end();
    });

    const world: FinanceWorld = {
        school, schoolId: school.schoolId, subdomain, schemaName: school.schemaName, provider, accounts, period: { year, month, today },
        async addPaidStaff({ first, basicKobo, bank = true }) {
            return run(async () => {
                const d = db();
                const staff = await d.staff.create({ data: { firstName: first, lastName: "Staff", designation: "Teacher" } });
                const profile = await d.staffPayProfile.create({ data: {
                    staffId: staff.id, effectiveFrom: new Date(Date.UTC(year - 1, 0, 1)), basicSalaryKobo: basicKobo, createdById: "seed",
                    ...(bank ? { bankCode: "058", bankName: "Test Bank", accountName: `${first} Staff`, accountNumberEncrypted: encrypt("0123456789"), accountNumberLast4: "6789" } : {}),
                } });
                return { staffId: staff.id as string, profileId: profile.id as string };
            });
        },
        async addPersona({ label, permissions = [], grantsAll = false, staffId }) {
            return run(async () => {
                const d = db();
                const sid = staffId ?? (await d.staff.create({ data: { firstName: label, lastName: "Persona" } })).id;
                const role = await d.schoolRole.create({ data: { name: `role-${label}-${randomBytes(3).toString("hex")}`, kind: "CUSTOM", persona: "STAFF", grantsAll } });
                for (const p of permissions) {
                    const k = typeof p === "string" ? { key: p, scope: "ALL" as const } : p;
                    await d.schoolRolePermission.create({ data: { roleId: role.id, permissionKey: k.key, scope: k.scope } });
                }
                const userId = randomUUID();
                const m = await d.membership.create({ data: { userId, persona: "STAFF", personaEntityId: sid } });
                await d.membershipRole.create({ data: { membershipId: m.id, roleId: role.id } });
                const token = tokens.generateAccessToken({ sub: userId, tid: school.schoolId, mid: m.id, mcp: false });
                return { label, userId, membershipId: m.id as string, staffId: sid as string, token };
            });
        },
        async setSetting(key, value) { await run(() => container.resolve<any>("financeSettingsRepository").set(key, value, "test-setup")); },
        request, run, db,
        resolve: <T,>(name: string) => container.resolve<T>(name),
        async setPayrollFeature(on) {
            await prisma.planEntitlement.updateMany({ where: { plan: { subscriptions: { some: { schoolId: school.schoolId } } }, featureKey: "modules.payroll" }, data: { boolValue: on } });
            container.resolve<any>("entitlementsService").invalidate(school.schoolId);
        },
        async addSchool() {
            const other = await createTestSchool();
            const sub = `fin-${randomBytes(4).toString("hex")}`;
            await prisma.school.create({ data: { id: other.schoolId, name: "Other School", subdomain: sub, email: `${sub}@school.test`, schemaName: other.schemaName, schemaProvisionedAt: new Date(), isActive: true, status: "active" } });
            const p2 = await prisma.plan.create({ data: { name: `fin-plan-${randomBytes(4).toString("hex")}` } });
            await prisma.planEntitlement.create({ data: { planId: p2.id, featureKey: "modules.payroll", boolValue: true } });
            await prisma.subscription.create({ data: { schoolId: other.schoolId, planId: p2.id, status: "active", currentPeriodStart: new Date(Date.now() - 86_400_000), currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000) } });
            const admin = await other.run(async () => {
                const d = db();
                const staff = await d.staff.create({ data: { firstName: "Other", lastName: "Admin" } });
                const role = await d.schoolRole.create({ data: { name: `admin-${randomBytes(3).toString("hex")}`, kind: "CUSTOM", persona: "STAFF", grantsAll: true } });
                const userId = randomUUID();
                const m = await d.membership.create({ data: { userId, persona: "STAFF", personaEntityId: staff.id } });
                await d.membershipRole.create({ data: { membershipId: m.id, roleId: role.id } });
                return { label: "other-admin", userId, membershipId: m.id as string, staffId: staff.id as string, token: tokens.generateAccessToken({ sub: userId, tid: other.schoolId, mid: m.id, mcp: false }) };
            });
            return { schoolId: other.schoolId, subdomain: sub, admin, async cleanup() {
                await prisma.subscription.deleteMany({ where: { schoolId: other.schoolId } }).catch(() => undefined);
                await prisma.planEntitlement.deleteMany({ where: { planId: p2.id } }).catch(() => undefined);
                await prisma.plan.deleteMany({ where: { id: p2.id } }).catch(() => undefined);
                await prisma.school.deleteMany({ where: { id: other.schoolId } }).catch(() => undefined);
                await other.run(async () => undefined);
                // NOT other.drop(): that closes the shared database pools the main school still needs. The schema is dropped with the others at the very end.
                lateDrops.push(other);
            } };
        },
        async cleanup() {
            await new Promise<void>(r => server.close(() => r()));
            await prisma.subscription.deleteMany({ where: { schoolId: school.schoolId } }).catch(() => undefined);
            await prisma.planEntitlement.deleteMany({ where: { plan: { id: plan.id } } }).catch(() => undefined);
            await prisma.plan.deleteMany({ where: { id: plan.id } }).catch(() => undefined);
            await prisma.auditLog?.deleteMany?.({ where: { schoolId: school.schoolId } }).catch(() => undefined);
            await prisma.school.deleteMany({ where: { id: school.schoolId } }).catch(() => undefined);
            const { jobResources } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
            await jobResources.closeAll({ force: false, perCloseTimeoutMs: 3000 });
            (await import("../../src/infrastructure/jobs/connection")).redisConnection.disconnect();
            for (const o of lateDrops) await o.drop().catch(() => undefined);
            await school.drop();      // also disconnects Prisma
        },
    };
    return world;
}
