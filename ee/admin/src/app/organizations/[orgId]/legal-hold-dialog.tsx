"use client";

import { Loader2, Scale } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

interface LegalHoldDialogProps {
	orgId: string;
	orgName: string;
	legalHoldUntil: string | null;
}

// Mirrors the API's ceiling on how far ahead a hold can be set.
const MAX_YEARS_AHEAD = 10;

function yearsAfter(from: Date, years: number): Date {
	const next = new Date(from);
	next.setUTCFullYear(next.getUTCFullYear() + years);
	return next;
}

/** One year past `from`, capped at the API ceiling. */
function defaultHoldDate(from: Date, now: Date): string {
	const proposed = yearsAfter(from, 1);
	const max = yearsAfter(now, MAX_YEARS_AHEAD);
	return (proposed > max ? max : proposed).toISOString().slice(0, 10);
}

/** Places or extends the organization's legal hold; never shortens it. */
export function LegalHoldDialog({
	orgId,
	orgName,
	legalHoldUntil,
}: LegalHoldDialogProps) {
	const router = useRouter();
	const $api = useApi();
	const [open, setOpen] = useState(false);
	const [until, setUntil] = useState("");
	const [reason, setReason] = useState("");

	const mutation = $api.useMutation(
		"post",
		"/admin/organizations/{orgId}/legal-hold",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setOpen(false);
				router.refresh();
			},
		},
	);
	const error = mutation.isError
		? apiErrorMessage(mutation.error, "Failed to extend the legal hold")
		: null;

	const handleOpenChange = (next: boolean) => {
		// A pending request must not close a later editing session.
		if (mutation.isPending) {
			return;
		}
		if (next) {
			mutation.reset();
			const current = legalHoldUntil ? new Date(legalHoldUntil) : null;
			const now = new Date();
			setUntil(defaultHoldDate(current && current > now ? current : now, now));
			setReason("");
		}
		setOpen(next);
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogTrigger asChild>
				<Button variant="outline" size="sm">
					<Scale className="mr-1.5 h-4 w-4" />
					{legalHoldUntil ? "Extend legal hold" : "Place legal hold"}
				</Button>
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Legal hold</DialogTitle>
					<DialogDescription>
						While {orgName} is on hold, retention cleanup keeps its logs,
						flagged payloads and batch files, and the organization and its
						members&apos; accounts cannot be deleted. A hold can only be
						extended; it lapses on its end date.
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						mutation.mutate({
							params: { path: { orgId } },
							body: {
								until: new Date(`${until}T00:00:00Z`).toISOString(),
								reason: reason.trim(),
							},
						});
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="legal-hold-until">Hold until (UTC)</Label>
						<Input
							id="legal-hold-until"
							type="date"
							required
							value={until}
							onChange={(event) => setUntil(event.target.value)}
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="legal-hold-reason">Reason</Label>
						<Textarea
							id="legal-hold-reason"
							required
							maxLength={500}
							value={reason}
							onChange={(event) => setReason(event.target.value)}
							placeholder="e.g. preservation request reference"
						/>
					</div>
					{error ? <p className="text-sm text-destructive">{error}</p> : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setOpen(false)}
							disabled={mutation.isPending}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={mutation.isPending || !until || reason.trim() === ""}
						>
							{mutation.isPending && (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							)}
							Save
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
