"use client";

import { useState } from "react";
import { LogIn, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { superAdminApi } from "../services/super-admin.api";
import { isSafeSchoolUrl } from "@/lib/auth/safe-url";
import { ApiErrorResponse } from "@/types/api-response";

export function ImpersonateButton({ schoolId }: { schoolId: string; subdomain?: string }) {
	const [loading, setLoading] = useState(false);
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");

	async function handleImpersonate() {
		setLoading(true);
		try {
			const res = await superAdminApi.impersonateSchool(schoolId, reason.trim());
			if (!res.success) {
				toast.error(res.message);
				return;
			}
			// The API returns the school's own address with a one-time, 60-second ticket (never a token in the URL).
			const { redirectUrl } = res.data;
			if (!isSafeSchoolUrl(redirectUrl)) {
				toast.error("The school's address is not valid.");
				return;
			}
			window.location.href = redirectUrl;
		} catch (err) {
			const apiErr = err as ApiErrorResponse;
			toast.error(apiErr.message || "Couldn't start impersonation");
		} finally {
			setLoading(false);
		}
	}

	return (
		<>
			<Button size="sm" variant="ghost" className="gap-1" onClick={() => setOpen(true)}>
				<LogIn className="size-3" /> Impersonate
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Why do you need to enter this school?</DialogTitle>
					</DialogHeader>
					<Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="At least 10 characters. This is recorded in the audit log." aria-label="Reason" />
					<DialogFooter>
						<Button onClick={handleImpersonate} disabled={loading || reason.trim().length < 10}>
							{loading && <Loader2 className="size-3.5 animate-spin" />} Enter school
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
