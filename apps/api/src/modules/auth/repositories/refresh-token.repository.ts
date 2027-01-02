import { Prisma } from "../../../generated/public/client";
import { RefreshTokenEntity } from "../domain/auth.entity";

export interface IRefreshTokenRepository {
    /** `tx`: persist inside the caller's public transaction (R4.1.2D, P5). Omitted = the unchanged default behaviour used by login, refresh and every other flow. */
    create(data: Prisma.RefreshTokenUncheckedCreateInput, tx?: Prisma.TransactionClient): Promise<RefreshTokenEntity>;
    findById(id: string): Promise<RefreshTokenEntity | null>;
    revokeIfActive(id: string, replacedById: string | null): Promise<boolean>;
    revokeFamily(familyId: string): Promise<void>;
    revokeAllForUser(userId: string): Promise<void>;
    revokeForMembership(membershipId: string): Promise<void>;
    listActiveForUser(userId: string): Promise<RefreshTokenEntity[]>;
    deleteExpired(): Promise<void>;
}
