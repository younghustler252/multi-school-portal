import { renderReportCardsHtml, renderReportCardSections } from "./report-card.html";
import { AppError } from "../../shared/errors/domain.errors";

/*
| IMMUTABLE RENDERER VERSIONS (R2.4 W2). A release records the renderer version with its frozen look, and every later render of that revision uses the renderer registered
| under THAT version, not whatever is newest.
| TO CHANGE WHAT IS PRINTED: do not edit a registered renderer. Copy report-card.html.ts to a new file, register it here under the next number and make it current.
| Old entries stay for as long as any released revision names them. tests/report-cards/render-versions.test.ts pins each version's output, so an edit in place fails CI.
| Not covered: the PDF engine (Chromium) and its page options in browser.service. Issued individual documents are stored bytes and are unaffected by either.
*/
export interface ReportRenderer { many: typeof renderReportCardsHtml; sections: typeof renderReportCardSections }

const registry: Record<string, ReportRenderer> = { "1": { many: renderReportCardsHtml, sections: renderReportCardSections } };
let current = "1";

/** The version a NEW release is frozen with, and that live (unfrozen) prints use. */
export const currentRenderVersion = (): string => current;

export function rendererFor(version: string): ReportRenderer {
	const renderer = Object.hasOwn(registry, version) ? registry[version] : undefined;
	// Fail closed: printing with a different implementation would silently change a released report.
	if (!renderer) throw new AppError("This report card was released with a layout this system can no longer print. Please contact support", 409, true, "REPORT_RENDER_VERSION_UNSUPPORTED");
	return renderer;
}

/** Tests only: simulates an application upgrade that ships a newer renderer. Returns the undo. */
export function useRenderVersionForTests(version: string, renderer: ReportRenderer): () => void {
	const previous = current;
	registry[version] = renderer;
	current = version;
	return () => { delete registry[version]; current = previous; };
}
