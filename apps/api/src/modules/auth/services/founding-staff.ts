import type { TenantTransactionClient } from "../../../infrastructure/database/prisma/tenant.context";
import { EMPLOYEE_ID_SEQUENCE, formatEmployeeId } from "../../staff/domain/staff.policy";

export interface FoundingStaffContact { firstName: string | null; lastName: string | null; email: string | null; phone: string | null }

/**
 * Creates the minimal Staff row for a founding administrator (no staff record existed): employee number from the NumberSequence, the Staff row, and
 * the StaffBranch link to the main branch. It uses ONLY the client it is given, so the caller decides the transaction: the legacy accept flow passes
 * its own short transaction, R4.1.2B's P3 passes the one tenant transaction that also holds the membership and audit rows, so a rollback undoes the
 * sequence increment too (no gaps, no ghost rows).
 */
export async function createFoundingStaffRecord(
    tx: TenantTransactionClient, userId: string, user: FoundingStaffContact | null, templateKey: string | null,
): Promise<{ id: string }> {
    const seq = await tx.numberSequence.upsert({
        where: { key_period: { key: EMPLOYEE_ID_SEQUENCE, period: "" } }, update: { nextValue: { increment: 1 } },
        create: { key: EMPLOYEE_ID_SEQUENCE, period: "", nextValue: 2 }, select: { nextValue: true },
    });
    const s = await tx.staff.create({
        data: {
            userId, employeeId: formatEmployeeId(seq.nextValue - 1),
            firstName: user?.firstName ?? "Staff", lastName: user?.lastName ?? "Member", email: user?.email, phone: user?.phone,
            isActive: true, category: templateKey === "teacher" ? "teaching" : "non_teaching",
        },
    });
    const main = await tx.branch.findFirst({ where: { isMain: true, deletedAt: null }, select: { id: true } });
    if (main) await tx.staffBranch.create({ data: { staffId: s.id, branchId: main.id, isPrimary: true } });
    return s;
}
