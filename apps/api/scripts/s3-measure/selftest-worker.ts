/* A worker-shaped child that only starts the app's real browser. Used by the preflight and tests to prove kill cleanup. No Redis, DB or network. */
import { browserService } from "../../src/infrastructure/pdf/browser.service";

void (async () => {
	await browserService.renderHtmlToPdf("<p>self-test</p>");
	process.on("message", (m: { type?: string }) => { if (m.type === "stop") void browserService.shutdown().finally(() => process.exit(0)); });
	process.on("disconnect", () => { void browserService.shutdown().finally(() => process.exit(0)); });
	process.send?.({ type: "ready" });
})().catch(e => { console.error((e as Error).message); process.exit(1); });
