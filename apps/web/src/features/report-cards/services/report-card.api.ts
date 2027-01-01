import { API } from "@/lib/api/api-client";
import { fetchReportPdf, type DocumentState } from "./report-pdf-flow";
import { ApiResponse } from "@/types/api-response";
import type { ReportCardDetail, ReportCardHistory, ReportCardListItem } from "@schoolos/contracts";
import {
	ReportCardResponseData,
	GenerateReportCardDto,
	BulkGenerateReportCardDto,
	UpdateReportCardDto,
	ListReportCardsParams,
	PublishReportCardsDto,
	BulkGenerateJobStatus,
	ReportCardDetailResponseData,
} from "../types/report-card.types";
import type { TemplateAssignment } from "../types/report-card.types";

const revisionQuery = (revision?: number) => (revision ? `?revision=${revision}` : "");

export const reportCardApi = {

	list: (params: ListReportCardsParams): Promise<ApiResponse<ReportCardResponseData[]>> =>
		API.get("/report-cards", { params }),

	getById: (id: string): Promise<ApiResponse<ReportCardDetailResponseData>> =>
		API.get(`/report-cards/${id}`),

	generate: (data: GenerateReportCardDto): Promise<ApiResponse<ReportCardResponseData>> =>
		API.post("/report-cards", data),

	bulkGenerate: (data: BulkGenerateReportCardDto): Promise<ApiResponse<{ message: string; jobId: string }>> =>
		API.post("/report-cards/bulk", data),

	getBulkStatus: (jobId: string): Promise<ApiResponse<BulkGenerateJobStatus>> =>
		API.get(`/report-cards/bulk-status/${jobId}`),

	update: (id: string, data: UpdateReportCardDto): Promise<ApiResponse<ReportCardResponseData>> =>
		API.put(`/report-cards/${id}`, data),

	publish: (data: PublishReportCardsDto): Promise<ApiResponse<null>> =>
		API.post("/report-cards/publish", data),

	send: (id: string): Promise<ApiResponse<null>> =>
		API.post(`/report-cards/${id}/send`),

	getReleased: (id: string, revision?: number): Promise<ApiResponse<ReportCardDetail>> =>
		API.get(`/report-cards/${id}`, { params: revision ? { revision } : undefined }),

	history: (id: string): Promise<ApiResponse<ReportCardHistory>> =>
		API.get(`/report-cards/${id}/history`),

	listReleased: (params: { studentId?: string; termId?: string; limit?: number }): Promise<ApiResponse<ReportCardListItem[]>> =>
		API.get("/report-cards", { params }),

	// `revision` is the released version on screen; without it the API uses the current one.
	requestDocument: async (id: string, revision?: number): Promise<DocumentState> => {
		const res = await API.post<{ state: DocumentState }>(`/report-cards/${id}/document${revisionQuery(revision)}`);
		if (!res.success) throw res;
		return res.data.state;
	},

	documentStatus: async (id: string, revision?: number): Promise<DocumentState> => {
		const res = await API.get<{ state: DocumentState }>(`/report-cards/${id}/document${revisionQuery(revision)}`);
		if (!res.success) throw res;
		return res.data.state;
	},

	downloadPdf: (id: string, revision?: number): Promise<Blob> =>
		fetchReportPdf({
			request: (x) => reportCardApi.requestDocument(x, revision),
			status: (x) => reportCardApi.documentStatus(x, revision),
			download: (x) => API.downloadFile(`/report-cards/${x}/document/download${revisionQuery(revision)}`),
		}, id),

	listTemplateAssignments: (): Promise<ApiResponse<TemplateAssignment[]>> =>
		API.get("/report-cards/template-assignments"),

	putTemplateAssignment: (data: { scopeType: "branch" | "level" | "class"; scopeId: string; termId?: string; templateKey: string }): Promise<ApiResponse<TemplateAssignment>> =>
		API.put("/report-cards/template-assignments", data),

	removeTemplateAssignment: (id: string): Promise<ApiResponse<null>> =>
		API.delete(`/report-cards/template-assignments/${id}`),

};
