// Sign-in challenges in Redis: random, stored hashed, 5 minutes, single use, 5 attempts. If Redis cannot answer, nothing proceeds.
import { createHash, randomBytes } from "node:crypto";
import type Redis from "ioredis";
import { redisConnection } from "../../../infrastructure/jobs/connection";
import { mfaErrors } from "./mfa.errors";

export type ChallengePurpose = "verify" | "enrol";
export const CHALLENGE_TTL_SECONDS = 300;
export const ATTEMPTS_PER_CHALLENGE = 5;

const keyOf = (token: string) => `mfa:challenge:${createHash("sha256").update(token).digest("hex")}`;

export class MfaChallengeStore {
    private static client: Redis | null = null;

    // Its own connection with a command timeout: the shared queue connection would hold commands until Redis returns.
    private redis(): Redis {
        return (MfaChallengeStore.client ??= redisConnection.duplicate({ commandTimeout: 2000, maxRetriesPerRequest: 1 }));
    }
    static disconnect(): void { MfaChallengeStore.client?.disconnect(); MfaChallengeStore.client = null; }

    private async guard<T>(fn: (r: Redis) => Promise<T>): Promise<T> {
        try { return await fn(this.redis()); }
        catch { throw mfaErrors.unavailable(); }
    }

    async create(userId: string, purpose: ChallengePurpose): Promise<string> {
        const token = randomBytes(32).toString("base64url");
        await this.guard(async r => {
            const results = await r.multi().hset(keyOf(token), { userId, purpose }).expire(keyOf(token), CHALLENGE_TTL_SECONDS).exec();
            if (!results || results.some(([e]) => e)) throw new Error("not stored");
        });
        return token;
    }

    /** Spends one attempt BEFORE anything is checked. Returns the user the challenge belongs to. */
    async attempt(token: string, purpose: ChallengePurpose): Promise<string> {
        const found = await this.guard(r => r.eval(
            `if redis.call('hget', KEYS[1], 'purpose') ~= ARGV[1] then return false end
             return { redis.call('hget', KEYS[1], 'userId'), redis.call('hincrby', KEYS[1], 'attempts', 1) }`,
            1, keyOf(token), purpose,
        )) as [string, number] | null;
        if (!found) throw mfaErrors.challengeInvalid();
        if (found[1] > ATTEMPTS_PER_CHALLENGE) throw mfaErrors.challengeInvalid();
        return found[0];
    }

    /** Only the request that deletes the challenge may continue. */
    async consume(token: string): Promise<void> {
        if ((await this.guard(r => r.del(keyOf(token)))) !== 1) throw mfaErrors.challengeInvalid();
    }
}
