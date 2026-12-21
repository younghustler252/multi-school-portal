import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";

/*
| THE PAY-INPUTS LOCK (REM-040). One school-wide transaction-scoped advisory lock, `payinputs:<schoolId>`, that makes payroll approval atomic against everything that
| can change what a run is calculated from.
|
|   approve   EXCLUSIVE   payroll approval. While it holds the lock no input below can change, so what it validates is what it approves.
|   change    SHARED      every writer of an approval input: pay-profile changes, loan creation and cancellation, a run reversal (it restores loan repayments),
|                         pay-component value / accounts / activation, staff deactivation and reactivation. Writers do not wait for each other, only for an approval.
|
| Rules: take it as the FIRST statement of the writer's own transaction (so the lock is held until the change commits), and before any per-row lock
| (lockStaff). It is released at COMMIT or ROLLBACK. Nothing here can deadlock with approval: approval takes only this lock first, writers only this lock first.
*/
export type PayInputsLockMode = "change" | "approve";

export async function lockPayInputs(schoolId: string, mode: PayInputsLockMode): Promise<void> {
    const fn = mode === "approve" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
    // $executeRawUnsafe: the function returns void, which the adapter cannot read as a result row (R3.1)
    await getTenantClient().$executeRawUnsafe(`SELECT ${fn}(hashtextextended($1::text, 0))`, `payinputs:${schoolId}`);
}

export interface IPayInputsLock { lock(schoolId: string, mode: PayInputsLockMode): Promise<void> }
export class PayInputsLock implements IPayInputsLock { lock(schoolId: string, mode: PayInputsLockMode) { return lockPayInputs(schoolId, mode); } }
