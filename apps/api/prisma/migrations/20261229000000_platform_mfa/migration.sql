-- R4.1.3: platform-admin MFA. Additive only. Existing sessions are ended by the separate, audited `mfa:cutover` command.
ALTER TABLE "RefreshToken" ADD COLUMN "mfaVerifiedAt" TIMESTAMP(3), ADD COLUMN "mfaVersion" INTEGER, ADD COLUMN "impersonatorMfaVersion" INTEGER;

CREATE TABLE "UserMfa" (
    "userId" TEXT NOT NULL,
    "secret" TEXT,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "confirmedAt" TIMESTAMP(3),
    "firstConfirmedAt" TIMESTAMP(3),
    "pendingSecret" TEXT,
    "pendingExpiresAt" TIMESTAMP(3),
    "pendingGeneration" INTEGER,
    "mfaVersion" INTEGER NOT NULL DEFAULT 1,
    "lastUsedStep" INTEGER,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "attemptWindowStart" TIMESTAMP(3),
    "lastResetAt" TIMESTAMP(3),
    CONSTRAINT "UserMfa_pkey" PRIMARY KEY ("userId")
);

CREATE TABLE "MfaRecoveryCode" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),
    CONSTRAINT "MfaRecoveryCode_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MfaRecoveryCode_userId_codeHash_key" ON "MfaRecoveryCode"("userId", "codeHash");

CREATE TABLE "MfaEnrolmentGrant" (
    "userId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT,
    CONSTRAINT "MfaEnrolmentGrant_pkey" PRIMARY KEY ("userId")
);

CREATE TABLE "PlatformSecurityState" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "bootstrapTargetUserId" TEXT,
    "grantHash" TEXT,
    "grantExpiresAt" TIMESTAMP(3),
    "grantGeneration" INTEGER NOT NULL DEFAULT 0,
    "bootstrapCompletedAt" TIMESTAMP(3),
    CONSTRAINT "PlatformSecurityState_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PlatformSecurityState_single_row" CHECK ("id" = 1)
);
INSERT INTO "PlatformSecurityState" ("id") VALUES (1);

ALTER TABLE "UserMfa" ADD CONSTRAINT "UserMfa_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MfaRecoveryCode" ADD CONSTRAINT "MfaRecoveryCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MfaEnrolmentGrant" ADD CONSTRAINT "MfaEnrolmentGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
