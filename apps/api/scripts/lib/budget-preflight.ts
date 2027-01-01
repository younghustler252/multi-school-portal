/*
| Connection-budget preflight for the D15 diagnostic experiment (harness only, Issue #184).
|
| It does NOT replace or bypass `npm run check:db-budget`; that gate still reads the committed manifest and still runs in CI.
| This only answers a different question for a CANDIDATE pool configuration the experiment wants to try: "would the committed
| budget manifest still be satisfied if the api group used these pool settings?". The real manifest file is never modified; the
| candidate is applied to an in-memory copy and judged by the same `evaluateDeploymentBudget` the gate uses.
| A rejected candidate is recorded and the experiment arm is NOT run.
*/
import { evaluateDeploymentBudget, processWorstCase, type DeploymentManifest } from "../../src/infrastructure/database/prisma/pool/connection-budget";

export interface CandidatePools { publicPoolMax: number; maxTenantPools: number; tenantPoolMax: number }

export interface BudgetVerdict {
    accepted: boolean;
    candidate: CandidatePools;
    /** Connections one api process can hold with the candidate settings (public + tenant pools, harness extras excluded). */
    processWorstCase: number;
    processBudget: number | null;
    committed: number; available: number; headroom: number;
    errors: string[];
    /** What the committed manifest itself says (unmodified): the baseline the candidate is compared with. */
    committedManifestOk: boolean;
    live: { maxConnections: number; harnessAdminConnections: number; needed: number; reservedForSuperuser: number; fits: boolean } | null;
}

/** Reads the three pool sizes the way the runtime does (env names from pool.settings) and falls back to the runtime defaults. */
export function candidateFromEnv(env: Record<string, string | undefined>, defaults: CandidatePools): CandidatePools {
    const n = (key: string, d: number) => (env[key] === undefined || env[key] === "" ? d : Number(env[key]));
    return { publicPoolMax: n("DB_PUBLIC_POOL_MAX", defaults.publicPoolMax), maxTenantPools: n("DB_TENANT_POOL_MAX_TENANTS", defaults.maxTenantPools), tenantPoolMax: n("DB_TENANT_POOL_CONNECTIONS", defaults.tenantPoolMax) };
}

export function evaluateCandidateBudget(
    manifest: DeploymentManifest, candidate: CandidatePools,
    opts: { liveMaxConnections?: number; harnessAdminConnections?: number } = {},
): BudgetVerdict {
    const base = evaluateDeploymentBudget(manifest);
    const copy: DeploymentManifest = JSON.parse(JSON.stringify(manifest));
    const api = copy.groups.find(g => g.kind === "api");
    const errors: string[] = [];
    for (const [k, v] of Object.entries(candidate)) if (!Number.isInteger(v) || v < 1) errors.push(`candidate ${k} must be a whole number of at least 1 (got ${v})`);
    if (!api) errors.push("the manifest has no api group");
    if (api && errors.length === 0) { api.publicPoolMax = candidate.publicPoolMax; api.maxTenantPools = candidate.maxTenantPools; api.tenantPoolMax = candidate.tenantPoolMax; }
    const rep = api && errors.length === 0 ? evaluateDeploymentBudget(copy) : null;
    if (rep) errors.push(...rep.errors);
    const worst = errors.length === 0 || api ? processWorstCase({ ...candidate, extraConnections: api?.extraConnections ?? 0 }) : 0;

    let live: BudgetVerdict["live"] = null;
    if (opts.liveMaxConnections !== undefined) {
        const admin = opts.harnessAdminConnections ?? 2;
        const needed = worst + admin;
        const reservedForSuperuser = manifest.reserved.superuser;
        live = { maxConnections: opts.liveMaxConnections, harnessAdminConnections: admin, needed, reservedForSuperuser, fits: needed <= opts.liveMaxConnections - reservedForSuperuser };
        if (!live.fits) errors.push(`this one harness process could hold ${needed} connections (pools ${worst} + admin ${admin}) but the disposable database allows ${opts.liveMaxConnections} (superuser reserve ${reservedForSuperuser})`);
    }
    return {
        accepted: errors.length === 0, candidate, processWorstCase: worst, processBudget: api?.processBudget ?? null,
        committed: rep?.committed ?? base.committed, available: rep?.available ?? base.available, headroom: rep?.headroom ?? base.headroom,
        errors, committedManifestOk: base.ok, live,
    };
}
