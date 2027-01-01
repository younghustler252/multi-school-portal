export type ReportCardStatus = "draft" | "published" | "sent";
export type ReportCardTemplate = "classic" | "modern" | "minimal" | "custom_letterhead";

export interface TemplateAssignment {
	id: string;
	scopeType: "branch" | "level" | "class";
	scopeId: string;
	termId: string;
	templateKey: string;
}
