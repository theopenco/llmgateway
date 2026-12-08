"use client";

import { Loader2, ShieldBan } from "lucide-react";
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

interface BlockOrgButtonProps {
	orgId: string;
	orgName: string;
	disabled?: boolean;
	/**
	 * Why the button is disabled, surfaced as its tooltip. Set when an
	 * organization still has credits so the admin sees that blocking is refused
	 * on purpose rather than broken.
	 */
	disabledReason?: string;
	variant?: "icon" | "full";
}

export function BlockOrgButton({
	orgId,
	orgName,
	disabled,
	disabledReason,
	variant = "icon",
}: BlockOrgButtonProps) {
	const router = useRouter();
	const $api = useApi();
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");
	const actionTitle =
		"Block organization, deactivate every member, and cancel all subscriptions";

	const blockMutation = $api.useMutation(
		"post",
		"/admin/organizations/{orgId}/block",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setOpen(false);
				setReason("");
				router.refresh();
			},
		},
	);
	const loading = blockMutation.isPending;
	const error = blockMutation.isError
		? apiErrorMessage(blockMutation.error, "Failed to block organization")
		: null;

	const handleConfirm = () => {
		blockMutation.mutate({
			params: { path: { orgId } },
			body: { reason: reason.trim() || undefined },
		});
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (loading) {
					return;
				}
				setOpen(next);
				if (!next) {
					blockMutation.reset();
					setReason("");
				}
			}}
		>
			<Tooltip>
				<TooltipTrigger asChild>
					<span className="inline-flex">
						<DialogTrigger asChild>
							{variant === "full" ? (
								<Button
									variant="destructive"
									size="sm"
									aria-label="Block account"
									disabled={disabled}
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
									disabled={disabled}
								>
									<ShieldBan className="h-4 w-4" />
								</Button>
							)}
						</DialogTrigger>
					</span>
				</TooltipTrigger>
				<TooltipContent className="max-w-xs">
					{disabled ? disabledReason : actionTitle}
				</TooltipContent>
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
								key sharing, fraud). Re-enabling the organization later does not
								reactivate its members or restore cancelled subscriptions.
							</p>
						</div>
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-2">
					<Label htmlFor="block-reason">Reason (optional)</Label>
					<Textarea
						id="block-reason"
						value={reason}
						onChange={(event) => setReason(event.target.value)}
						maxLength={1000}
						disabled={loading}
						aria-describedby="block-reason-help"
						placeholder="Explain why this account is being blocked"
					/>
					<p id="block-reason-help" className="text-sm text-muted-foreground">
						Shown to members when they sign in and in API and gateway errors.
					</p>
				</div>

				{error && (
					<p className="text-sm text-destructive" role="alert">
						{error}
					</p>
				)}

				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => setOpen(false)}
						disabled={loading}
					>
						Cancel
					</Button>
					<Button
						variant="destructive"
						onClick={handleConfirm}
						disabled={loading}
					>
						{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
						Yes, block account
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
