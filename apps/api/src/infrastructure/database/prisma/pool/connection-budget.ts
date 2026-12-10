/*
|--------------------------------------------------------------------------
| CONNECTION BUDGET
| Pure arithmetic, no I/O. Answers: "if every process hit its worst case at the same time, would PostgreSQL run
| out of connections?"
|
|   worst case of one process = public pool max + (max tenant pools x connections per tenant pool) + extras
|   total worst case          = sum over every kind of process of (replicas x worst case of one process)
|   available                 = PostgreSQL max_connections - connections kept back (superuser reserve, backups, admin sessions)
|
| The worst case is a CEILING, not a forecast: connections open only when there is work, and idle ones close
| after idleConnectionTimeoutMs. It is the number that cannot be exceeded, which is why it is the one to budget.
| Include EVERY kind of process that opens connections: API replicas, worker processes, migration jobs, and any
| scheduled script. Rolling deployments briefly run old and new replicas together, so count both.
|--------------------------------------------------------------------------
*/
export interface ProcessGroup {
    name:            string;
    /** How many of these run at the same time (during a rolling deploy, count old + new). */
    replicas:        number;
    publicPoolMax:   number;
    maxTenantPools:  number;
    tenantPoolMax:   number;
    /** Connections the process opens outside these pools (a script's own Pool or Client, for example). */
    extraConnections?: number;
}

export interface BudgetInput {
    /** SHOW max_connections */
    postgresMaxConnections: number;
    /** Connections deliberately kept back: superuser_reserved_connections, backups, monitoring, people with psql. */
    reservedConnections:    number;
    groups:                 ProcessGroup[];
}

export interface BudgetGroupResult { name: string; replicas: number; perProcessWorstCase: number; totalWorstCase: number }
export interface BudgetResult {
    groups:         BudgetGroupResult[];
    totalWorstCase: number;
    available:      number;
    headroom:       number;     // available - totalWorstCase; negative means the budget can be exceeded
    withinBudget:   boolean;
}

export const processWorstCase = (g: Pick<ProcessGroup, "publicPoolMax" | "maxTenantPools" | "tenantPoolMax" | "extraConnections">): number =>
    g.publicPoolMax + g.maxTenantPools * g.tenantPoolMax + (g.extraConnections ?? 0);

export function computeConnectionBudget(input: BudgetInput): BudgetResult {
    if (input.postgresMaxConnections < 1) throw new Error("postgresMaxConnections must be at least 1");
    if (input.reservedConnections < 0)    throw new Error("reservedConnections cannot be negative");
    const groups = input.groups.map(g => {
        if (!Number.isInteger(g.replicas) || g.replicas < 0) throw new Error(`replicas of "${g.name}" must be a whole number, 0 or more`);
        const perProcessWorstCase = processWorstCase(g);
        return { name: g.name, replicas: g.replicas, perProcessWorstCase, totalWorstCase: perProcessWorstCase * g.replicas };
    });
    const totalWorstCase = groups.reduce((sum, g) => sum + g.totalWorstCase, 0);
    const available      = input.postgresMaxConnections - input.reservedConnections;
    return { groups, totalWorstCase, available, headroom: available - totalWorstCase, withinBudget: totalWorstCase <= available };
}

/**
 * The largest maxTenantPools that keeps the whole deployment within budget, if the other numbers stay as they are.
 * Returns 0 when even zero tenant pools do not fit (the public pools and extras alone exceed the budget).
 * `processes` is how many processes will use the same setting; extras and the public pool are taken from `fixed`.
 */
export function maxTenantPoolsWithinBudget(args: {
    postgresMaxConnections: number; reservedConnections: number; tenantPoolMax: number;
    /** Everything else that is fixed: other groups' worst cases and this group's public pool/extras, summed over all replicas. */
    fixedConnections: number; processes: number;
}): number {
    const room = args.postgresMaxConnections - args.reservedConnections - args.fixedConnections;
    if (args.processes < 1 || args.tenantPoolMax < 1) throw new Error("processes and tenantPoolMax must be at least 1");
    return Math.max(0, Math.floor(room / (args.processes * args.tenantPoolMax)));
}
