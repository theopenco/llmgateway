"use client";

import { useQueryClient } from "@tanstack/react-query";
import { CircleCheck, Loader2 } from "lucide-react";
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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";
import { notesQueryKey } from "@/lib/org-notes";

interface UnblockOrgButtonProps {
	orgId: string;
	orgName: string;
	variant?: "icon" | "full";
}

/**
 * Unblocks in one action: the organization, the organizations blocked with
 * it, and the members its block deactivated, with their visible reason
 * cleared. Members deactivated for another reason stay deactivated.
 */
export function UnblockOrgButton({
	orgId,
	orgName,
	variant = "full",
}: UnblockOrgButtonProps) {
	const router = useRouter();
	const $api = useApi();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [comment, setComment] = useState("");
	const mutation = $api.useMutation(
		"post",
		"/admin/organizations/{orgId}/unblock",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				void queryClient.invalidateQueries({
					queryKey: notesQueryKey($api, orgId),
				});
				router.refresh();
			},
		},
	);
	const loading = mutation.isPending;
	const result = mutation.isSuccess ? mutation.data : null;
	const error = mutation.isError
		? apiErrorMessage(mutation.error, "Failed to unblock organization")
		: null;

	const handleOpenChange = (next: boolean) => {
		if (loading) {
			return;
		}
		setOpen(next);
		if (!next) {
			mutation.reset();
			setComment("");
		}
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<Tooltip>
				<TooltipTrigger asChild>
					<span className="inline-flex">
						<DialogTrigger asChild>
							{variant === "full" ? (
								<Button variant="outline" size="sm">
									<CircleCheck className="mr-1.5 h-4 w-4" />
									Unblock
								</Button>
							) : (
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label="Unblock organization"
									className="text-emerald-600 hover:text-emerald-600"
								>
									<CircleCheck className="h-4 w-4" />
								</Button>
							)}
						</DialogTrigger>
					</span>
				</TooltipTrigger>
				<TooltipContent className="max-w-xs">
					Unblock the organization and the members its block deactivated
				</TooltipContent>
			</Tooltip>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Unblock {orgName}?</DialogTitle>
					<DialogDescription>
						Re-activates the organization, the organizations blocked with it,
						and the members the block deactivated, and clears the reason they
						see. Members deactivated for another reason stay deactivated.
						Cancelled subscriptions are not restored.
					</DialogDescription>
				</DialogHeader>
				{result ? (
					<p className="text-sm" role="status">
						{result.message}
					</p>
				) : (
					<div className="space-y-2">
						<Label htmlFor={`unblock-${orgId}-comment`}>
							Internal comment (admins only)
						</Label>
						<Textarea
							id={`unblock-${orgId}-comment`}
							value={comment}
							onChange={(event) => setComment(event.target.value)}
							maxLength={4000}
							disabled={loading}
							placeholder="Why the block is lifted, e.g. false positive after review."
						/>
					</div>
				)}
				{error && (
					<p className="text-sm text-destructive" role="alert">
						{error}
					</p>
				)}
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => handleOpenChange(false)}
						disabled={loading}
					>
						{result ? "Close" : "Cancel"}
					</Button>
					{!result && (
						<Button
							onClick={() =>
								mutation.mutate({
									params: { path: { orgId } },
									body: { internalComment: comment.trim() },
								})
							}
							disabled={loading || !comment.trim()}
						>
							{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
							Unblock
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
