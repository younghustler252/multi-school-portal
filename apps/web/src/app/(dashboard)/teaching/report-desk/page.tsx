import { Suspense } from "react";
import { ReportDeskPage } from "@/features/report-desk/components/report-desk-page";

export default function Page() {
	return (
		<Suspense>
			<ReportDeskPage />
		</Suspense>
	);
}
