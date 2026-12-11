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

/** The process kinds this deployment runs. The gate requires each exactly once: a kind missing from the manifest would be counted as zero connections. */
export const REQUIRED_PROCESS_KINDS = ["api", "worker", "maintenance-script", "migration-job"] as const;
const RESERVED_PARTS = ["superuser", "backupAndRestore", "adminSessions", "monitoring"] as const;
const isInt = (v: unknown, min: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;

/**
 * Fails closed: the manifest is data from a JSON file, so every number is checked to be a whole number in a valid range before it
 * is used. A negative, fractional, missing or non-numeric value is an error (never silently counted as a smaller or zero number),
 * and a manifest with errors is never `ok`, whatever the arithmetic would have said.
 */
export function evaluateDeploymentBudget(m: DeploymentManifest): DeploymentBudgetReport {
    const errors: string[] = [];
    const empty = (): DeploymentBudgetReport => ({ ok: false, errors, available: 0, reserved: 0, committed: 0, headroom: 0, groups: [] });
    if (!m || typeof m !== "object" || Array.isArray(m)) { errors.push("the manifest must be a JSON object"); return empty(); }

    let valid = true;
    if (!isInt(m.postgresMaxConnections, 1)) { errors.push("postgresMaxConnections must be a whole number of at least 1"); valid = false; }
    let reserved = 0;
    if (!m.reserved || typeof m.reserved !== "object") { errors.push("reserved must be an object declaring superuser, backupAndRestore, adminSessions and monitoring"); valid = false; }
    else {
        for (const key of RESERVED_PARTS) {
            const v = (m.reserved as Record<string, unknown>)[key];
            if (!isInt(v, 1)) { errors.push(`reserved.${key} must be declared as a whole number of at least 1 (backup, restore and admin sessions must be represented).`); valid = false; }
            else reserved += v;
        }
        for (const key of Object.keys(m.reserved)) if (!(RESERVED_PARTS as readonly string[]).includes(key)) errors.push(`reserved.${key} is not a known reserve part (${RESERVED_PARTS.join(", ")})`);
    }
    if (!Array.isArray(m.groups)) { errors.push("groups must be a list of process groups"); return { ...empty(), reserved }; }

    const names = new Set<string>();
    const kindCount = new Map<string, number>();
    const groups: DeploymentBudgetReport["groups"] = [];
    for (const [index, g] of m.groups.entries()) {
        const label = g && typeof g.name === "string" && g.name ? g.name : `groups[${index}]`;
        if (!g || typeof g !== "object") { errors.push(`${label} must be an object`); continue; }
        if (typeof g.name !== "string" || !g.name) errors.push(`${label}.name must be a non-empty text`);
        else if (names.has(g.name)) errors.push(`group "${g.name}" is listed twice`);
        else names.add(g.name);
        const kindOk = (REQUIRED_PROCESS_KINDS as readonly string[]).includes(g.kind);
        if (!kindOk) errors.push(`${label}.kind must be one of ${REQUIRED_PROCESS_KINDS.join(", ")} (got ${JSON.stringify(g.kind)})`);
        else kindCount.set(g.kind, (kindCount.get(g.kind) ?? 0) + 1);

        const poolKind = g.kind === "api" || g.kind === "worker";
        const checks: Array<[string, unknown, number, string]> = [
            ["replicas", g.replicas, 1, "a whole number of at least 1 (a process kind that runs nowhere must be removed from the deployment, not set to 0)"],
            ["rollingSurge", g.rollingSurge, 0, "a whole number, 0 or more"],
            ["publicPoolMax", g.publicPoolMax, 1, "a whole number of at least 1"],
            ["maxTenantPools", g.maxTenantPools, poolKind ? 1 : 0, `a whole number of at least ${poolKind ? 1 : 0}`],
            ["tenantPoolMax", g.tenantPoolMax, 1, "a whole number of at least 1"],
            ["extraConnections", g.extraConnections, 0, "a whole number, 0 or more (a negative value would hide real connections)"],
            ["processBudget", g.processBudget, 1, "a whole number of at least 1 (it is the value deployed as DB_PROCESS_CONNECTION_BUDGET)"],
        ];
        let groupValid = kindOk;
        for (const [field, value, min, rule] of checks) if (!isInt(value, min)) { errors.push(`${label}.${field} must be ${rule}`); groupValid = false; }
        if (!groupValid) continue;                                    // never do arithmetic on a group that failed validation

        const configuredWorstCase = processWorstCase(g);
        if (configuredWorstCase > g.processBudget) errors.push(`${label}: configured pools allow ${configuredWorstCase} connections per process but its processBudget is ${g.processBudget}`);
        const concurrent = g.replicas + g.rollingSurge;
        groups.push({ name: g.name, kind: g.kind, concurrent, configuredWorstCase, processBudget: g.processBudget, committed: concurrent * g.processBudget });
    }
    for (const kind of REQUIRED_PROCESS_KINDS) {
        const n = kindCount.get(kind) ?? 0;
        if (n === 0) errors.push(`no "${kind}" group: every process kind that opens connections must be declared, or it is counted as zero`);
        else if (n > 1) errors.push(`the "${kind}" kind is listed ${n} times; declare it once and use replicas for scale`);
    }

    const committed = groups.reduce((a, g) => a + g.committed, 0);
    const available = valid ? m.postgresMaxConnections - reserved : 0;
    if (valid && available < 1) errors.push(`the reserve (${reserved}) leaves no connections for the application (max_connections ${m.postgresMaxConnections})`);
    else if (valid && committed > available) errors.push(`committed ceilings total ${committed} (rolling-deploy overlap included) but only ${available} connections are available (${m.postgresMaxConnections} max_connections - ${reserved} reserved)`);
    return { ok: errors.length === 0, errors, available, reserved, committed, headroom: available - committed, groups };
}

/**
 * The extra connections a process must DECLARE (DB_EXTRA_CONNECTIONS) so its budget counts the plain pools it opens outside the
 * managed ones. Checked at worker start-up whenever a process budget is set, so raising DB_PROVISION_POOL_MAX cannot silently
 * outgrow the budget.
 */
export function requiredExtraConnections(parts: { jobConcurrency: number; poolMaxPerJob: number }): number {
    return parts.jobConcurrency * parts.poolMaxPerJob;
}
export function assertExtraConnectionsDeclared(opts: { budgetConfigured: boolean; declared: number; required: number; what: string }): void {
    if (opts.budgetConfigured && opts.declared < opts.required) {
        throw new Error(`DB_EXTRA_CONNECTIONS is ${opts.declared} but ${opts.what} can hold ${opts.required} connections outside the managed pools. Raise DB_EXTRA_CONNECTIONS to at least ${opts.required} so DB_PROCESS_CONNECTION_BUDGET counts them.`);
    }
}
