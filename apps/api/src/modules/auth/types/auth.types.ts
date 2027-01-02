import type { Scope } from "../../../foundation/access.service";
import { UserEntity } from "../domain/auth.entity";

export type PersonaType = "STAFF" | "STUDENT" | "GUARDIAN";

export interface RequestMeta {
    ip:        string;
    userAgent: string | null;
}

export interface AuthTokens {
    accessToken:  string;
    refreshToken: string;
}

export interface SessionInfo {
    kind:         "school" | "platform";
    schoolId:     string | null;
    membershipId: string | null;
    persona:      PersonaType | null;
}

export interface UserResponseData {
    id:                 string;
    email:              string;
    firstName:          string | null;
    lastName:           string | null;
    phone:              string | null;
    photoUrl:           string | null;
    isEmailVerified:    boolean;
    mustChangePassword: boolean;
}

export interface AuthenticatedResult {
    status:  "AUTHENTICATED";
    user:    UserResponseData;
    session: SessionInfo;
    tokens:  AuthTokens;
}

export type LoginResult =
    | AuthenticatedResult
    | { status: "MFA_REQUIRED";               challenge: string }
    | { status: "MFA_ENROLMENT_REQUIRED";     challenge: string }
    | { status: "PERSONA_SELECTION_REQUIRED"; personas: PersonaType[] }
    | { status: "SCHOOL_REDIRECT";            school: SchoolRef }
    | { status: "SCHOOL_SELECTION_REQUIRED";  schools: SchoolRef[]; suggestedSchoolId: string | null };

/** A school the person can sign in to. `url` is its own address (custom domain when verified). */
export interface SchoolRef { id: string; name: string; url: string }

export interface UserWithPassword extends UserEntity {
    passwordHash: string;
}

// The acting staff member on invite routes
export interface InviteActor {
    userId:       string;
    membershipId: string | null;
    isAdmin:      boolean;
    can:          (permissionKey: string) => boolean;
    /** The inviter's effective scope for a permission (null when not held). Roles are only delegated at or below it. */
    scopeOf:      (permissionKey: string) => Scope | null;
}
