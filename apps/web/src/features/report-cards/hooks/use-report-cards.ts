import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { GenerateReportCardsRequest, ListReportCardsQueryRequest, PublishReportCardsRequest, ReportCardRemarksRequest } from "@schoolos/contracts";
import { reportCardApi } from "../services/report-card.api";

/* Staff work on the real contracts only: list a class, generate drafts, edit remarks, publish approved cards. Review, approval and release run in the Report desk. */
export function useClassReportCards(params: Partial<ListReportCardsQueryRequest> & { classId?: string; termId?: string }, enabled: boolean) {
	return useQuery({
		queryKey: ["report-cards", "class", params],
		queryFn: async () => {
			const res = await reportCardApi.listForClass({ page: 1, limit: 100, ...params });
			if (!res.success) throw res;
			return { cards: res.data, meta: res.meta };
		},
		enabled,
	});
}

export function useStaffReportCardDetail(id: string | null) {
	return useQuery({
		queryKey: ["report-cards", "detail", id],
		queryFn: async () => {
			const res = await reportCardApi.getReleased(id as string);
			if (!res.success) throw res;
			return res.data;
		},
		enabled: !!id,
	});
}

export function useGenerateClassReportCards() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (data: GenerateReportCardsRequest) => {
			const res = await reportCardApi.generate(data);
			if (!res.success) throw res;
			return res.data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["report-cards"] }),
	});
}

export function usePublishReportCards() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (data: PublishReportCardsRequest) => {
			const res = await reportCardApi.publish(data);
			if (!res.success) throw res;
			return res.data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["report-cards"] }),
	});
}

export function useSaveReportCardRemarks() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ id, ...data }: { id: string } & ReportCardRemarksRequest) => {
			const res = await reportCardApi.saveRemarks(id, data);
			if (!res.success) throw res;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["report-cards"] }),
	});
}

export function useTemplateAssignments(enabled = true) {
	return useQuery({
		queryKey: ["report-card-template-assignments"],
		queryFn: async () => {
			const res = await reportCardApi.listTemplateAssignments();
			if (!res.success) throw res;
			return res.data;
		},
		enabled,
	});
}

export function useSaveTemplateAssignment() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (data: Parameters<typeof reportCardApi.putTemplateAssignment>[0]) => {
			const res = await reportCardApi.putTemplateAssignment(data);
			if (!res.success) throw res;
			return res.data;
		},
		onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["report-card-template-assignments"] }); },
	});
}

export function useRemoveTemplateAssignment() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (id: string) => {
			const res = await reportCardApi.removeTemplateAssignment(id);
			if (!res.success) throw res;
		},
		onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["report-card-template-assignments"] }); },
	});
}
