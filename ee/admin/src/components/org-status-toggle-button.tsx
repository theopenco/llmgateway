"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Ban, CircleCheck, Loader2 } from "lucide-react";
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
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";
import { notesQueryKey } from "@/lib/org-notes";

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
		<ReenableOrgButton orgId={props.orgId} orgName={props.orgName} />
	) : (
		<DisableOrgButton {...props} />
	);
}

function ReenableOrgButton({
	orgId,
	orgName,
}: {
	orgId: string;
	orgName: string;
}) {
	const $api = useApi();
	const router = useRouter();
	const queryClient = useQueryClient();
	const mutation = $api.useMutation(
		"patch",
		"/admin/organizations/{orgId}/status",
		{
			onSuccess: () => {
				void queryClient.invalidateQueries({
					queryKey: notesQueryKey($api, orgId),
				});
				router.refresh();
			},
			meta: { errorMessage: "Failed to update organization status" },
		},
	);

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex">
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Re-enable organization"
						className="text-emerald-600 hover:text-emerald-600"
						disabled={mutation.isPending}
						onClick={() => {
							if (
								confirm(
									`Are you sure you want to re-enable organization "${orgName}"? Organization access will resume. Cancelled subscriptions and deactivated member accounts will not be restored.`,
								)
							) {
								mutation.mutate({
									params: { path: { orgId } },
									body: { status: "active" },
								});
							}
						}}
					>
						{mutation.isPending ? (
							<Loader2 className="h-4 w-4 animate-spin" />
						) : (
							<CircleCheck className="h-4 w-4" />
						)}
					</Button>
				</span>
			</TooltipTrigger>
			<TooltipContent className="max-w-xs">
				Re-enable organization access only; member accounts and subscriptions
				are not restored
			</TooltipContent>
		</Tooltip>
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
					queryKey: notesQueryKey($api, orgId),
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
