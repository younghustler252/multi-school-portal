import { AppError } from "../../../shared/errors/domain.errors";
import type { TenantAggregationCoverage, UnreadableReason } from "./tenant-aggregation.types";

/** Thrown BY a tenant read runner when a school could not be read. The reason is the closed vocabulary; the cause stays server-side. */
export class TenantReadFailure extends Error {
    constructor(readonly reason: UnreadableReason, readonly cause?: unknown) {
        super(`tenant read failed: ${reason}`);
        this.name = "TenantReadFailure";
    }
}

/** Seconds a client should wait before trying again. A starting value; the platform route (S5) may pass its own. */
export const AGGREGATION_RETRY_AFTER_SECONDS = 5;

/**
 * Eligible schools existed and every one of them was unreadable: there is no honest partial answer, so the request fails
 * with HTTP 503 `TENANT_AGGREGATION_UNAVAILABLE` and a Retry-After header (the error handler sets the header from
 * `retryAfterSeconds`). `details` holds counts only; no school identifier ever reaches it.
 */
export class TenantAggregationUnavailableError extends AppError {
    readonly retryAfterSeconds: number;
    /** `coverage` is null when the population itself could not be read in time: nothing is known, so no counts are claimed. */
    constructor(coverage: TenantAggregationCoverage | null, retryAfterSeconds: number = AGGREGATION_RETRY_AFTER_SECONDS) {
        super("School figures are temporarily unavailable. Try again shortly.", 503, true, "TENANT_AGGREGATION_UNAVAILABLE", coverage ? {
            candidateSchools: coverage.candidateSchools,
            unreadableSchools: coverage.unreadableSchools,
            notProvisionedSchools: coverage.notProvisionedSchools,
            unreadableByReason: { ...coverage.unreadableByReason },
        } : { populationUnavailable: true });
        this.retryAfterSeconds = retryAfterSeconds;
    }
}

/** The caller's TenantReadSpec is malformed. A programming error: thrown before any population or school is read. */
export class InvalidTenantReadSpecError extends Error {
    readonly code = "INVALID_TENANT_READ_SPEC";
    constructor(reason: string) { super(`Invalid tenant read spec: ${reason}`); this.name = "InvalidTenantReadSpecError"; }
}
