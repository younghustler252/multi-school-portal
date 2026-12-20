import type { TenantCandidate, TenantPopulationSource } from "./tenant-aggregation.ports";

/*
| The candidate population, read from the PLATFORM (public) School table only.
| Default population "A" (design 6.2 / D6): non-deleted schools whose status is `active` or `suspended`.
| A school is `provisioned` when BOTH schemaName and schemaProvisionedAt are set (the rule used by the lifecycle and
| impersonation code). Nothing from a request ever reaches this query: there are no parameters.
*/
export type PopulationStatus = "active" | "suspended";
export const DEFAULT_POPULATION_STATUSES: readonly PopulationStatus[] = ["active", "suspended"];

interface SchoolRow { id: string; schemaName: string | null; schemaProvisionedAt: Date | null }
/** The one Prisma delegate method used; narrow so the source can be tested with a fake. */
export interface SchoolPopulationDb {
    school: { findMany(args: {
        where: { deletedAt: null; status: { in: PopulationStatus[] }; id?: { in: string[] } };
        select: { id: true; schemaName: true; schemaProvisionedAt: true };
        orderBy?: { id: "asc" };
    }): Promise<SchoolRow[]> };
}

const toCandidate = (r: SchoolRow): TenantCandidate => ({
    id: r.id, schemaName: r.schemaName, provisioned: r.schemaName !== null && r.schemaProvisionedAt !== null,
});

export class PrismaTenantPopulationSource implements TenantPopulationSource {
    private readonly statuses: PopulationStatus[];
    constructor(private readonly db: SchoolPopulationDb, statuses: readonly PopulationStatus[] = DEFAULT_POPULATION_STATUSES) {
        this.statuses = [...statuses];
    }

    async listCandidates(): Promise<TenantCandidate[]> {
        const rows = await this.db.school.findMany({
            where: { deletedAt: null, status: { in: this.statuses } },
            select: { id: true, schemaName: true, schemaProvisionedAt: true },
            orderBy: { id: "asc" },
        });
        return rows.map(toCandidate);
    }

    async stillUnchanged(candidates: readonly TenantCandidate[]): Promise<ReadonlySet<string>> {
        if (candidates.length === 0) return new Set();
        const rows = await this.db.school.findMany({
            where: { deletedAt: null, status: { in: this.statuses }, id: { in: candidates.map(c => c.id) } },
            select: { id: true, schemaName: true, schemaProvisionedAt: true },
        });
        const now = new Map(rows.map(r => [r.id, toCandidate(r)] as const));
        return new Set(candidates.filter(c => {
            const current = now.get(c.id);
            return !!current && current.provisioned && current.schemaName === c.schemaName;
        }).map(c => c.id));
    }
}
