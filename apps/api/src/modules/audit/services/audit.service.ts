import { IAuditRepository } from "../repositories/audit.repository";
import { ActorType }        from "../domain/audit.enums";
import { RequestContext } from "../../../shared/context/request-context";
import { auditFailureSink } from "./audit-failure-reporter";
import { redactAuditValue } from "./audit-redaction";
import { createHash, randomUUID } from "crypto";
import { TenantContext } from "../../../infrastructure/database/prisma/tenant.context";
import { IAuditOutboxRepository } from "../repositories/audit-outbox.repository";

/*
|--------------------------------------------------------------------------
| AUDIT SERVICE
| Used by every module to record "who did what". Calls look the same as before:
|   await this.auditService.log({ userId, schoolId, action: "staff.created", entity: "Staff", entityId, newValue });
|
| What is new (automatic, no change needed in calling code):
|   module            taken from the action ("staff.created" -> "staff")
|   requestId         the id of the request that caused it (also returned to the browser as x-request-id)
|   ipAddress / userAgent / actorMembershipId   from the request context
|   impersonatedBy    when a platform person is acting as a school user, their id is added to metadata,
|                     so an action done during impersonation is never recorded as the school user's own
|   schoolId "PUBLIC" (the platform host) is stored as empty instead of failing the school link
| Explicit values always win over the automatic ones. Entries made by background jobs have no request,
| so they carry only what the job passes (use actorType: ActorType.SYSTEM and a SYSTEM_* userId).
|
| Logging never breaks the main request, but a failure is never silent: the reason is printed AND reported to
| Sentry (tag `audit_failed`, identifiers only) so a lost entry can be found and acted on.
|--------------------------------------------------------------------------
*/

/** A UUID that depends only on `key` (sha-256 shaped into the UUID layout, version 5 style). */
function deterministicUuid(key: string): string {
    const h = createHash("sha256").update(`audit:${key}`).digest();
    h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80;
    const x = h.subarray(0, 16).toString("hex");
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** The AuditLog / AuditOutbox row id that `idempotencyKey` produces (exposed so a caller can prove its event was enqueued). */
export const auditEventId = (idempotencyKey: string): string => deterministicUuid(idempotencyKey);

export interface LogParams {
    userId?:            string;
    schoolId?:          string | null;
    actorType?:         ActorType;
    actorMembershipId?: string | null;
    actorName?:         string;
    action:             string;
    entity:             string;
    entityId?:          string | null;
    module?:            string;
    requestId?:         string;
    oldValue?:          any;
    newValue?:          any;
    ipAddress?:         string;
    userAgent?:         string;
    metadata?:          any;
    /** Background jobs: the same key always produces the same entry id, so a replayed job cannot write the entry twice. */
    idempotencyKey?:    string;
}

export class AuditService {
    private readonly auditRepository: IAuditRepository;
    private readonly outbox?: IAuditOutboxRepository;

    constructor({ auditRepository, auditOutboxRepository }: { auditRepository: IAuditRepository; auditOutboxRepository?: IAuditOutboxRepository }) {
        this.auditRepository = auditRepository;
        this.outbox = auditOutboxRepository;
    }

    /** True when events logged inside a school transaction are saved in that transaction's outbox (false: `log` would fall back to a best-effort public write). */
    get enqueuesInTransaction(): boolean { return !!this.outbox; }

    async log(params: LogParams): Promise<void> {
        // Inside a school transaction the event is saved in the school's outbox IN THAT TRANSACTION (REM-077): it exists
        // exactly when the change it describes does. A failure here is NOT swallowed: it would leave the transaction
        // aborted anyway, and a committed change with no audit event is the thing this prevents.
        const tx = this.outbox ? TenantContext.getTransaction() : null;
        if (tx) {
            const row = this.buildRow(params);
            await this.outbox!.enqueue(row.id, row);
            return;
        }
        try {
            const row = this.buildRow(params);
            if (params.idempotencyKey) await this.auditRepository.createManyIdempotent([row]);   // same key, same id: a replay is skipped
            else await this.auditRepository.create(row);
        } catch (err) {
            // Never let audit logging crash the main request, but say why it failed
            console.error(`⚠️  Audit log failed (${params.action}): ${(err as Error).message}`);
            auditFailureSink.report(err, {
                source: "audit", action: params.action, entity: params.entity, entityId: params.entityId,
                schoolId: params.schoolId, userId: params.userId, requestId: params.requestId ?? RequestContext.get()?.requestId,
            });
        }
    }

    /** The row to store (also what the outbox keeps until it is delivered). Its id is the AuditLog id, which makes delivery idempotent. */
    private buildRow(params: LogParams): Record<string, any> {
        {
            const ctx = RequestContext.get();
            const actorType = params.actorType ?? ActorType.USER;
            // A system/webhook entry must not be credited to whoever happened to make the request
            const inherit = actorType === ActorType.USER || actorType === ActorType.SUPER_ADMIN;

            const metadata = {
                ...(params.metadata && typeof params.metadata === "object" ? redactAuditValue(params.metadata) : {}),
                ...(ctx?.impersonatedBy ? { impersonatedBy: ctx.impersonatedBy } : {}),
            };

            return {
                id:                params.idempotencyKey ? deterministicUuid(params.idempotencyKey) : randomUUID(),
                createdAt:         new Date().toISOString(),
                userId:            params.userId ?? (inherit ? ctx?.userId : undefined) ?? null,
                actorMembershipId: params.actorMembershipId ?? (inherit ? ctx?.membershipId : undefined) ?? null,
                actorName:         params.actorName ?? null,
                schoolId:          params.schoolId && params.schoolId !== "PUBLIC" ? params.schoolId : null,
                actorType,
                action:            params.action,
                entity:            params.entity,
                entityId:          params.entityId ?? null,
                module:            params.module ?? params.action.split(".")[0] ?? null,
                requestId:         params.requestId ?? ctx?.requestId ?? null,
                oldValue:          redactAuditValue(params.oldValue),
                newValue:          redactAuditValue(params.newValue),
                ipAddress:         params.ipAddress ?? ctx?.ip ?? null,
                userAgent:         (params.userAgent ?? ctx?.userAgent ?? null)?.slice(0, 255) ?? null,
                metadata:          Object.keys(metadata).length ? metadata : null,
            };
        }
    }

    // ── Convenience methods (unchanged) ──────────────────────────────────
    async logLogin(params: { userId: string; schoolId: string | null; ipAddress: string }): Promise<void> {
        await this.log({ ...params, action: "user.login", entity: "User", entityId: params.userId });
    }

    async logCreate(params: { userId: string; schoolId: string | null; entity: string; entityId: string; newValue: any; ipAddress?: string }): Promise<void> {
        await this.log({ ...params, action: `${params.entity.toLowerCase()}.created` });
    }

    async logUpdate(params: { userId: string; schoolId: string | null; entity: string; entityId: string; oldValue: any; newValue: any; ipAddress?: string }): Promise<void> {
        await this.log({ ...params, action: `${params.entity.toLowerCase()}.updated` });
    }

    async logDelete(params: { userId: string; schoolId: string | null; entity: string; entityId: string; oldValue: any; ipAddress?: string }): Promise<void> {
        await this.log({ ...params, action: `${params.entity.toLowerCase()}.deleted` });
    }
}
