// R5.2 S6.1: closed vocabularies and shape rules for the platform analytics read model.
// Mirrors the database enums and CHECK constraints (migration 20261229120000_analytics_read_model_persistence); a static test keeps them in step.
// Persistence contract only. Nothing here reads tenants, refreshes, schedules or serves anything (S6.2 to S6.4).

export const METRIC_ROW_STATUSES = ["ok", "last_attempt_failed"] as const;
export type MetricRowStatus = typeof METRIC_ROW_STATUSES[number];

/** Why a school could not be read. Stored vocabulary: the aggregator's `changed_during_request` is a request-time state and is not stored. */
export const STORED_FAILURE_REASONS = ["timeout", "pool_capacity", "schema_error", "connection_error", "unknown"] as const;
export type StoredFailureReason = typeof STORED_FAILURE_REASONS[number];

export const REFRESH_TRIGGERS = ["schedule", "operator"] as const;
export type RefreshTrigger = typeof REFRESH_TRIGGERS[number];

export const REFRESH_OUTCOMES = ["complete", "partial", "aborted"] as const;
export type RefreshOutcome = typeof REFRESH_OUTCOMES[number];

/** Same expression as the CHECK on AnalyticsSchoolMetric."metricKey". Keys are identifiers from the code registry, never tenant data. */
export const METRIC_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export function isValidMetricKey(key: string): boolean {
    return METRIC_KEY_PATTERN.test(key);
}

/** Retention of refresh-run summaries (owner decision A5). The purge job is S6.3 work. */
export const REFRESH_RUN_RETENTION_DAYS = 30;
