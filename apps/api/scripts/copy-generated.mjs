// `tsc` compiles TypeScript only. The generated Prisma clients are JavaScript and engine files, so the build copies them beside the output.
import { cpSync, existsSync } from "node:fs";

if (!existsSync("src/generated/public") || !existsSync("src/generated/tenant")) {
    console.error("Generated Prisma clients are missing: run `npm run prisma:generate` first.");
    process.exit(1);
}
cpSync("src/generated", "dist/generated", { recursive: true });
