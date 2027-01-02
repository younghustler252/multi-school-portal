import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { dayString } from "../../ledger/domain/ledger.dates";
import { CollectionGroup, CollectionTotals, OpenInvoiceRow, ReportFilters, StatementSource } from "../domain/report.entity";
import { IFeeReportRepository } from "./fee-report.repository";

const WITH_PEOPLE = { student: { select: { firstName: true, lastName: true, admissionNumber: true } }, class: { select: { name: true } } };
const fullName = (s: { firstName: string; lastName: string }) => `${s.firstName} ${s.lastName}`;

/* The lines of each collection view, over the CTEs `p` (the payments) and `credit` (what each payment kept as credit). */
const simple = (key: string, label: string, join = "") => `SELECT ${key} AS key, ${label} AS label, COUNT(*) AS count, SUM(p."amountKobo") AS kobo FROM p ${join} GROUP BY 1, 2`;
const LINES_SQL: Record<CollectionGroup, string> = {
    method: simple("p.method", "p.method"),
    day:    simple(`to_char(p."paidAt", 'YYYY-MM-DD')`, `to_char(p."paidAt", 'YYYY-MM-DD')`),
    month:  simple(`to_char(p."paidAt", 'YYYY-MM')`, `to_char(p."paidAt", 'YYYY-MM')`),
    branch: simple(`COALESCE(p."branchId", 'none')`, `COALESCE(b.name, p."branchId", 'No campus')`, `LEFT JOIN "Branch" b ON b.id = p."branchId"`),
    // by the invoice's class; a payment counts once per class however many invoices it paid there
    class: `SELECT COALESCE(i."classId", 'none') AS key, COALESCE(MIN(c.name), 'No class') AS label, COUNT(DISTINCT a."paymentId") AS count, SUM(a."amountKobo") AS kobo
              FROM "PaymentAllocation" a JOIN p ON p.id = a."paymentId" JOIN "FeeInvoice" i ON i.id = a."invoiceId" LEFT JOIN "Class" c ON c.id = i."classId"
             WHERE a."reversedAt" IS NULL GROUP BY 1
            UNION ALL
            SELECT 'credit', 'Kept as credit', COUNT(*), SUM(kobo) FROM credit WHERE kobo > 0 HAVING COUNT(*) > 0`,
};

/* Not a table repository (it reads many tables), so it does not extend the base class. It uses the tenant client. */
export class FeeReportRepositoryImpl implements IFeeReportRepository {
    private get db() { return getTenantClient(); }

    async openInvoices(f: ReportFilters): Promise<OpenInvoiceRow[]> {
        const rows = await this.db.feeInvoice.findMany({
            where: {
                status: { in: ["unpaid", "partial"] }, balanceKobo: { gt: 0n },
                ...(f.branchId && { branchId: f.branchId }), ...(f.classId && { classId: f.classId }), ...(f.termId && { termId: f.termId }),
                ...(f.studentIds && { studentId: { in: f.studentIds } }),
                ...(f.page?.after && { id: { gt: f.page.after } }),
            },
            ...(f.page && { orderBy: { id: "asc" as const }, take: f.page.take }),
            select: { id: true, invoiceNumber: true, studentId: true, classId: true, branchId: true, termId: true, issueDate: true, dueDate: true, totalKobo: true, balanceKobo: true, paidKobo: true, ...WITH_PEOPLE, instalmentPlan: { select: { status: true, lines: { orderBy: { lineNumber: "asc" }, select: { dueDate: true, amountKobo: true } } } } },
        });
        return rows.map(r => ({
            id: r.id, invoiceNumber: r.invoiceNumber, studentId: r.studentId, studentName: fullName(r.student), admissionNumber: r.student.admissionNumber,
            classId: r.classId, className: r.class?.name ?? null, branchId: r.branchId, termId: r.termId, issueDate: r.issueDate, dueDate: r.dueDate, totalKobo: r.totalKobo, balanceKobo: r.balanceKobo,
            paidKobo: r.paidKobo, plan: r.instalmentPlan?.status === "ACTIVE" ? r.instalmentPlan.lines : undefined,
        }));
    }

