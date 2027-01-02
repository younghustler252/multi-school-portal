/*
| R4.1.3: a platform token is accepted only when it carries the MFA claims and its user has a confirmed second factor
| (checked in the database on every request). These tests fake permissions, so they need only the user and its factor rows.
| Safe to call from several test files at once: existing rows are left as they are.
*/
export async function enrolPlatformUsers(prisma: any, userIds: string[]): Promise<void> {
    await prisma.user.createMany({ data: userIds.map(id => ({ id, email: `${id}@mfa.example.test`, passwordHash: "not-a-login" })), skipDuplicates: true });
    await prisma.userMfa.createMany({ data: userIds.map(userId => ({ userId, secret: "test-only", confirmedAt: new Date(), firstConfirmedAt: new Date() })), skipDuplicates: true });
}

export const platformClaims = (userId: string, mid: string) => ({ sub: userId, tid: null, mid, mfa: Math.floor(Date.now() / 1000), mfv: 1 });
