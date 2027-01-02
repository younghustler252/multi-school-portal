/*
| Platform-admin MFA server commands (design sections 3, 5 and 7). Run on the server by someone with database access.
|   mfa bootstrap --email a@b --operator NAME
|   mfa reset     --email a@b --operator NAME --reason "..." [--override-24h]
|   mfa cutover   --operator NAME          (once, after every old API instance has stopped)
| Interactive terminal only. One administrator per run. A setup code is printed once and stored only as a hash.
*/
import os from "node:os";
import { createInterface } from "node:readline/promises";
import { bootstrapMfa, resetMfa, cutoverSessions, MfaRefusal, Operator } from "../modules/auth/mfa/mfa-operations";

export interface Io { isTTY: boolean; ask(question: string): Promise<string>; print(line: string): void }
export type Notify = (to: string, subject: string, html: string) => Promise<void>;

const escape = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export async function runMfaCommand(argv: string[], db: Parameters<typeof bootstrapMfa>[0], io: Io, notify: Notify): Promise<number> {
    const [command, ...rest] = argv;
    const flag = (name: string) => { const i = rest.indexOf(`--${name}`); const v = i >= 0 ? rest[i + 1] : undefined; return v && !v.startsWith("--") ? v : undefined; };
    const usage = () => { io.print('Usage: mfa <bootstrap|reset|cutover> --operator NAME [--email ADDRESS] [--reason "TEXT"] [--override-24h]'); return 2; };
    const name = flag("operator");
    const email = flag("email")?.trim().toLowerCase();
    if (!["bootstrap", "reset", "cutover"].includes(command ?? "") || !name) return usage();
    if (command !== "cutover" && (!email || email.includes("*"))) return usage();
    if (command === "reset" && !flag("reason")) return usage();
    if (!io.isTTY) { io.print("Refused: run this in an interactive terminal."); return 2; }
    const operator: Operator = { name, serverAccount: os.userInfo().username, host: os.hostname() };

    const expected = command === "cutover" ? "END SESSIONS" : email!;
    if ((await io.ask(`Type "${expected}" to confirm: `)).trim().toLowerCase() !== expected.toLowerCase()) {
        io.print("Not confirmed. Nothing was changed.");
        return 2;
    }

    try {
        if (command === "bootstrap") {
            const grant = await bootstrapMfa(db, email!, operator);
            io.print(`Setup code (shown once, valid 15 minutes): ${grant}`);
        } else if (command === "reset") {
            const r = await resetMfa(db, { email: email!, reason: flag("reason")!, operator, override24h: rest.includes("--override-24h") });
            io.print(`MFA reset. ${r.sessionsRevoked} session(s) ended. New setup code (shown once, valid 15 minutes): ${r.grant}`);
            const html = `<p>MFA was reset for ${escape(r.targetEmail)} by ${escape(operator.name)}.</p><p>Reason: ${escape(flag("reason")!)}</p><p>If this was not expected, investigate now.</p>`;
            for (const to of r.adminEmails) {
                await notify(to, "Platform administrator MFA was reset", html).catch(() => io.print(`Warning: could not email ${to}. The reset stands.`));
            }
        } else {
            io.print(`Ended ${await cutoverSessions(db, operator)} platform and impersonation session(s).`);
        }
        return 0;
    } catch (e) {
        if (e instanceof MfaRefusal) { io.print(`Refused: ${e.message}`); return 1; }
        io.print("Failed. Nothing was changed."); // database errors may quote values: never print them
        return 1;
    }
}

if (require.main === module) {
    void (async () => {
        await import("../config/env");
        const { prisma, disconnectPrisma } = await import("../infrastructure/database/prisma/prisma.client");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const code = await runMfaCommand(process.argv.slice(2), prisma as never, {
            isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
            ask: q => rl.question(q),
            print: line => console.log(line),
        }, async (to, subject, html) => {
            const { MailService } = await import("../infrastructure/mail/mail.service");
            await new MailService().send({ to, subject, html });
        });
        rl.close();
        await disconnectPrisma();
        process.exit(code);
    })();
}
