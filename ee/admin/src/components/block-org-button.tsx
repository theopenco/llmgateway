"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldBan } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import {
	BlockDetailsFields,
	blockDetailsComplete,
	EMPTY_BLOCK_DETAILS,
	type BlockDetails,
} from "@/components/block-details-fields";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";
import { getPositiveCreditBalance } from "@/lib/org-deletion";
import { notesQueryKey } from "@/lib/org-notes";

interface BlockOrgButtonProps {
	orgId: string;
	orgName: string;
	/**
	 * The organization's balance. A positive one needs a second confirmation in
	 * the dialog, and blocking forfeits it.
	 */
	credits?: string | null;
	variant?: "icon" | "full";
}

export function BlockOrgButton({
	orgId,
	orgName,
	credits,
	variant = "icon",
}: BlockOrgButtonProps) {
	const router = useRouter();
	const $api = useApi();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [details, setDetails] = useState<BlockDetails>(EMPTY_BLOCK_DETAILS);
	const [creditsConfirmed, setCreditsConfirmed] = useState(false);
	const creditBalance = getPositiveCreditBalance(credits);
	const actionTitle =
		"Block organization, deactivate every member, and cancel all subscriptions";

	const blockMutation = $api.useMutation(
		"post",
		"/admin/organizations/{orgId}/block",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				void queryClient.invalidateQueries({
					queryKey: notesQueryKey($api, orgId),
				});
				setOpen(false);
				setDetails(EMPTY_BLOCK_DETAILS);
				setCreditsConfirmed(false);
				router.refresh();
			},
		},
	);
	const loading = blockMutation.isPending;
	const error = blockMutation.isError
		? apiErrorMessage(blockMutation.error, "Failed to block organization")
		: null;

	const handleConfirm = () => {
		if (!details.category) {
			return;
		}
		blockMutation.mutate({
			params: { path: { orgId } },
			body: {
				category: details.category,
				internalComment: details.internalComment.trim(),
				reason: details.reason,
				// The balance shown in the dialog; the API refuses if it changed.
				confirmForfeitCredits:
					creditBalance !== null ? (credits ?? undefined) : undefined,
			},
		});
	};

	// Every close path (overlay, Escape, Cancel) clears the details and the
	// forfeit confirmation.
	const handleOpenChange = (next: boolean) => {
		if (loading) {
			return;
		}
		setOpen(next);
		if (!next) {
			blockMutation.reset();
			setDetails(EMPTY_BLOCK_DETAILS);
			setCreditsConfirmed(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<Tooltip>
				<TooltipTrigger asChild>
					<span className="inline-flex">
						<DialogTrigger asChild>
							{variant === "full" ? (
								<Button
									variant="destructive"
									size="sm"
									aria-label="Block account"
								>
									<ShieldBan className="mr-1.5 h-4 w-4" />
									Block account
								</Button>
							) : (
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label="Block account"
									className="text-destructive hover:text-destructive"
								>
									<ShieldBan className="h-4 w-4" />
								</Button>
							)}
						</DialogTrigger>
					</span>
				</TooltipTrigger>
				<TooltipContent className="max-w-xs">{actionTitle}</TooltipContent>
			</Tooltip>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Block this account?</DialogTitle>
					<DialogDescription asChild>
						<div className="space-y-3 text-sm text-muted-foreground">
							<p>
								You are about to block <strong>{orgName}</strong>. This will:
							</p>
							<ul className="list-disc space-y-1 pl-5">
								<li>
									Immediately cancel every active Stripe subscription on this
									organization (DevPass and any pro subscription).
								</li>
								<li>
									Mark the organization as deleted so gateway requests are
									rejected.
								</li>
								<li>
									Deactivate all members and sign them out of every session.
								</li>
								<li>
									Block every other organization that only these members belong
									to, unless it still holds credits.
								</li>
							</ul>
							<p>
								This action is intended for confirmed abuse (duplicate cards,
								key sharing, fraud). Sign-in addresses are kept. Unblocking
								later reactivates the members this block deactivated; cancelled
								subscriptions stay cancelled.
							</p>
						</div>
					</DialogDescription>
				</DialogHeader>

				<BlockDetailsFields
					idPrefix={`block-${orgId}`}
					value={details}
					onChange={setDetails}
					disabled={loading}
				/>

				{creditBalance !== null && (
					<div className="space-y-3 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm">
						<p>
							This organization still holds <strong>{creditBalance}</strong> in
							credits. Blocking forfeits the balance; it is not refunded.
						</p>
						<div className="flex items-center gap-3">
							<Checkbox
								id="block-confirm-credits"
								checked={creditsConfirmed}
								onCheckedChange={setCreditsConfirmed}
								disabled={loading}
							/>
							<Label htmlFor="block-confirm-credits">
								Block anyway and forfeit {creditBalance}
							</Label>
						</div>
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
						Cancel
					</Button>
					<Button
						variant="destructive"
						onClick={handleConfirm}
						disabled={
							loading ||
							!blockDetailsComplete(details) ||
							(creditBalance !== null && !creditsConfirmed)
						}
					>
						{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
						Yes, block account
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
