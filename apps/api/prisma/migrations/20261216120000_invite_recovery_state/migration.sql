-- R4.1.2A: durable invitation-acceptance state (R4.1.1 recovery design, sections 6 and 8).
--
-- ADDITIVE ONLY. Nothing is dropped, renamed, retyped or rewritten except the single idempotent backfill below.
-- The legacy "accepted" / "acceptedAt" columns are kept and remain authoritative for the legacy accept flow.
-- Adding a column with a constant default is a metadata-only change on PostgreSQL 11+, so no table rewrite or long lock.

-- CreateEnum
CREATE TYPE "InvitePhase" AS ENUM ('PENDING', 'CLAIMED', 'USER_READY', 'COMPLETED');

-- AlterTable
ALTER TABLE "Invite"
    ADD COLUMN "phase"          "InvitePhase" NOT NULL DEFAULT 'PENDING',
    ADD COLUMN "claimToken"     TEXT,
    ADD COLUMN "claimedAt"      TIMESTAMP(3),
    ADD COLUMN "claimExpiresAt" TIMESTAMP(3),
    ADD COLUMN "claimAttempts"  INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "acceptedUserId" TEXT,
    ADD COLUMN "completedAt"    TIMESTAMP(3),
    ADD COLUMN "lastError"      TEXT;

-- CreateIndex
CREATE INDEX "Invite_phase_claimExpiresAt_idx" ON "Invite"("phase", "claimExpiresAt");

-- BACKFILL (idempotent; safe to re-run): every invite the legacy flow already marked accepted is COMPLETED.
-- This keeps the invariant  accepted = true <=> phase = 'COMPLETED'  that the legacy claim/unclaim now also maintain.
-- Known limit: a row a legacy request had claimed but never finished (crash) is indistinguishable from a finished one;
-- that ambiguity pre-exists (finding R1 of R4.1.1) and is reported by the read-only audit queries in the implementation notes.
UPDATE "Invite"
SET    "phase"       = 'COMPLETED',
       "completedAt" = COALESCE("acceptedAt", "createdAt")
WHERE  "accepted" = true
  AND  "phase" = 'PENDING';

-- Defence in depth: the state machine's structural invariants are enforced by the database as well as by the code.
-- (Prisma does not model CHECK constraints; they are ignored by its drift detection and documented here instead.)
--   * a live claim always has an owner token and a lease end
--   * USER_READY always names its user; PENDING and CLAIMED never do (acceptedUserId is write-once at USER_READY)
ALTER TABLE "Invite"
    ADD CONSTRAINT "Invite_claim_state_chk"
        CHECK ("phase" NOT IN ('CLAIMED', 'USER_READY') OR ("claimToken" IS NOT NULL AND "claimExpiresAt" IS NOT NULL)),
    ADD CONSTRAINT "Invite_accepted_user_chk"
        CHECK (("phase" <> 'USER_READY' OR "acceptedUserId" IS NOT NULL)
           AND ("phase" NOT IN ('PENDING', 'CLAIMED') OR "acceptedUserId" IS NULL));
