import { API } from "@/lib/api/api-client";
import { ApiResponse } from "@/types/api-response";
import { EnrichedFeedback, ListFeedbackParams, UpdateFeedbackDto } from "../types/feedback-management.types";

export const feedbackManagementApi = {
	list: (params: ListFeedbackParams): Promise<ApiResponse<EnrichedFeedback[]>> =>
		API.get("/feedback", { params }),

	update: (id: string, data: UpdateFeedbackDto): Promise<ApiResponse<EnrichedFeedback>> => {
		// The API has no general update: a reply goes to /respond (which can set the status too), a status change alone to /status.
		const response = data.response?.trim();
		return response
			? API.patch(`/feedback/${id}/respond`, { response, status: data.status })
			: API.patch(`/feedback/${id}/status`, { status: data.status });
	},
};