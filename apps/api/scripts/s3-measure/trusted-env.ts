/*
| Snapshot of the operator-platform environment. Import this BEFORE src/config/env: that module loads a .env file, and the values below
| must come from the protected process environment, never from a .env file or the run config.
*/
export const TRUSTED_ENV = Object.freeze({
	nodeEnv: process.env.NODE_ENV,
	allowlist: process.env.S3H_TRUSTED_STAGING_TARGETS,
	denylist: process.env.S3H_PRODUCTION_DENYLIST,
	stagingOnlyAck: process.env.S3H_STAGING_ONLY,
});