    /* One statement, so the lines and the totals come from the same snapshot. Every caller value is a parameter; the grouping SQL is fixed text. */
    async collectionTotals(from: string, to: string, groupBy: CollectionGroup, branchId?: string): Promise<CollectionTotals> {
        const rows = await this.db.$queryRawUnsafe<{ key: string | null; label: string; count: number; kobo: string; payments: number; total: string; credit: string }[]>(
            `WITH p AS (
                 SELECT id, method::text AS method, "amountKobo", "paidAt", "branchId" FROM "Payment"
                  WHERE status = 'CONFIRMED' AND "paidAt" >= $1::date AND "paidAt" <= $2::date ${branchId ? 'AND "branchId" = $3' : ""}
             ), credit AS (
                 SELECT a."paymentId", SUM(a."amountKobo") AS kobo FROM "PaymentAllocation" a JOIN p ON p.id = a."paymentId"
                  WHERE a."reversedAt" IS NULL AND a."invoiceId" IS NULL GROUP BY a."paymentId"
             ), totals AS (
                 SELECT COUNT(*)::int AS payments, COALESCE(SUM(p."amountKobo"), 0)::text AS total, COALESCE(SUM(c.kobo), 0)::text AS credit
                   FROM p LEFT JOIN credit c ON c."paymentId" = p.id
             ), lines AS (${LINES_SQL[groupBy]})
             SELECT l.key, l.label, l.count::int AS count, l.kobo::text AS kobo, t.payments, t.total, t.credit
               FROM totals t LEFT JOIN lines l ON TRUE`,
            ...(branchId ? [from, to, branchId] : [from, to]));
        return {
            lines: rows.filter(r => r.key !== null).map(r => ({ key: r.key!, label: r.label, count: r.count, totalKobo: BigInt(r.kobo) })),
            payments: rows[0].payments, totalKobo: BigInt(rows[0].total), creditKobo: BigInt(rows[0].credit),
        };
    }

    async statementSource(studentId: string): Promise<StatementSource | null> {
        const student = await this.db.student.findUnique({ where: { id: studentId }, select: { id: true, firstName: true, lastName: true, admissionNumber: true } });
        if (!student) return null;
        const [invoices, adjustments, allocs, refunds, open, credit] = await Promise.all([
            this.db.feeInvoice.findMany({ where: { studentId }, select: { id: true, invoiceNumber: true, issueDate: true, subtotalKobo: true, discountKobo: true, status: true, createdAt: true } }),
            this.db.invoiceAdjustment.findMany({ where: { status: "APPROVED", invoice: { studentId } }, select: { id: true, invoiceId: true, type: true, amountKobo: true, decidedAt: true, reason: true, invoice: { select: { invoiceNumber: true } } } }),
            this.db.paymentAllocation.findMany({ where: { studentId, payment: { status: { in: ["CONFIRMED", "REVERSED"] } } }, select: { paymentId: true, amountKobo: true, payment: { select: { method: true, paidAt: true, createdAt: true, status: true, receipt: { select: { receiptNumber: true } } } } } }),
            this.db.refund.findMany({ where: { studentId, status: "PAID" }, select: { id: true, paymentId: true, amountKobo: true, paidAt: true, payment: { select: { receipt: { select: { receiptNumber: true } } } } } }),
            this.db.feeInvoice.aggregate({ where: { studentId, status: { in: ["unpaid", "partial"] } }, _sum: { balanceKobo: true } }),
            this.db.paymentAllocation.aggregate({ where: { studentId, invoiceId: null, reversedAt: null, payment: { status: "CONFIRMED" } }, _sum: { amountKobo: true } }),
        ]);

        // what each payment gave this student: the allocations that still exist plus what was paid back out of its credit
        const shares = new Map<string, StatementSource["payments"][number]>();
        for (const a of allocs) {
            const cur = shares.get(a.paymentId) ?? { paymentId: a.paymentId, receiptNumber: a.payment.receipt?.receiptNumber ?? null, method: a.payment.method, paidAt: a.payment.paidAt ?? a.payment.createdAt, status: a.payment.status, amountKobo: 0n };
            cur.amountKobo += a.amountKobo; shares.set(a.paymentId, cur);
        }
        for (const r of refunds) { const s = shares.get(r.paymentId); if (s) s.amountKobo += r.amountKobo; }

        return {
            student: { id: student.id, name: fullName(student), admissionNumber: student.admissionNumber },
            invoices, adjustments: adjustments.map(a => ({ id: a.id, invoiceId: a.invoiceId, invoiceNumber: a.invoice.invoiceNumber, type: a.type, amountKobo: a.amountKobo, decidedAt: a.decidedAt, reason: a.reason })),
            payments: [...shares.values()],
            refunds: refunds.map(r => ({ id: r.id, receiptNumber: r.payment.receipt?.receiptNumber ?? null, paidAt: r.paidAt, amountKobo: r.amountKobo })),
            openBalanceKobo: open._sum.balanceKobo ?? 0n, creditKobo: credit._sum.amountKobo ?? 0n,
        };
    }

