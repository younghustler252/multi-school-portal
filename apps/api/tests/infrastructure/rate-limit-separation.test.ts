/*
| R4.1.3 B2 on the REAL app: who shares a counter with whom. Limits are lowered through their environment variables before the app loads.
| Bodies are deliberately invalid: a failed request is what the failure limiters count, and no account or school is needed.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.RATE_LIMIT_GLOBAL_USER_MAX = "40";
process.env.RATE_LIMIT_GLOBAL_IP_MAX = "60";
process.env.RATE_LIMIT_CREDENTIAL_IP_MAX = "14";
process.env.RATE_LIMIT_OTP_IP_MAX = "30";
process.env.TRUST_PROXY = "loopback"; // lets each case present its own client address

describe("rate limit separation (real app)", () => {
    let server: import("node:http").Server;
    let base = "";
    let token: (sub: string) => string;

    before(async () => {
        const { initContainer } = await import("../../src/container");
        initContainer();
        const app = (await import("../../src/app")).default;
        const { TokenService } = await import("../../src/shared/services/token.service");
        const tokens = new TokenService();
        token = sub => tokens.generateAccessToken({ sub } as never);
        await new Promise<void>(r => { server = app.listen(0, () => r()); });
        base = `http://localhost:${(server.address() as { port: number }).port}/api/v1`;
    });
    after(async () => {
        server?.close();
        const { jobResources } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        await jobResources.closeAll({ force: true, perCloseTimeoutMs: 3000 });
        // Importing the app opens these; without closing them the test process never exits.
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        redisConnection.disconnect();
        const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
        await prisma.$disconnect();
    });

    const call = async (path: string, ip: string, o: { body?: object; method?: string; bearer?: string } = {}) =>
        (await fetch(base + path, {
            method: o.method ?? "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": ip, ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}) },
            body: o.method === "GET" ? undefined : JSON.stringify(o.body ?? {}),
        })).status;
    const times = async (n: number, fn: () => Promise<number>) => { const out: number[] = []; for (let i = 0; i < n; i++) out.push(await fn()); return out; };

    it("ten failed logins for one email block that email only", async () => {
        const ip = "198.51.100.1";
        const login = (email: string) => call("/auth/login", ip, { body: { email } });
        assert.ok(!(await times(10, () => login("a@school.test"))).includes(429));
        assert.equal(await login("a@school.test"), 429);
        assert.equal(await login("A@School.test "), 429, "case and spaces must not give a fresh allowance");
        assert.notEqual(await login("b@school.test"), 429);
        for (const path of ["/auth/refresh", "/auth/logout", "/auth/invite/accept", "/auth/invite/validate", "/auth/register", "/auth/exchange-impersonation-token"]) {
            assert.notEqual(await call(path, ip), 429, path);
        }
        // Attempts refused for one email do not use up the address's allowance.
        await times(20, () => login("a@school.test"));
        assert.notEqual(await login("c@school.test"), 429);
    });

    it("spraying many emails from one address is still stopped", async () => {
        const ip = "198.51.100.2";
        let n = 0;
        const statuses = await times(15, () => call("/auth/login", ip, { body: { email: `spray${n++}@school.test` } }));
        assert.equal(statuses.filter(s => s === 429).length, 1, String(statuses));
    });

    it("invitation attempts are counted per invitation", async () => {
        const ip = "198.51.100.3";
        const accept = (t: string) => call("/auth/invite/accept", ip, { body: { token: t } });
        await times(10, () => accept("first-invitation"));
        assert.equal(await accept("first-invitation"), 429);
        assert.notEqual(await accept("second-invitation"), 429);
    });

    it("signed-in users behind one address do not share the general allowance; forged tokens do", async () => {
        const ip = "198.51.100.4";
        const get = (bearer?: string) => call("/no-such-route", ip, { method: "GET", bearer });
        const first = token("user-one");
        assert.ok(!(await times(40, () => get(first))).includes(429));
        assert.equal(await get(first), 429);
        assert.notEqual(await get(token("user-two")), 429);
        assert.ok(!(await times(60, () => get())).includes(429), "anonymous traffic has its own allowance");
        assert.equal(await get("not.a.token"), 429, "a forged token must not escape the address limit");
    });

    // Bodies per route. forgot/resend are VALID requests for unknown accounts: they answer 200 (nothing is sent) and must still count.
    const OTP_ROUTES = [
        { name: "verify-email",        path: "/auth/verify-email",    body: (email: string) => ({ email }) },
        { name: "resend verification", path: "/auth/resend-otp",      body: (email: string) => ({ email, type: "email_verification" }) },
        { name: "forgot-password",     path: "/auth/forgot-password", body: (email: string) => ({ email }) },
        { name: "reset-password",      path: "/auth/reset-password",  body: (email: string) => ({ email }) },
    ];

    OTP_ROUTES.forEach((route, i) => {
        it(`OTP ${route.name}: one account cannot use up another's allowance behind the same address`, async () => {
            const ip = `203.0.113.${10 + i}`;
            const send = (email: string) => call(route.path, ip, { body: route.body(email) });
            assert.ok(!(await times(5, () => send("first@school.test"))).includes(429));
            assert.equal(await send("first@school.test"), 429);
            assert.equal(await send(" First@School.TEST "), 429, "case and spaces must not give a fresh allowance");
            assert.notEqual(await send("second@school.test"), 429);
        });
    });

    it("OTP purposes are separate; forgot-password and resending a reset code share one", async () => {
        const ip = "203.0.113.20", email = "one@school.test";
        await times(5, () => call("/auth/forgot-password", ip, { body: { email } }));
        assert.equal(await call("/auth/resend-otp", ip, { body: { email, type: "password_reset" } }), 429, "no double allowance for the same mail");
        assert.notEqual(await call("/auth/reset-password", ip, { body: { email } }), 429, "the code can still be entered");
        assert.notEqual(await call("/auth/resend-otp", ip, { body: { email, type: "email_verification" } }), 429);
        assert.notEqual(await call("/auth/verify-email", ip, { body: { email } }), 429);
    });

    it("OTP: cycling emails or routes from one address stops at the address cap; refused repeats do not consume it", async () => {
        const ip = "203.0.113.30";
        await times(15, () => call("/auth/verify-email", ip, { body: { email: "loud@school.test" } })); // 5 allowed, 10 refused (stays under the general limit)
        let n = 0;
        const statuses = await times(30, () => { const r = OTP_ROUTES[n % 4]; return call(r.path, ip, { body: r.body(`spray${n++}@school.test`) }); });
        assert.equal(statuses.filter(s => s !== 429).length, 25, String(statuses)); // cap 30, 5 already used
        assert.notEqual(await call("/auth/login", ip, { body: { email: "x@school.test" } }), 429, "sign-in is not affected");
    });

    it("OTP limiter keys hold no raw email", async () => {
        const { otpAccountLimiter } = await import("../../src/infrastructure/middleware/rate-limit.middleware");
        const { createHash } = await import("node:crypto");
        const ip = "203.0.113.40", email = "secret.person@school.test";
        await call("/auth/forgot-password", ip, { body: { email } });
        const key = `send-reset:${ip}:${createHash("sha256").update(email).digest("hex").slice(0, 32)}`;
        assert.equal((await otpAccountLimiter.getKey(key))?.totalHits, 1);
        assert.equal(await otpAccountLimiter.getKey(`send-reset:${ip}:${email}`), undefined);
    });

    it("MFA failures have their own counter: they neither block password login nor are blocked by it", async () => {
        const ip = "198.51.100.90";
        const verify = () => call("/auth/mfa/verify", ip);
        assert.ok(!(await times(10, verify)).includes(429));
        assert.equal(await verify(), 429);
        assert.notEqual(await call("/auth/login", ip, { body: { email: "admin@school.test" } }), 429);
        const other = "198.51.100.91";
        await times(11, () => call("/auth/login", other, { body: { email: "same@school.test" } }));
        assert.notEqual(await call("/auth/mfa/verify", other), 429);
    });
});
