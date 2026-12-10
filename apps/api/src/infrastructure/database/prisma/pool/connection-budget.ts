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

/*
|--------------------------------------------------------------------------
| DEPLOYMENT-WIDE BUDGET (the gate)
| The deployment manifest (config/db-connection-budget.json) lists every kind of process that opens connections, how
| many run at once (including the extra replicas of a rolling deploy) and the per-process ceiling each is deployed
| with as DB_PROCESS_CONNECTION_BUDGET. Every process refuses to start above its own ceiling (pool.settings.ts), and
| production refuses to start without one (config/env.ts). This function checks that the CEILINGS, summed over every
| process that can run at the same time, fit inside what PostgreSQL can give. Because each process cannot exceed its
| ceiling, the sum cannot be exceeded at runtime either. What the app cannot know is how many replicas an operator
| actually starts: the manifest is the declared number and the gate fails when the declaration does not fit.
|--------------------------------------------------------------------------
*/
export interface ManifestGroup extends ProcessGroup {
    kind:             "api" | "worker" | "maintenance-script" | "migration-job";
    /** Extra replicas that run at the same time as the normal ones during a rolling deploy (old + new overlap). */
    rollingSurge:     number;
    /** The value this kind of process is deployed with as DB_PROCESS_CONNECTION_BUDGET. */
    processBudget:    number;
}
export interface DeploymentManifest {
    postgresMaxConnections: number;
    /** Connections kept back from the application: every part must be declared so an admin task cannot eat the headroom. */
    reserved: { superuser: number; backupAndRestore: number; adminSessions: number; monitoring: number };
    groups:   ManifestGroup[];
}
export interface DeploymentBudgetReport {
    ok:        boolean;
    errors:    string[];
    available: number;
    reserved:  number;
    /** Sum over groups of (replicas + rollingSurge) x processBudget. */
    committed: number;
    headroom:  number;
    groups:    Array<{ name: string; kind: string; concurrent: number; configuredWorstCase: number; processBudget: number; committed: number }>;
}

export function evaluateDeploymentBudget(m: DeploymentManifest): DeploymentBudgetReport {
    const errors: string[] = [];
    const reserved = Object.values(m.reserved).reduce((a, b) => a + b, 0);
    for (const key of ["superuser", "backupAndRestore", "adminSessions", "monitoring"] as const) {
        if (!Number.isInteger(m.reserved?.[key]) || m.reserved[key] < 1) errors.push(`reserved.${key} must be declared as a whole number of at least 1 (backup, restore and admin sessions must be represented).`);
    }
    const names = new Set<string>();
    const groups = m.groups.map(g => {
        if (names.has(g.name)) errors.push(`group "${g.name}" is listed twice`);
        names.add(g.name);
        for (const f of ["replicas", "rollingSurge"] as const) if (!Number.isInteger(g[f]) || g[f] < 0) errors.push(`${g.name}.${f} must be a whole number, 0 or more`);
        if (!Number.isInteger(g.processBudget) || g.processBudget < 1) errors.push(`${g.name}.processBudget must be a whole number of at least 1 (it is the value deployed as DB_PROCESS_CONNECTION_BUDGET)`);
        const configuredWorstCase = processWorstCase(g);
        if (configuredWorstCase > g.processBudget) errors.push(`${g.name}: configured pools allow ${configuredWorstCase} connections per process but its processBudget is ${g.processBudget}`);
        const concurrent = g.replicas + g.rollingSurge;
        return { name: g.name, kind: g.kind, concurrent, configuredWorstCase, processBudget: g.processBudget, committed: concurrent * g.processBudget };
    });
    const committed = groups.reduce((a, g) => a + g.committed, 0);
    const available = m.postgresMaxConnections - reserved;
    if (committed > available) errors.push(`committed ceilings total ${committed} (rolling-deploy overlap included) but only ${available} connections are available (${m.postgresMaxConnections} max_connections - ${reserved} reserved)`);
    return { ok: errors.length === 0, errors, available, reserved, committed, headroom: available - committed, groups };
}
