// Starts the BUILT API and worker (plain node, production mode) and checks they come up and stop cleanly.
// Needs a disposable database with public migrations applied (DATABASE_URL) and Redis (REDIS_HOST/REDIS_PORT). All other values are throwaway.
import { randomBytes } from "node:crypto";
import { get } from "node:http";
import { bootAndStop } from "./boot-process.mjs";

const { DATABASE_URL, REDIS_HOST = "localhost", REDIS_PORT = "6379", PATH } = process.env;
if (!DATABASE_URL || !/test/i.test(new URL(DATABASE_URL).pathname)) {
    console.error("boot-check refuses to run: DATABASE_URL must point at a database whose name contains \"test\".");
    process.exit(2);
}
const random = () => randomBytes(24).toString("hex");
const PORT = "5099";
const env = { // built from scratch, so no loader or setting from the caller leaks in
    PATH, NODE_ENV: "production", PORT, DATABASE_URL, REDIS_HOST, REDIS_PORT, BASE_DOMAIN: "localhost",
    DB_PROCESS_CONNECTION_BUDGET: "200", DB_EXTRA_CONNECTIONS: "4",
    JWT_ACCESS_SECRET: random(), JWT_REFRESH_SECRET: random(), ENCRYPTION_KEY: random(),
    SUPABASE_URL: "https://boot-check.invalid", SUPABASE_SERVICE_KEY: random(), SUPABASE_BUCKET: "none", SUPABASE_PUBLIC_BUCKET: "none",
    TERMII_API_KEY: random(), TERMII_SENDER_ID: "none", PAYSTACK_SECRET_KEY: random(), PAYSTACK_PUBLIC_KEY: random(),
};
const health = () => new Promise((resolve) => {
    const req = get({ host: "localhost", port: PORT, path: "/api/v1/health", timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
});

async function boot(name, file, isUp) {
    const problem = await bootAndStop({ args: [file], env, isUp });
    if (problem) { console.error(`✗ ${name}: ${problem}`); process.exit(1); }
    console.log(`✓ ${name}: started and stopped`);
}

await boot("api", "dist/server.js", async () => (await health()) === 200);
await boot("worker", "dist/worker.js", async (out) => out.includes("Worker process started"));
process.exit(0);
