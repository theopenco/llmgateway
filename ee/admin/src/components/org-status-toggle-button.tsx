"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Ban, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import {
	BlockDetailsFields,
	blockDetailsComplete,
	EMPTY_BLOCK_DETAILS,
	type BlockDetails,
} from "@/components/block-details-fields";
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
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnblockOrgButton } from "@/components/unblock-org-button";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";
import { ORG_NOTES_QUERY_KEY } from "@/lib/org-notes";

interface OrgStatusToggleButtonProps {
	orgId: string;
	orgName: string;
	currentStatus: "active" | "deleted" | string | null | undefined;
	/**
	 * Why disabling is refused, surfaced as the tooltip. Set when the
	 * organization still has credits. Only gates the disable direction —
	 * re-enabling an already-disabled organization is always allowed.
	 */
	disableBlockedReason?: string | null;
}

export function OrgStatusToggleButton({
	currentStatus,
	...props
}: OrgStatusToggleButtonProps) {
	return currentStatus === "deleted" ? (
		<UnblockOrgButton orgId={props.orgId} orgName={props.orgName} />
	) : (
		<DisableOrgButton {...props} />
	);
}

/** Disabling needs an internal category and comment. */
function DisableOrgButton({
	orgId,
	orgName,
	disableBlockedReason,
}: Omit<OrgStatusToggleButtonProps, "currentStatus">) {
	const $api = useApi();
	const router = useRouter();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [details, setDetails] = useState<BlockDetails>(EMPTY_BLOCK_DETAILS);
	const mutation = $api.useMutation(
		"patch",
		"/admin/organizations/{orgId}/status",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				void queryClient.invalidateQueries({
					queryKey: ORG_NOTES_QUERY_KEY,
				});
				setOpen(false);
				setDetails(EMPTY_BLOCK_DETAILS);
				router.refresh();
			},
		},
	);
	const loading = mutation.isPending;
	const error = mutation.isError
		? apiErrorMessage(mutation.error, "Failed to disable organization")
		: null;

	const blockedReason = disableBlockedReason ?? null;
	const handleOpenChange = (next: boolean) => {
		if (loading) {
			return;
		}
		setOpen(next);
		if (!next) {
			mutation.reset();
			setDetails(EMPTY_BLOCK_DETAILS);
		}
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<Tooltip>
				<TooltipTrigger asChild>
					<span className="inline-flex">
						<DialogTrigger asChild>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label="Disable organization"
								disabled={blockedReason !== null}
								className="text-amber-600 hover:text-amber-600"
							>
								<Ban className="h-4 w-4" />
							</Button>
						</DialogTrigger>
					</span>
				</TooltipTrigger>
				<TooltipContent className="max-w-xs">
					{blockedReason ??
						"Disable organization and cancel all subscriptions; member accounts stay active"}
				</TooltipContent>
			</Tooltip>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Disable {orgName}?</DialogTitle>
					<DialogDescription>
						All Stripe subscriptions are cancelled and gateway requests are
						rejected with HTTP 410. Member accounts stay active.
					</DialogDescription>
				</DialogHeader>
				<BlockDetailsFields
					idPrefix={`disable-${orgId}`}
					value={details}
					onChange={setDetails}
					disabled={loading}
					showReason={false}
				/>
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
						Cancel
					</Button>
					<Button
						variant="destructive"
						onClick={() => {
							if (!details.category) {
								return;
							}
							mutation.mutate({
								params: { path: { orgId } },
								body: {
									status: "deleted",
									category: details.category,
									internalComment: details.internalComment.trim(),
								},
							});
						}}
						disabled={loading || !blockDetailsComplete(details)}
					>
						{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
						Disable organization
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
