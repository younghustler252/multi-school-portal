import { TenantReadFailure } from "../tenant-aggregation/tenant-aggregation.errors";
import { classifyTenantError } from "../tenant-aggregation/classify-tenant-error";
import { STORED_FAILURE_REASONS, type StoredFailureReason } from "../read-model/read-model.constants";

/*
| S6.2 integration note (d): raw tenant errors are mapped to the CLOSED stored vocabulary before anything is persisted, queued, logged or
| sent to Sentry. The only thing that survives this function is one word of STORED_FAILURE_REASONS. The error object, its message, its
| cause and any SQL text never leave it (so a driver error that quotes a schema name or a row cannot reach a sink).
|   TenantReadFailure       -> its closed reason; `changed_during_request` (a request-time state, not stored) -> unknown
|   anything else (driver errors, SchoolMetricReadError, programming errors) -> classifyTenantError, which looks at codes/shapes only
*/
export function toStoredFailure(error: unknown): StoredFailureReason {
    const reason = error instanceof TenantReadFailure ? error.reason : classifyTenantError(error);
    return (STORED_FAILURE_REASONS as readonly string[]).includes(reason) ? reason as StoredFailureReason : "unknown";
}
