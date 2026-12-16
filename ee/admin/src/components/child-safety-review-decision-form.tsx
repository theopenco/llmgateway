"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

type Status = "open" | "suspended" | "dismissed" | "restored";

export function ChildSafetyReviewDecisionForm({
	id,
	status,
	autoSuspended,
}: {
	id: string;
	status: Status;
	autoSuspended: boolean;
}) {
	const router = useRouter();
	const $api = useApi();
	const [note, setNote] = useState("");
	const options = {
		meta: { inlineError: true },
		onSuccess: () => {
			setNote("");
			router.refresh();
		},
	};
	const suspend = $api.useMutation(
		"post",
		"/admin/content-filter/child-safety-review/{id}/suspend",
		options,
	);
	const dismiss = $api.useMutation(
		"post",
		"/admin/content-filter/child-safety-review/{id}/dismiss",
		options,
	);
	const restore = $api.useMutation(
		"post",
		"/admin/content-filter/child-safety-review/{id}/restore",
		options,
	);
	const pending = suspend.isPending || dismiss.isPending || restore.isPending;
	const failed = [suspend, dismiss, restore].find((m) => m.isError);
	const error = failed
		? apiErrorMessage(failed.error, "Failed to save the decision")
		: null;
	const params = { path: { id } };
	const trimmed = note.trim();

	if (status === "dismissed" || status === "restored") {
		return (
			<p className="text-sm text-muted-foreground">
				This case is closed. New hits open a new case.
			</p>
		);
	}

	return (
		<div className="flex flex-col gap-3">
			<Label htmlFor="child-safety-review-note">
				Reviewer note{status === "open" ? " (required to dismiss)" : ""}
			</Label>
			<Textarea
				id="child-safety-review-note"
				maxLength={2000}
				value={note}
				disabled={pending}
				onChange={(event) => setNote(event.target.value)}
			/>
			<div className="flex flex-wrap gap-2">
				{status === "open" ? (
					<>
						<Button
							variant="destructive"
							disabled={pending}
							onClick={() =>
								suspend.mutate({
									params,
									body: trimmed ? { note: trimmed } : {},
								})
							}
						>
							Confirm and suspend
						</Button>
						<Button
							variant="outline"
							disabled={pending || trimmed === ""}
							onClick={() =>
								dismiss.mutate({ params, body: { note: trimmed } })
							}
						>
							{autoSuspended ? "Dismiss and restore" : "Dismiss"}
						</Button>
					</>
				) : (
					<Button
						variant="outline"
						disabled={pending}
						onClick={() =>
							restore.mutate({
								params,
								body: trimmed ? { note: trimmed } : {},
							})
						}
					>
						Restore organization
					</Button>
				)}
			</div>
			<p className="text-xs text-muted-foreground">
				Suspending rejects every API key of the organization within seconds and
				emails its owners a neutral notice. Every decision is audit-logged.
			</p>
			{error ? <p className="text-sm text-destructive">{error}</p> : null}
		</div>
	);
}
