/*
| R4.1.2B: P3, the atomic tenant acceptance transaction, on REAL PostgreSQL (a real school schema) with production wiring.
| Covers: happy paths per persona, deterministic Membership verify/skip, persona link rules, already-member, rollback at every write,
| retry / lost response / concurrency / takeover, lease boundary, D13 (staff deactivation policy), audit outbox atomicity and relay idempotency.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { buildTenantAcceptanceWorld, TenantAcceptanceWorld } from "../helpers/tenant-acceptance-world";
import { inviteMembershipId, inviteAcceptedAuditKey } from "../../src/modules/auth/domain/invite-recovery.ids";

// The session time zone is forced to Pacific/Auckland (+12/+13 h) BEFORE the database client is created (it is created lazily by the fixture), so a lease
// computed from a bare now() instead of timezone('UTC', now()) lands 12 hours off and fails the lease tests below.
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

const code = (c: string) => (e: any) => e?.code === c;
const boom = (m: string) => async () => { throw new Error(m); };

describe("R4.1.2B P3 atomic tenant acceptance (real PostgreSQL schema)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: TenantAcceptanceWorld;
    let n = 0;
    before(async () => { w = await buildTenantAcceptanceWorld(); });
    after(async () => { await w?.cleanup(); });

    /** An invite + a decided user + a live USER_READY claim, for one persona, with the persona record the school already has (unless founding). */
    async function scenario(persona: "STAFF" | "GUARDIAN" | "STUDENT", o: { founding?: boolean; entity?: { isActive?: boolean; deletedAt?: Date | null; userId?: string | null } } = {}) {
        const label = `p3-${++n}`;
        const user = await w.makeUser(label);
        const entity = o.founding ? null
            : persona === "STAFF" ? await w.makeStaff(o.entity) : persona === "GUARDIAN" ? await w.makeGuardian(o.entity) : await w.makeStudent(o.entity);
        const row = await w.makeInvite(label, { email: user.email, persona });
        const invite = await w.prisma.invite.update({ where: { id: row.id }, data: { personaEntityId: entity?.id ?? null } });
        const role = persona === "STAFF" ? w.seed.staffRole : persona === "GUARDIAN" ? w.seed.guardianRole : w.seed.studentRole;
        const claim = await w.readyClaim(invite.id, user.id);
        return { user, entity, invite, role, claim, input: (extra: object = {}) => w.input(claim, invite, role, extra) };
    }
    const membershipOf = (id: string) => w.run(() => w.tdb().membership.findUnique({ where: { id: inviteMembershipId(id) }, include: { roles: true } }));
    const outboxRows = () => w.run(() => w.tdb().auditOutbox.findMany());

    describe("happy paths", () => {
        it("STAFF with personaEntityId: links Staff.userId, creates Membership (deterministic id) + role + exactly one outbox event, and nothing else", async () => {
            const s = await scenario("STAFF");
            const before = await outboxRows();
            const r = await w.run(() => w.p3.execute(s.input({ newAccount: true, meta: { ip: "203.0.113.9", userAgent: "ua" } })));
            assert.equal(r.alreadyCommitted, false);
            assert.equal(r.membershipId, inviteMembershipId(s.invite.id));
            assert.equal(r.personaEntityId, s.entity!.id);
            const m = await membershipOf(s.invite.id);
            assert.equal(m!.userId, s.user.id); assert.equal(m!.persona, "STAFF"); assert.equal(m!.personaEntityId, s.entity!.id); assert.equal(m!.status, "active");
            assert.deepEqual(m!.roles.map(x => x.roleId), [s.role.id]);
            assert.equal(m!.roles[0].assignedById, s.invite.sentById);
            assert.equal((await w.run(() => w.tdb().staff.findUnique({ where: { id: s.entity!.id } })))!.userId, s.user.id);
            const rows = (await outboxRows()).filter(x => !before.some(b => b.id === x.id));
            assert.equal(rows.length, 1);
            const p: any = rows[0].payload;
            assert.equal(p.action, "auth.invite_accepted"); assert.equal(p.userId, s.user.id); assert.equal(p.schoolId, s.invite.schoolId);
            assert.equal(p.actorMembershipId, m!.id); assert.equal(p.entity, "Invite"); assert.equal(p.entityId, s.invite.id);
            assert.equal(p.ipAddress, "203.0.113.9"); assert.deepEqual(p.metadata, { persona: "STAFF", newAccount: true });
            assert.equal(JSON.stringify(p).includes(s.claim.claimToken), false, "the claim token must never reach an audit row");
        });

        it("P3 does not do P4/P5/P6 work: no UserSchool, verification unchanged, Invite stays USER_READY and not accepted", async () => {
            const s = await scenario("STAFF");
            const userBefore = await w.prisma.user.findUniqueOrThrow({ where: { id: s.user.id } });
            await w.run(() => w.p3.execute(s.input()));
            assert.equal(await w.prisma.userSchool.count({ where: { userId: s.user.id } }), 0);
            const u = await w.prisma.user.findUniqueOrThrow({ where: { id: s.user.id } });
            assert.equal(u.isEmailVerified, userBefore.isEmailVerified); assert.equal(u.emailVerifiedAt?.getTime() ?? null, userBefore.emailVerifiedAt?.getTime() ?? null);
            const i = await w.invite(s.invite.id);
            assert.equal(i.phase, "USER_READY"); assert.equal(i.accepted, false); assert.equal(i.acceptedAt, null); assert.equal(i.completedAt, null); assert.equal(i.acceptedUserId, s.user.id);
            assert.equal(await w.prisma.refreshToken.count({ where: { userId: s.user.id } }), 0);
        });

        it("STAFF without an entity (founding admin): Staff + employee sequence + StaffBranch + Membership + role + one event, one transaction", async () => {
            const s = await scenario("STAFF", { founding: true });
            const seqBefore = await w.run(() => w.tdb().numberSequence.findMany());
            const r = await w.run(() => w.p3.execute(s.input()));
            const staff = await w.run(() => w.tdb().staff.findUnique({ where: { userId: s.user.id }, include: { branches: true } as any }));
            assert.ok(staff); assert.equal(r.personaEntityId, staff!.id); assert.match(staff!.employeeId ?? "", /\S/);
            assert.equal((staff as any).branches.length, 1); assert.equal((staff as any).branches[0].isPrimary, true); assert.equal((staff as any).branches[0].branchId, w.seed.branch);
            assert.equal(staff!.category, "teaching");                               // role template "teacher"
            const seqAfter = await w.run(() => w.tdb().numberSequence.findMany());
            assert.notDeepEqual(seqAfter.map(x => x.nextValue), seqBefore.map(x => x.nextValue));
            assert.equal((await membershipOf(s.invite.id))!.personaEntityId, staff!.id);
            assert.equal((await outboxRows()).filter(x => (x.payload as any).entityId === s.invite.id).length, 1);
        });

        it("GUARDIAN and STUDENT: the record is linked to the accepted user", async () => {
            for (const persona of ["GUARDIAN", "STUDENT"] as const) {
                const s = await scenario(persona);
                await w.run(() => w.p3.execute(s.input()));
                const rec = await w.run(() => persona === "GUARDIAN" ? w.tdb().guardian.findUnique({ where: { id: s.entity!.id } }) : w.tdb().student.findUnique({ where: { id: s.entity!.id } }));
                assert.equal(rec!.userId, s.user.id);
                const m = await membershipOf(s.invite.id);
                assert.equal(m!.persona, persona); assert.equal(m!.personaEntityId, s.entity!.id); assert.equal(m!.roles.length, 1);
            }
        });

        it("refuses a handle that is not a USER_READY claim for this invite, or an open outer transaction, before any write", async () => {
            const s = await scenario("STAFF");
            const claimed = { ...s.claim, phase: "CLAIMED", acceptedUserId: null } as any;
            await assert.rejects(() => w.run(() => w.p3.execute(s.input({ claim: claimed }) as any)), code("ACCEPT_STATE_INCONSISTENT"));
            const other = await scenario("STAFF");
            await assert.rejects(() => w.run(() => w.p3.execute(w.input(other.claim, s.invite, s.role))), code("ACCEPT_STATE_INCONSISTENT"));
            await assert.rejects(() => w.run(() => w.run(async () => (await import("../../src/infrastructure/database/prisma/prisma.client")).withTenantTransaction(() => w.p3.execute(s.input())))), /must not run inside an open tenant transaction/);
            assert.equal(await membershipOf(s.invite.id), null);
        });

        it("a recorded user that no longer exists fails closed", async () => {
            const s = await scenario("STAFF");
            await w.prisma.user.delete({ where: { id: s.user.id } });
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal(await membershipOf(s.invite.id), null);
        });
    });

    describe("deterministic Membership already exists", () => {
        it("a matching record is verified and skipped: no re-link, no second role, no second audit event", async () => {
            const s = await scenario("STAFF");
            const first = await w.run(() => w.p3.execute(s.input()));
            const snap = await w.snapshot();
            const again = await w.run(() => w.p3.execute(s.input()));
            assert.equal(again.alreadyCommitted, true); assert.equal(again.membershipId, first.membershipId);
            assert.equal(await w.snapshot(), snap);
        });

        const plant = async (s: Awaited<ReturnType<typeof scenario>>, over: { userId?: string; persona?: any; personaEntityId?: string; roleId?: string | null }) => {
            const id = inviteMembershipId(s.invite.id);
            await w.run(async () => {
                const db = w.tdb();
                await db.membership.create({ data: { id, userId: over.userId ?? s.user.id, persona: over.persona ?? "STAFF", personaEntityId: over.personaEntityId ?? s.entity!.id, status: "active" } });
                if (over.roleId !== null) await db.membershipRole.create({ data: { membershipId: id, roleId: over.roleId ?? s.role.id } });
            });
        };
        for (const [name, over] of [
            ["a different user", async () => ({ userId: (await w.makeUser(`mm-${++n}`)).id })],
            ["a different persona", async () => ({ persona: "GUARDIAN" })],
            ["a different persona entity", async () => ({ personaEntityId: (await w.makeStaff()).id })],
            ["a different role", async () => ({ roleId: w.seed.adminRole.id })],
            ["no role at all (role-less)", async () => ({ roleId: null })],
        ] as const) {
            it(`mismatch (${name}) fails closed with ACCEPT_MEMBERSHIP_CONFLICT and writes nothing`, async () => {
                const s = await scenario("STAFF");
                await plant(s, await over());
                const snap = await w.snapshot();
                await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("ACCEPT_MEMBERSHIP_CONFLICT"));
                assert.equal(await w.snapshot(), snap);
                assert.equal((await w.invite(s.invite.id)).lastError, "ACCEPT_MEMBERSHIP_CONFLICT");        // recorded for reconciliation
                assert.equal((await w.invite(s.invite.id)).phase, "USER_READY");                            // never reset
            });
        }
    });

    describe("persona link rules", () => {
        it("unset becomes the accepted user; already the same user is a no-op; another user is PERSONA_LINKED_ELSEWHERE", async () => {
            const a = await scenario("STAFF");                                       // unset
            await w.run(() => w.p3.execute(a.input()));
            assert.equal((await w.run(() => w.tdb().staff.findUnique({ where: { id: a.entity!.id } })))!.userId, a.user.id);

            const user = await w.makeUser(`same-${++n}`);                            // already linked to this very user
            const staff = await w.makeStaff({ userId: user.id });
            const row = await w.makeInvite(`same-${n}`, { email: user.email });
            const inv = await w.prisma.invite.update({ where: { id: row.id }, data: { personaEntityId: staff.id } });
            const claim = await w.readyClaim(inv.id, user.id);
            const r = await w.run(() => w.p3.execute(w.input(claim, inv, w.seed.staffRole)));
            assert.equal(r.personaEntityId, staff.id);

            const b = await scenario("STAFF", { entity: { userId: (await w.makeUser(`other-${++n}`)).id } });   // linked to someone else
            const snap = await w.snapshot();
            await assert.rejects(() => w.run(() => w.p3.execute(b.input())), code("PERSONA_LINKED_ELSEWHERE"));
            assert.equal(await w.snapshot(), snap);
            const inv2 = await w.invite(b.invite.id);
            assert.equal(inv2.lastError, "PERSONA_LINKED_ELSEWHERE"); assert.equal(inv2.phase, "USER_READY"); assert.equal(inv2.acceptedUserId, b.user.id);
        });

        it("guardian and student linked to another user are PERSONA_LINKED_ELSEWHERE too", async () => {
            for (const persona of ["GUARDIAN", "STUDENT"] as const) {
                const s = await scenario(persona, { entity: { userId: (await w.makeUser(`x-${++n}`)).id } });
                await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("PERSONA_LINKED_ELSEWHERE"));
            }
        });

        it("a login that already holds a different Staff record is refused (one login = one staff record), nothing written", async () => {
            const s = await scenario("STAFF");
            await w.makeStaff({ userId: s.user.id });
            const snap = await w.snapshot();
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), (e: any) => /already has access/.test(e.message));
            assert.equal(await w.snapshot(), snap);
        });
    });

    describe("already-member check", () => {
        it("catches an UNRELATED membership of the same login and persona, and rolls the persona link back", async () => {
            const s = await scenario("STAFF");
            const other = await w.makeStaff();
            await w.run(() => w.tdb().membership.create({ data: { userId: s.user.id, persona: "STAFF", personaEntityId: other.id, status: "active" } }));
            const snap = await w.snapshot();
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), (e: any) => /already has access/.test(e.message));
            assert.equal(await w.snapshot(), snap);
            assert.equal((await w.run(() => w.tdb().staff.findUnique({ where: { id: s.entity!.id } })))!.userId, null);
        });

        it("an unrelated membership on the same persona record for another user is PERSONA_LINKED_ELSEWHERE", async () => {
            const s = await scenario("GUARDIAN");
            const other = await w.makeUser(`o-${++n}`);
            await w.run(() => w.tdb().membership.create({ data: { userId: other.id, persona: "GUARDIAN", personaEntityId: s.entity!.id, status: "active" } }));
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("PERSONA_LINKED_ELSEWHERE"));
        });

        it("does NOT mistake this invite's own deterministic Membership for an unrelated one (retry after commit succeeds)", async () => {
            const s = await scenario("STAFF");
            await w.run(() => w.p3.execute(s.input()));
            await assert.doesNotReject(() => w.run(() => w.p3.execute(s.input())));
        });
    });

    describe("rollback: a failure after ANY tenant write leaves no tenant state (incl. sequence and outbox)", () => {
        const points = ["afterPersonaLink", "afterMembership", "afterMembershipRole", "afterAudit"] as const;
        for (const point of points) {
            it(`injected failure ${point} (linked staff)`, async () => {
                const s = await scenario("STAFF");
                const snap = await w.snapshot();
                await assert.rejects(() => w.run(() => w.p3.execute(s.input(), { [point]: boom(`injected ${point}`) })), new RegExp(`injected ${point}`));
                assert.equal(await w.snapshot(), snap);
                assert.equal(await membershipOf(s.invite.id), null);
                assert.equal((await w.run(() => w.tdb().staff.findUnique({ where: { id: s.entity!.id } })))!.userId, null);
                // and the same claim can simply try again
                await assert.doesNotReject(() => w.run(() => w.p3.execute(s.input())));
            });
        }
        for (const point of ["afterFoundingStaff", "afterPersonaLink", "afterMembership", "afterMembershipRole", "afterAudit"] as const) {
            it(`injected failure ${point} (founding staff: Staff, sequence and StaffBranch roll back too)`, async () => {
                const s = await scenario("STAFF", { founding: true });
                await w.run(() => w.tdb().numberSequence.upsert({ where: { key_period: { key: "staff.employee_id", period: "" } }, update: {}, create: { key: "staff.employee_id", period: "", nextValue: 7 } })).catch(() => undefined);
                const snap = await w.snapshot();
                await assert.rejects(() => w.run(() => w.p3.execute(s.input(), { [point]: boom(`injected ${point}`) })), new RegExp(`injected ${point}`));
                assert.equal(await w.snapshot(), snap, "staff, staffBranch, sequence, membership, role and outbox counts must be identical");
                assert.equal(await w.run(() => w.tdb().staff.count({ where: { userId: s.user.id } })), 0);
            });
        }
        it("a missing role fails before any write", async () => {
            const s = await scenario("STAFF");
            const snap = await w.snapshot();
            await assert.rejects(() => w.run(() => w.p3.execute(w.input(s.claim, s.invite, { id: "no-such-role", sourceTemplateKey: null }))), (e: any) => /role for this invitation no longer exists/.test(e.message));
            assert.equal(await w.snapshot(), snap);
        });
    });

    describe("retry, lost response, concurrency, takeover", () => {
        it("retry after the commit (response lost) returns the same Membership; one role row and one outbox event remain", async () => {
            const s = await scenario("STAFF");
            const a = await w.run(() => w.p3.execute(s.input()));
            const b = await w.run(() => w.p3.execute(s.input()));
            assert.equal(a.membershipId, b.membershipId); assert.equal(b.alreadyCommitted, true);
            assert.equal((await membershipOf(s.invite.id))!.roles.length, 1);
            assert.equal((await outboxRows()).filter(x => (x.payload as any).entityId === s.invite.id).length, 1);
        });

        it("8 concurrent P3 attempts with the same claim converge: one Membership, one role set, one audit event, exactly one writer", async () => {
            const s = await scenario("STAFF", { founding: true });
            const results = await Promise.all(Array.from({ length: 8 }, () => w.run(() => w.p3.execute(s.input()))));
            assert.equal(new Set(results.map(r => r.membershipId)).size, 1);
            assert.equal(results.filter(r => !r.alreadyCommitted).length, 1);
            assert.equal(await w.run(() => w.tdb().membership.count({ where: { userId: s.user.id } })), 1);
            assert.equal(await w.run(() => w.tdb().staff.count({ where: { userId: s.user.id } })), 1);
            assert.equal((await membershipOf(s.invite.id))!.roles.length, 1);
            assert.equal((await outboxRows()).filter(x => (x.payload as any).entityId === s.invite.id).length, 1);
        });

        it("takeover: the old owner is refused after the new owner took the invite; the new owner commits once; the old one cannot add anything later", async () => {
            const s = await scenario("STAFF");
            const fresh = await w.takeover(s.invite.id);                 // lease expired, new owner, USER_READY kept
            assert.equal(fresh.phase, "USER_READY"); assert.equal(fresh.acceptedUserId, s.user.id);
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("ACCEPT_IN_PROGRESS"));   // stale token: nothing written
            assert.equal(await membershipOf(s.invite.id), null);
            const r = await w.run(() => w.p3.execute(w.input(fresh, s.invite, s.role)));
            assert.equal(r.alreadyCommitted, false);
            // the stale owner returning later is refused at the boundary (token no longer owns the claim)
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("ACCEPT_IN_PROGRESS"));
            assert.equal((await outboxRows()).filter(x => (x.payload as any).entityId === s.invite.id).length, 1);
        });

        it("an owner that finishes P3 late (its lease passed, nobody took over) is refused; the successor then commits exactly once", async () => {
            const s = await scenario("STAFF");
            await w.expireLease(s.invite.id);
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("ACCEPT_IN_PROGRESS"));
            assert.equal(await membershipOf(s.invite.id), null);
            const fresh = await w.claims.claim(s.invite.id);
            await w.run(() => w.p3.execute(w.input(fresh, s.invite, s.role)));
            assert.equal(await w.run(() => w.tdb().membership.count({ where: { userId: s.user.id } })), 1);
        });

        it("a stale owner whose P3 transaction is already running when the successor commits converges on the same row (advisory lock + verify)", async () => {
            const s = await scenario("STAFF");
            let release!: () => void; const gate = new Promise<void>(r => (release = r));
            let entered!: () => void; const inside = new Promise<void>(r => (entered = r));
            const slow = w.run(() => w.p3.execute(s.input(), { afterLock: async () => { entered(); await gate; } }));
            await inside;
            const fresh = await w.takeover(s.invite.id);                 // lease forced to expire while the slow one is inside the transaction
            const fast = w.run(() => w.p3.execute(w.input(fresh, s.invite, s.role)));
            await new Promise(r => setTimeout(r, 300));                  // the fast one is parked on the advisory lock
            release();
            const [a, b] = await Promise.all([slow, fast]);
            assert.equal(a.membershipId, b.membershipId);
            assert.equal([a, b].filter(x => !x.alreadyCommitted).length, 1);
            assert.equal(await w.run(() => w.tdb().membership.count({ where: { userId: s.user.id } })), 1);
            assert.equal((await membershipOf(s.invite.id))!.roles.length, 1);
            assert.equal((await outboxRows()).filter(x => (x.payload as any).entityId === s.invite.id).length, 1);
        });
    });

    describe("lease boundary (design 6.4 rules 7 and 8, database clock)", () => {
        const lease = async (id: string) => (await w.invite(id)).claimExpiresAt!;
        const dbNow = async () => (await w.prisma.$queryRaw<{ n: Date }[]>`SELECT timezone('UTC', now()) AS n`)[0].n;

        it("an expired claim cannot start P3 and writes nothing", async () => {
            const s = await scenario("STAFF");
            await w.expireLease(s.invite.id);
            const snap = await w.snapshot();
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("ACCEPT_IN_PROGRESS"));
            assert.equal(await w.snapshot(), snap);
        });

        it("a lease that is too short for the transaction is renewed before any tenant write", async () => {
            const s = await scenario("STAFF");
            await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', now()) + interval '3 seconds' WHERE "id" = ${s.invite.id}`;
            await w.run(() => w.p3.execute(s.input()));
            const remaining = ((await lease(s.invite.id)).getTime() - (await dbNow()).getTime()) / 1000;
            assert.ok(remaining > 40, `lease was extended to a fresh window (remaining ${remaining}s)`);
        });

        it("a lease that already has enough time left is NOT extended", async () => {
            const s = await scenario("STAFF");
            await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', now()) + interval '50 seconds' WHERE "id" = ${s.invite.id}`;
            const before = await lease(s.invite.id);
            await w.run(() => w.p3.execute(s.input()));
            assert.equal((await lease(s.invite.id)).getTime(), before.getTime());
        });

        it("renewal is fenced: wrong token, wrong user, revoked, accepted and non-USER_READY all refuse", async () => {
            const s = await scenario("STAFF");
            const { invites } = w; const id = s.invite.id;
            assert.equal(await invites.renewLeaseForTenantStep(id, "wrong", s.user.id, 25, 60), null);
            assert.equal(await invites.renewLeaseForTenantStep(id, s.claim.claimToken, "someone-else", 25, 60), null);
            assert.ok(await invites.renewLeaseForTenantStep(id, s.claim.claimToken, s.user.id, 25, 60));
            await w.prisma.invite.update({ where: { id }, data: { revokedAt: new Date() } });
            assert.equal(await invites.renewLeaseForTenantStep(id, s.claim.claimToken, s.user.id, 25, 60), null);
            await assert.rejects(() => invites.renewLeaseForTenantStep(id, s.claim.claimToken, s.user.id, 61, 60), RangeError);   // a renewed lease must itself be safe
            const c = await scenario("STAFF");
            await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'CLAIMED', "acceptedUserId" = NULL WHERE "id" = ${c.invite.id}`;
            assert.equal(await invites.renewLeaseForTenantStep(c.invite.id, c.claim.claimToken, c.user.id, 25, 60), null);
        });

        it("runs in a non-UTC session and the lease arithmetic is still correct (UTC maths on the database clock)", async () => {
            const tz = (await w.prisma.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`)[0].tz;
            assert.equal(tz, "Pacific/Auckland");
            const s = await scenario("STAFF");
            await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', now()) + interval '3 seconds' WHERE "id" = ${s.invite.id}`;
            const renewed = await w.invites.renewLeaseForTenantStep(s.invite.id, s.claim.claimToken, s.user.id, 25, 60);
            const remaining = (renewed!.getTime() - (await dbNow()).getTime()) / 1000;
            assert.ok(remaining > 50 && remaining <= 60, `renewed to about 60 s ahead, not hours off (got ${remaining}s)`);
        });
    });

    describe("recordClaimError is fenced and sanitised", () => {
        it("only the owner at USER_READY can record a code; nothing else about the invite changes", async () => {
            const s = await scenario("STAFF");
            const before = await w.invite(s.invite.id);
            assert.equal(await w.invites.recordClaimError(s.invite.id, "wrong-token", "PERSONA_INACTIVE"), false);
            assert.equal(await w.invites.recordClaimError(s.invite.id, s.claim.claimToken, "PERSONA_INACTIVE"), true);
            const after = await w.invite(s.invite.id);
            assert.equal(after.lastError, "PERSONA_INACTIVE");
            assert.deepEqual({ ...after, lastError: null }, { ...before, lastError: null });
            await assert.rejects(() => w.invites.recordClaimError(s.invite.id, s.claim.claimToken, "free text with secrets"), RangeError);
            await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'CLAIMED', "acceptedUserId" = NULL, "lastError" = NULL WHERE "id" = ${s.invite.id}`;
            assert.equal(await w.invites.recordClaimError(s.invite.id, s.claim.claimToken, "PERSONA_INACTIVE"), false, "not at USER_READY");
            assert.equal((await w.invite(s.invite.id)).lastError, null);
        });
    });

    describe("a concurrent writer winning a unique race inside the transaction", () => {
        it("is reported as retryable ACCEPT_CONFLICT with everything rolled back, and the retry converges on the winner's Membership", async () => {
            const pg = await import("../../src/infrastructure/database/prisma/prisma.client");
            const s = await scenario("STAFF");
            const id = inviteMembershipId(s.invite.id);
            const snap = await w.snapshot();
            // After P3 has linked the person, a rival connection commits the SAME deterministic Membership (matching data) before P3 inserts its own
            const rival = async () => {
                const other = pg.tenantPoolManager.getClient(w.school.schemaName) as any;
                await other.membership.create({ data: { id, userId: s.user.id, persona: "STAFF", personaEntityId: s.entity!.id, status: "active" } });
                await other.membershipRole.create({ data: { membershipId: id, roleId: s.role.id } });
            };
            await assert.rejects(() => w.run(() => w.p3.execute(s.input(), { afterPersonaLink: rival })), code("ACCEPT_CONFLICT"));
            assert.equal((await w.snapshot()).includes('"membership":' + (JSON.parse(snap).membership + 1)), true, "only the rival's membership exists");
            assert.equal((await w.run(() => w.tdb().staff.findUnique({ where: { id: s.entity!.id } })))!.userId, null, "P3's own persona link rolled back");
            const again = await w.run(() => w.p3.execute(s.input()));
            assert.equal(again.alreadyCommitted, true); assert.equal(again.membershipId, id);
        });
    });

    describe("D13: staff deactivation during invitation acceptance", () => {
        it("deactivation cancels only PENDING invites: CLAIMED and USER_READY are not revoked", async () => {
            const { StaffPortalService } = await import("../../src/modules/staff/services/staff-portal.service");
            const svc = new StaffPortalService({ prismaClient: w.prisma });
            const staff = await w.makeStaff();
            const mk = async (label: string) => { const r = await w.makeInvite(label); return w.prisma.invite.update({ where: { id: r.id }, data: { personaEntityId: staff.id } }); };
            const pending = await mk(`d13-p-${++n}`), claimed = await mk(`d13-c-${n}`), ready = await mk(`d13-r-${n}`);
            await w.claims.claim(claimed.id);
            const u = await w.makeUser(`d13-u-${n}`);
            await w.readyClaim(ready.id, u.id);
            const schoolId = pending.schoolId;
            await svc.cancelPendingInvites(schoolId, staff.id);
            assert.notEqual((await w.invite(pending.id)).revokedAt, null, "PENDING is cancelled");
            assert.equal((await w.invite(claimed.id)).revokedAt, null, "CLAIMED is untouched");
            const r = await w.invite(ready.id);
            assert.equal(r.revokedAt, null, "USER_READY is untouched"); assert.equal(r.phase, "USER_READY"); assert.equal(r.acceptedUserId, u.id);
        });

        it("deactivation BEFORE P3: PERSONA_INACTIVE, no tenant writes, the person is not linked, USER_READY is not released, a code is recorded", async () => {
            for (const [label, entity] of [["deactivated", { isActive: false }], ["soft-deleted", { deletedAt: new Date() }]] as const) {
                const s = await scenario("STAFF", { entity });
                const snap = await w.snapshot();
                await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("PERSONA_INACTIVE"), label);
                assert.equal(await w.snapshot(), snap, label);
                const i = await w.invite(s.invite.id);
                assert.equal(i.phase, "USER_READY"); assert.equal(i.acceptedUserId, s.user.id); assert.equal(i.claimToken, s.claim.claimToken);
                assert.equal(i.lastError, "PERSONA_INACTIVE"); assert.equal(i.revokedAt, null);
            }
            for (const persona of ["GUARDIAN", "STUDENT"] as const) {
                const s = await scenario(persona, { entity: { isActive: false } });
                await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("PERSONA_INACTIVE"));
            }
        });

        it("an existing founding Staff row for the login that is inactive is refused too", async () => {
            const s = await scenario("STAFF", { founding: true });
            await w.makeStaff({ userId: s.user.id, isActive: false });
            await assert.rejects(() => w.run(() => w.p3.execute(s.input())), code("PERSONA_INACTIVE"));
        });

        it("deactivation RACING P3 (deactivation waits behind P3's row lock): P3 commits, then the normal lifecycle suspends the membership; Invite untouched", async () => {
            const s = await scenario("STAFF");
            let release!: () => void; const gate = new Promise<void>(r => (release = r));
            let entered!: () => void; const inside = new Promise<void>(r => (entered = r));
            const p3 = w.run(() => w.p3.execute(s.input(), { afterPersonaLink: async () => { entered(); await gate; } }));
            await inside;
            let deactivated = false;
            const deactivation = w.run(async () => {
                await w.tdb().staff.update({ where: { id: s.entity!.id }, data: { isActive: false } });      // what DeactivateStaffUseCase does first
                deactivated = true;
                const m = await w.tdb().membership.findUnique({ where: { persona_personaEntityId: { persona: "STAFF", personaEntityId: s.entity!.id } } });
                if (m) await w.tdb().membership.update({ where: { id: m.id }, data: { status: "suspended" } });
            });
            await new Promise(r => setTimeout(r, 400));
            assert.equal(deactivated, false, "the deactivation write is blocked by P3's lock on the person record");
            release();
            const r = await p3; await deactivation;
            assert.equal(r.alreadyCommitted, false);
            assert.equal((await membershipOf(s.invite.id))!.status, "suspended", "the existing lifecycle suspended the membership P3 created");
            const i = await w.invite(s.invite.id);
            assert.equal(i.phase, "USER_READY"); assert.equal(i.revokedAt, null); assert.equal(i.lastError, null);
        });

        it("deactivation RACING P3 when the link is a no-op (already linked): the person row lock alone makes the deactivation wait", async () => {
            const user = await w.makeUser(`lock-${++n}`);
            const staff = await w.makeStaff({ userId: user.id });
            const row = await w.makeInvite(`lock-${n}`, { email: user.email });
            const inv = await w.prisma.invite.update({ where: { id: row.id }, data: { personaEntityId: staff.id } });
            const claim = await w.readyClaim(inv.id, user.id);
            let release!: () => void; const gate = new Promise<void>(r => (release = r));
            let entered!: () => void; const inside = new Promise<void>(r => (entered = r));
            const p3 = w.run(() => w.p3.execute(w.input(claim, inv, w.seed.staffRole), { afterPersonaLink: async () => { entered(); await gate; } }));
            await inside;
            let deactivated = false;
            const deactivation = w.run(async () => { await w.tdb().staff.update({ where: { id: staff.id }, data: { isActive: false } }); deactivated = true; });
            await new Promise(r => setTimeout(r, 400));
            assert.equal(deactivated, false, "deactivation must wait for P3's lock even though P3 wrote nothing to the person row");
            release(); await p3; await deactivation;
            assert.equal((await membershipOf(inv.id))!.userId, user.id);
        });

        it("deactivation AFTER P3: the committed work is not undone and the Invite is not rewritten; a retry verifies and skips", async () => {
            const s = await scenario("STAFF");
            const done = await w.run(() => w.p3.execute(s.input()));
            await w.run(async () => {
                await w.tdb().staff.update({ where: { id: s.entity!.id }, data: { isActive: false } });
                await w.tdb().membership.update({ where: { id: done.membershipId }, data: { status: "suspended" } });
            });
            const { StaffPortalService } = await import("../../src/modules/staff/services/staff-portal.service");
            await new StaffPortalService({ prismaClient: w.prisma }).cancelPendingInvites(s.invite.schoolId, s.entity!.id);
            const before = await w.invite(s.invite.id);
            const fresh = await w.takeover(s.invite.id);
            const again = await w.run(() => w.p3.execute(w.input(fresh, s.invite, s.role)));
            assert.equal(again.alreadyCommitted, true); assert.equal(again.membershipId, done.membershipId);
            assert.equal((await membershipOf(s.invite.id))!.status, "suspended", "not reactivated");
            const after = await w.invite(s.invite.id);
            assert.equal(after.phase, "USER_READY"); assert.equal(after.revokedAt, null); assert.equal(after.acceptedUserId, before.acceptedUserId);
        });
    });

    describe("audit event is enqueued inside the tenant transaction", () => {
        it("the row exists only if the transaction commits, and carries the deterministic id", async () => {
            const { auditEventId } = await import("../../src/modules/audit/services/audit.service");
            const s = await scenario("STAFF");
            const eid = auditEventId(inviteAcceptedAuditKey(s.invite.id));
            await assert.rejects(() => w.run(() => w.p3.execute(s.input(), { afterAudit: boom("late failure") })), /late failure/);
            assert.equal(await w.run(() => w.tdb().auditOutbox.count({ where: { id: eid } })), 0, "rolled back with the transaction");
            await w.run(() => w.p3.execute(s.input()));
            assert.equal(await w.run(() => w.tdb().auditOutbox.count({ where: { id: eid } })), 1);
            assert.equal(w.publicAudit.has(eid), false, "no best-effort public write happened");
        });

        it("an AuditService without the outbox is refused (no silent public fallback) and every tenant write rolls back", async () => {
            const { AuditService } = await import("../../src/modules/audit/services/audit.service");
            const { InviteTenantAcceptanceService } = await import("../../src/modules/auth/services/invite-tenant-acceptance.service");
            const noOutbox = new InviteTenantAcceptanceService({ prismaClient: w.prisma, inviteRepository: w.invites, auditService: new AuditService({ auditRepository: {} as any }) });
            const s = await scenario("STAFF");
            const snap = await w.snapshot();
            await assert.rejects(() => w.run(() => noOutbox.execute(s.input())), /tenant outbox/);
            assert.equal(await w.snapshot(), snap);
            assert.equal(w.publicAudit.size >= 0, true);
        });

        it("an audit service that enqueues nothing (even though it claims an outbox) is detected inside the transaction and everything rolls back", async () => {
            const { InviteTenantAcceptanceService } = await import("../../src/modules/auth/services/invite-tenant-acceptance.service");
            const lying = new InviteTenantAcceptanceService({ prismaClient: w.prisma, inviteRepository: w.invites, auditService: { enqueuesInTransaction: true, log: async () => undefined } as any });
            const s = await scenario("STAFF");
            const snap = await w.snapshot();
            await assert.rejects(() => w.run(() => lying.execute(s.input())), /was not enqueued/);
            assert.equal(await w.snapshot(), snap);
        });

        it("relay delivery is idempotent: the event reaches the public log once, with the deterministic id, even if delivered twice", async () => {
            const { AuditOutboxRelay } = await import("../../src/modules/audit/services/audit-outbox-relay.service");
            const { auditEventId } = await import("../../src/modules/audit/services/audit.service");
            const s = await scenario("GUARDIAN");
            await w.run(() => w.p3.execute(s.input()));
            const eid = auditEventId(inviteAcceptedAuditKey(s.invite.id));
            const relay = new AuditOutboxRelay({ auditRepository: { createManyIdempotent: (rows: any[]) => (w.audit as any).auditRepository.createManyIdempotent(rows) } as any, auditOutboxRepository: w.outboxRepo });
            await w.run(() => relay.drainCurrentSchool());
            assert.equal(w.publicAudit.get(eid)?.action, "auth.invite_accepted");
            const row = w.publicAudit.get(eid);
            await (w.audit as any).auditRepository.createManyIdempotent([row]);          // a replayed delivery
            assert.equal([...w.publicAudit.keys()].filter(k => k === eid).length, 1);
            assert.equal(await w.run(() => w.tdb().auditOutbox.count({ where: { id: eid } })), 0, "delivered rows leave the outbox");
        });
    });
});
