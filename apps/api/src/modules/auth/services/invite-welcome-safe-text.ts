/*
| P6 LOG HYGIENE (R4.1.2E). Every failure or skip the welcome path logs goes through here: a class name and a bounded message, with the claim token and
| any caller-named secret replaced, e-mail addresses masked, and anything that looks like a token or a signed JWT removed. A provider or Redis error can
| echo a recipient address or a connection string, so nothing from an error is logged or stored (BullMQ keeps `failedReason` in Redis) without passing here.
*/
const EMAIL     = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+/g;
const JWT       = /eyJ[\w-]+\.[\w-]+\.[\w-]*/g;
const LONG_TOKEN = /[A-Za-z0-9_-]{32,}/g;
const MAX_LENGTH = 200;

export function safeFailureText(err: unknown, secrets: ReadonlyArray<string | null | undefined> = []): string {
    const name = typeof err === "object" && err !== null && typeof (err as { constructor?: { name?: unknown } }).constructor?.name === "string"
        ? (err as { constructor: { name: string } }).constructor.name : "Error";
    let text = String((err as { message?: unknown } | null)?.message ?? err ?? "");
    for (const s of secrets) if (s) text = text.split(s).join("[redacted]");
    text = text.replace(JWT, "[redacted]").replace(EMAIL, "[email]").replace(LONG_TOKEN, "[redacted]").replace(/\s+/g, " ").trim();
    return `${name}: ${text}`.slice(0, MAX_LENGTH);
}
