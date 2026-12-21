"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Loader2, UserCheck } from "lucide-react";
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
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";
import { HeldMembersNotice, heldMembers } from "@/lib/held-members";
import { notesQueryKey } from "@/lib/org-notes";

interface RestoreMembersButtonProps {
	orgId: string;
	deactivatedMemberCount: number;
}

/**
 * For an organization re-enabled before unblock restored members: reactivates
 * the members its last block deactivated that no other block holds.
 */
export function RestoreMembersButton({
	orgId,
	deactivatedMemberCount,
}: RestoreMembersButtonProps) {
	const router = useRouter();
	const $api = useApi();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [comment, setComment] = useState("");
	const mutation = $api.useMutation(
		"post",
		"/admin/organizations/{orgId}/restore-members",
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
	const held = mutation.isError ? heldMembers(mutation.error) : null;
	const error =
		mutation.isError && !held
			? apiErrorMessage(mutation.error, "Failed to restore members")
			: null;
	const submit = (keepHeldMembers: boolean) =>
		mutation.mutate({
			params: { path: { orgId } },
			body: {
				internalComment: comment.trim(),
				...(keepHeldMembers ? { keepHeldMembers } : {}),
			},
		});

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
			<DialogTrigger asChild>
				<Button variant="outline" size="sm">
					<UserCheck className="mr-1.5 h-4 w-4" />
					Restore blocked members
				</Button>
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Restore blocked members?</DialogTitle>
					<DialogDescription>
						{deactivatedMemberCount} member(s) are still deactivated.
						Reactivates those the last block of this organization deactivated,
						unless another blocked organization holds them, and clears the
						reason they see.
					</DialogDescription>
				</DialogHeader>
				{result ? (
					<p className="text-sm" role="status">
						{result.message}
					</p>
				) : (
					<div className="space-y-2">
						<Label htmlFor={`restore-${orgId}-comment`}>
							Internal comment (admins only)
						</Label>
						<Textarea
							id={`restore-${orgId}-comment`}
							value={comment}
							onChange={(event) => setComment(event.target.value)}
							maxLength={4000}
							disabled={loading}
							placeholder="Why the members are restored, e.g. false positive re-enabled earlier."
						/>
					</div>
				)}
				{error && (
					<p className="text-sm text-destructive" role="alert">
						{error}
					</p>
				)}
				{held && <HeldMembersNotice held={held} />}
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => handleOpenChange(false)}
						disabled={loading}
					>
						{result ? "Close" : "Cancel"}
					</Button>
					{!result && held && (
						<Button
							variant="secondary"
							onClick={() => submit(true)}
							disabled={loading || !comment.trim()}
						>
							{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
							Restore the others
						</Button>
					)}
					{!result && !held && (
						<Button
							onClick={() => submit(false)}
							disabled={loading || !comment.trim()}
						>
							{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
							Restore
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
