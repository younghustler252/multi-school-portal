/*
| Deployment gate for database connections (R0.5).   npm run check:db-budget [-- --live]
| Reads config/db-connection-budget.json, adds up the per-process ceilings of every process that can run at the same
| time (rolling-deploy overlap included) and exits 1 when they do not fit inside PostgreSQL's max_connections minus
| the declared reserve (superuser, backup and restore, admin sessions, monitoring). With --live it also connects to
| DATABASE_URL and fails when the real max_connections is lower than the manifest says.
*/
import { readFileSync } from "fs";
import { join } from "path";
import { evaluateDeploymentBudget, DeploymentManifest } from "../src/infrastructure/database/prisma/pool/connection-budget";
import { createBoundedPool } from "../src/infrastructure/database/prisma/pool/unmanaged-pool";

async function main(): Promise<number> {
    const manifest = JSON.parse(readFileSync(join(__dirname, "..", "config", "db-connection-budget.json"), "utf8")) as DeploymentManifest;
    const report = evaluateDeploymentBudget(manifest);
    const errors = [...report.errors];

    console.log(`max_connections ${manifest.postgresMaxConnections} - reserved ${report.reserved} = available ${report.available}`);
    for (const g of report.groups) console.log(`  ${g.name.padEnd(20)} ${String(g.concurrent).padStart(2)} at once x ceiling ${String(g.processBudget).padStart(3)} = ${String(g.committed).padStart(4)}   (configured worst case per process ${g.configuredWorstCase})`);
    console.log(`  committed ${report.committed}, headroom ${report.headroom}`);

    if (process.argv.includes("--live")) {
        const url = process.env.DATABASE_URL;
        if (!url) errors.push("--live needs DATABASE_URL");
        else {
            const pool = createBoundedPool({ connectionString: url, purpose: "budget-check", max: 1 });
            try {
                const actual = Number((await pool.query("SHOW max_connections")).rows[0].max_connections);
                console.log(`live max_connections: ${actual}`);
                if (actual < manifest.postgresMaxConnections) errors.push(`the database allows only ${actual} connections but the manifest assumes ${manifest.postgresMaxConnections}`);
            } finally { await pool.end(); }
        }
    }
    if (errors.length) { console.error("❌ Connection budget NOT satisfied:\n  - " + errors.join("\n  - ")); return 1; }
    console.log("✅ Connection budget satisfied");
    return 0;
}
main().then(code => process.exit(code), e => { console.error(e); process.exit(1); });
