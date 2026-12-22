/*
| Sanitised, bounded text for P6 logs (R4.1.2E). Provider and queue errors can carry the recipient address, a connection string or credentials, so only the
| error CLASS and a redacted, length-limited message are ever logged; never an email body, token, claim token or password.
*/
const EMAIL = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_WITH_SECRET = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"')]+/gi;
const LONG_TOKEN = /\b[A-Za-z0-9_\-]{32,}\b/g;
export const LOG_MESSAGE_LIMIT = 200;

export function sanitizeForLog(err: unknown): string {
    const cls = err instanceof Error ? err.constructor.name || "Error" : typeof err;
    const raw = err instanceof Error ? err.message : String(err);
    const clean = raw.replace(EMAIL, "[email]").replace(URL_WITH_SECRET, "[url]").replace(LONG_TOKEN, "[redacted]").replace(/\s+/g, " ").trim();
    return `${cls}: ${clean.length > LOG_MESSAGE_LIMIT ? clean.slice(0, LOG_MESSAGE_LIMIT) + "…" : clean}`;
}
