import type { LoginResult, Persona } from "@/lib/auth/session-types";

/*
|--------------------------------------------------------------------------
| USER RESPONSE
| Mirrors backend: UserEntity.toResponse() — field for field
|--------------------------------------------------------------------------
*/


/*
|--------------------------------------------------------------------------
| LOGIN + REFRESH
| Mirrors backend: LoginDto, RefreshTokenDto
|--------------------------------------------------------------------------
*/

export interface LoginDto {
	email: string;
	password: string;
	/** Second step of a persona selection: the chosen persona, with the same credentials. */
	persona?: Persona;
}

export interface RefreshTokenDto {
	refreshToken?: string; // optional — usually comes from httpOnly cookie
}
export interface AuthTokens {
	accessToken: string;
	refreshToken: string;
}

export type LoginResponseData = LoginResult;
export interface RegisterResponseData {
	message: string;
	subdomain: string;
}
export interface VerifyEmailResponseData {
	message: string;
}

/*
|--------------------------------------------------------------------------
| OTP — EMAIL VERIFICATION
| Mirrors backend: VerifyEmailDto, ResendOtpDto
|--------------------------------------------------------------------------
*/

export interface VerifyEmailDto {
	email: string;
	otp: string; // 6 digits
}

export interface ResendOtpDto {
	email: string;
	type?: "email_verification" | "password_reset"; // API default: email_verification
}

/*
|--------------------------------------------------------------------------
| PASSWORD FLOWS
| Mirrors backend: ForgotPasswordDto, ResetPasswordDto, ChangePasswordDto
|--------------------------------------------------------------------------
*/

export interface ForgotPasswordDto {
	email: string;
}

export interface ResetPasswordDto {
	email: string;
	otp: string;
	newPassword: string;
	confirmPassword: string;
}

/*
|--------------------------------------------------------------------------
| REGISTER (SCHOOL SIGNUP)
| Mirrors backend: RegisterDto exactly
|--------------------------------------------------------------------------
*/

export type SchoolCategory = "primary" | "secondary" | "primary_secondary";
export type SchoolOwnership = "private" | "public" | "mission" | "international";

export interface RegisterDto {
	// School info
	schoolName: string;
	subdomain: string;
	schoolEmail: string;
	schoolPhone?: string;
	schoolCategory: SchoolCategory;
	schoolOwnership: SchoolOwnership;
	state?: string;
	city?: string;

	// Admin info
	firstName: string;
	lastName: string;
	email: string;
	password: string;
	phone?: string;
}


/** New accounts send names and confirmPassword; existing accounts send only their current password. */
export interface AcceptInviteDto {
	token: string;
	password: string;
	firstName?: string;
	lastName?: string;
	confirmPassword?: string;
	phone?: string;
}

/*
| POST /auth/invite/validate. A successful answer IS the eligibility decision: `expiresAt` may be in the past for an
| acceptance that was already started, so it must never be used on its own to refuse the invitation.
*/
export interface InvitePreview {
	email: string;
	persona: "STAFF" | "STUDENT" | "GUARDIAN";
	roleName: string;
	schoolName: string;
	accountExists: boolean;
	expiresAt: string;
}
export type MfaSignedIn = Extract<LoginResult, { status: "AUTHENTICATED" }>;
export interface MfaEnrolStart { secret: string; otpauthUri: string }
