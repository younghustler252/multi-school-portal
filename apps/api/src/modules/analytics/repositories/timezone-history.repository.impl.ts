import type { PrismaClient } from "../../../generated/public/client";
import { ITimezoneHistoryRepository, RecordTimezoneChange, TimezoneHistoryRow } from "./timezone-history.repository";

/* Reads and writes SchoolTimezoneHistory in the PUBLIC schema (platform data keyed by school id; no tenant context needed). */
export class TimezoneHistoryRepositoryImpl implements ITimezoneHistoryRepository {
    private readonly prisma: PrismaClient;
    constructor(d: { prismaClient: PrismaClient }) { this.prisma = d.prismaClient; }

    async list(schoolId: string): Promise<TimezoneHistoryRow[]> {
        const rows = await this.prisma.schoolTimezoneHistory.findMany({ where: { schoolId }, orderBy: { effectiveFrom: "asc" }, select: { timezone: true, effectiveFrom: true, effectiveTo: true } });
        return rows;
    }

    currentZone(schoolId: string) {
        return this.prisma.school.findUnique({ where: { id: schoolId }, select: { timezone: true, createdAt: true } });
    }

    async recordChange(i: RecordTimezoneChange): Promise<void> {
        if (i.previousZone === i.newZone) return;
        await this.prisma.$transaction(async tx => {
            const open = await tx.schoolTimezoneHistory.findFirst({ where: { schoolId: i.schoolId, effectiveTo: null }, orderBy: { effectiveFrom: "desc" } });
            if (open && open.timezone === i.newZone) return;                       // already recorded (a retry)
            if (open) await tx.schoolTimezoneHistory.update({ where: { id: open.id }, data: { effectiveTo: i.at } });
            else await tx.schoolTimezoneHistory.create({ data: { schoolId: i.schoolId, timezone: i.previousZone, effectiveFrom: i.schoolCreatedAt, effectiveTo: i.at } });
            await tx.schoolTimezoneHistory.create({ data: { schoolId: i.schoolId, timezone: i.newZone, effectiveFrom: i.at, effectiveTo: null, changedById: i.changedById } });
        });
    }
}