    async childIdsOf(persona: "GUARDIAN" | "STUDENT", personaEntityId: string): Promise<string[]> {
        if (persona === "STUDENT") return [personaEntityId];
        return (await this.db.studentGuardian.findMany({ where: { guardianId: personaEntityId }, select: { studentId: true } })).map(r => r.studentId);
    }

    async invoiceForPayments(invoiceId: string) {
        return this.db.feeInvoice.findUnique({ where: { id: invoiceId }, select: { id: true, studentId: true, status: true } });
    }

    async invoicePayments(invoiceId: string) {
        const rows = await this.db.paymentAllocation.findMany({
            where: { invoiceId, reversedAt: null, payment: { status: "CONFIRMED" } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { amountKobo: true, createdAt: true, payment: { select: { id: true, method: true, status: true, reference: true, paidAt: true, createdAt: true, amountKobo: true, receipt: { select: { receiptNumber: true } } } } },
        });
        return rows.map(r => ({
            paymentId: r.payment.id, allocatedKobo: r.amountKobo, allocatedAt: r.createdAt, method: r.payment.method, status: r.payment.status, reference: r.payment.reference,
            paidAt: r.payment.paidAt, paymentCreatedAt: r.payment.createdAt, paymentTotalKobo: r.payment.amountKobo, receiptNumber: r.payment.receipt?.receiptNumber ?? null,
        }));
    }

    async familyInvoices(studentIds: string[], studentId?: string) {
        if (studentIds.length === 0) return [];
        const rows = await this.db.feeInvoice.findMany({
            where: { studentId: studentId ? studentId : { in: studentIds }, status: { notIn: ["draft", "void"] } },
            select: { id: true, invoiceNumber: true, studentId: true, status: true, type: true, issueDate: true, dueDate: true, totalKobo: true, paidKobo: true, balanceKobo: true, student: { select: { firstName: true, lastName: true } } },
            orderBy: [{ issueDate: "desc" }, { createdAt: "desc" }],
        });
        return rows.map(r => ({ ...r, studentName: fullName(r.student) }));
    }

    async familySummary(studentIds: string[]) {
        if (studentIds.length === 0) return [];
        const [students, invoices, credit] = await Promise.all([
            this.db.student.findMany({ where: { id: { in: studentIds } }, select: { id: true, firstName: true, lastName: true, admissionNumber: true } }),
            this.db.feeInvoice.findMany({ where: { studentId: { in: studentIds }, status: { in: ["unpaid", "partial"] }, balanceKobo: { gt: 0n } }, select: { studentId: true, balanceKobo: true, dueDate: true, issueDate: true, class: { select: { name: true } } } }),
            this.db.paymentAllocation.groupBy({ by: ["studentId"], where: { studentId: { in: studentIds }, invoiceId: null, reversedAt: null, payment: { status: "CONFIRMED" } }, _sum: { amountKobo: true } }),
        ]);
        const today = dayString(new Date());
        return students.map(s => {
            const mine = invoices.filter(i => i.studentId === s.id);
            return {
                studentId: s.id, studentName: fullName(s), admissionNumber: s.admissionNumber, className: mine.find(i => i.class)?.class?.name ?? null,
                owedKobo: mine.reduce((x, i) => x + i.balanceKobo, 0n),
                overdueInvoices: mine.filter(i => { const due = i.dueDate ?? i.issueDate; return due !== null && dayString(due) < today; }).length,
                creditKobo: credit.find(c => c.studentId === s.id)?._sum.amountKobo ?? 0n,
            };
        });
    }
}
