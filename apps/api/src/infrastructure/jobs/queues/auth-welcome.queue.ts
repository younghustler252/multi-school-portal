import { createQueue } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { AUTH_WELCOME_QUEUE, AuthWelcomeJob, addWelcomeJob, WelcomeEnqueueOutcome } from "./auth-welcome.job";

export * from "./auth-welcome.job";

/*
| AUTH WELCOME QUEUE (R4.1.2E, P6): the production queue singleton. Everything that defines the job (identity, payload, age-based retention, attempts = 1,
| the dedupe reasoning and its limits) is in auth-welcome.job.ts, which opens no connection; this file only creates the registry-owned Queue.
*/
export const authWelcomeQueue = createQueue<AuthWelcomeJob>(AUTH_WELCOME_QUEUE, { connection: redisConnection });

export const enqueueWelcome = (inviteId: string): Promise<WelcomeEnqueueOutcome> => addWelcomeJob(authWelcomeQueue, inviteId);
