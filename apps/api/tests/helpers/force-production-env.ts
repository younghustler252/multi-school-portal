// Loaded AFTER tests/setup/env.ts by a child process that must see NODE_ENV=production (see connection-budget.test.ts).
process.env.NODE_ENV = "production";
if (!process.env.TEST_KEEP_BUDGET) delete process.env.DB_PROCESS_CONNECTION_BUDGET;
