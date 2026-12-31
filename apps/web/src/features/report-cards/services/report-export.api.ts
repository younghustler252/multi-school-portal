import { API } from "@/lib/api/api-client";
import { ApiResponse } from "@/types/api-response";
import type { ReportExportDownload, ReportExportView } from "@schoolos/contracts";

export const reportExportApi = {
	create: (data: { termId: string; classIds: string[] } | { termId: string; all: true }): Promise<ApiResponse<ReportExportView>> =>
		API.post("/report-cards/exports", data),
	status: (id: string): Promise<ApiResponse<ReportExportView>> =>
		API.get(`/report-cards/exports/${encodeURIComponent(id)}`),
	download: (id: string): Promise<ApiResponse<ReportExportDownload>> =>
		API.get(`/report-cards/exports/${encodeURIComponent(id)}/download`),
	retry: (id: string): Promise<ApiResponse<ReportExportView>> =>
		API.post(`/report-cards/exports/${encodeURIComponent(id)}/retry`),
};
