// Starts the BUILT API and worker (plain node, production mode) and checks they come up and stop cleanly.
// Needs a disposable database with public migrations applied (DATABASE_URL) and Redis (REDIS_HOST/REDIS_PORT). All other values are throwaway.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { get } from "node:http";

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
const LIMIT_MS = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const health = () => new Promise((resolve) => {
    const req = get({ host: "localhost", port: PORT, path: "/api/v1/health", timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
});

async function boot(name, file, isUp) {
    let out = "";
    const child = spawn(process.execPath, [file], { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
    let done = false;
    void exited.then(() => { done = true; });
    const fail = (why) => { child.kill("SIGKILL"); console.error(`✗ ${name}: ${why}\n--- last output ---\n${out.slice(-4000)}`); process.exit(1); };

    const deadline = Date.now() + LIMIT_MS;
    while (!(await isUp(out))) {
        if (done) fail("exited during start-up");
        if (Date.now() > deadline) fail(`not up after ${LIMIT_MS / 1000} s`);
        await sleep(250);
    }
    child.kill("SIGTERM");
    const result = await Promise.race([exited, sleep(30_000).then(() => null)]);
    if (!result) fail("did not stop within 30 s of SIGTERM");
    if (result.code !== 0 && result.signal !== "SIGTERM") fail(`stopped with code ${result.code} ${result.signal ?? ""}`);
    console.log(`✓ ${name}: started and stopped`);
}

await boot("api", "dist/server.js", async () => (await health()) === 200);
await boot("worker", "dist/worker.js", async (out) => out.includes("Worker process started"));
process.exit(0);
