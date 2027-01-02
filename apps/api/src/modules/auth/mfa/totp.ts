// RFC 6238 TOTP (SHA-1, 6 digits, 30 s), the parameters every authenticator app supports.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const TOTP_STEP_SECONDS = 30;

export function base32Encode(bytes: Buffer): string {
    let bits = 0, value = 0, out = "";
    for (const b of bytes) {
        value = (value << 8) | b; bits += 8;
        while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    return bits ? out + ALPHABET[(value << (5 - bits)) & 31] : out;
}

export function base32Decode(text: string): Buffer {
    let bits = 0, value = 0;
    const out: number[] = [];
    for (const c of text.toUpperCase().replace(/[\s=]/g, "")) {
        const i = ALPHABET.indexOf(c);
        if (i < 0) throw new Error("invalid base32");
        value = (value << 5) | i; bits += 5;
        if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return Buffer.from(out);
}

export const newTotpSecret = (): string => base32Encode(randomBytes(20));
export const totpStep = (now = Date.now()): number => Math.floor(now / 1000 / TOTP_STEP_SECONDS);

export function totpCode(secret: string, step: number, digits = 6): string {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const mac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
    const offset = mac[mac.length - 1] & 15;
    return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, "0");
}

/** The time step the code belongs to (one step of clock drift either way), or null. The caller must refuse a step already used. */
export function matchTotp(secret: string, code: string, now = Date.now()): number | null {
    if (!/^\d{6}$/.test(code)) return null;
    const current = totpStep(now);
    for (const step of [current, current - 1, current + 1]) {
        if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code))) return step;
    }
    return null;
}

export const otpauthUri = (secret: string, account: string, issuer: string): string =>
    `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
