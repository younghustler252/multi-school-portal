export type DocumentState = "not_requested" | "pending" | "ready" | "failed";
export interface PdfFlowPorts {
	request(id: string): Promise<DocumentState>;
	status(id: string): Promise<DocumentState>;
	download(id: string): Promise<Blob>;
}
export class PdfNotReadyError extends Error { constructor(public readonly reason: "failed" | "timeout") { super(reason === "failed" ? "The PDF could not be prepared" : "The PDF is still being prepared"); } }

/*
| The issued PDF is created on the first request and prepared in the background: ask for it, check its state until it is ready (or failed), then download the stored file.
| A document that is already ready downloads straight away. Gives up after `maxChecks` checks so the screen never waits forever.
*/
export async function fetchReportPdf(ports: PdfFlowPorts, id: string, opts: { maxChecks?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<Blob> {
	const { maxChecks = 30, intervalMs = 2000, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = opts;
	let state = await ports.request(id);
	for (let i = 0; state !== "ready" && i < maxChecks; i++) {
		if (state === "failed") throw new PdfNotReadyError("failed");
		await sleep(intervalMs);
		state = await ports.status(id);
	}
	if (state === "failed") throw new PdfNotReadyError("failed");
	if (state !== "ready") throw new PdfNotReadyError("timeout");
	return ports.download(id);
}
