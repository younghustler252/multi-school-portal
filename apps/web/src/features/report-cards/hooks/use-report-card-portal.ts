import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth.store";
import { reportCardApi } from "../services/report-card.api";

/*
| The school the person is signed in to. It is part of every query key, so when it changes nothing cached for the old school is shown for the new one.
*/
export function useReportCardScope(): string {
	const profile = useAuthStore((s) => s.profile) as { session?: { schoolId?: string | null; persona?: string | null } } | null;
	return `${profile?.session?.schoolId ?? "none"}:${profile?.session?.persona ?? "none"}`;
}

export function useReleasedReportCards(params: { studentId?: string; termId?: string }, enabled = true) {
	const scope = useReportCardScope();
	return useQuery({
		queryKey: ["report-card-portal", scope, "list", params],
		queryFn: async () => {
			const res = await reportCardApi.listReleased({ ...params, limit: 100 });
			if (!res.success) throw res;
			return res.data;
		},
		enabled,
	});
}

export function useReleasedReport(id: string | null, revision?: number) {
	const scope = useReportCardScope();
	return useQuery({
		queryKey: ["report-card-portal", scope, "report", id, revision ?? "current"],
		queryFn: async () => {
			const res = await reportCardApi.getReleased(id!, revision);
			if (!res.success) throw res;
			return res.data;
		},
		enabled: !!id,
		retry: false,
	});
}
