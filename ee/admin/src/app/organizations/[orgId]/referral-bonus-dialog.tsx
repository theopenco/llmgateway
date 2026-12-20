"use client";

import { Loader2, Percent } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

interface ReferralBonusDialogProps {
	orgId: string;
	orgName: string;
	enabled: boolean;
	percent: number;
	unlocked: boolean;
}

export function ReferralBonusDialog({
	orgId,
	orgName,
	enabled,
	percent,
	unlocked,
}: ReferralBonusDialogProps) {
	const router = useRouter();
	const $api = useApi();
	const [open, setOpen] = useState(false);
	const [validationError, setValidationError] = useState<string | null>(null);
	const [isEnabled, setIsEnabled] = useState(enabled);
	const [percentValue, setPercentValue] = useState(String(percent));
	const [isUnlocked, setIsUnlocked] = useState(unlocked);

	const saveMutation = $api.useMutation(
		"patch",
		"/admin/organizations/{orgId}/referral-bonus",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setOpen(false);
				router.refresh();
			},
		},
	);
	const loading = saveMutation.isPending;
	const error =
		validationError ??
		(saveMutation.isError
			? apiErrorMessage(saveMutation.error, "Failed to update referrals")
			: null);

	const handleOpenChange = (next: boolean) => {
		if (next) {
			saveMutation.reset();
			setValidationError(null);
			setIsEnabled(enabled);
			setPercentValue(String(percent));
			setIsUnlocked(unlocked);
		}
		setOpen(next);
	};

	const handleSubmit = () => {
		const parsed = parseFloat(percentValue);
		const isValidPercent = !isNaN(parsed) && parsed >= 0 && parsed <= 1000;

		// Only block on an invalid percent when the bonus is being enabled;
		// disabling should always succeed regardless of the (disabled) input.
		if (isEnabled && !isValidPercent) {
			setValidationError("Percent must be a number between 0 and 1000");
			return;
		}

		setValidationError(null);
		saveMutation.mutate({
			params: { path: { orgId } },
			body: {
				enabled: isEnabled,
				percent: isValidPercent ? parsed : percent,
				unlocked: isUnlocked,
			},
		});
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogTrigger asChild>
				<Button variant="outline" size="sm">
					<Percent className="mr-1.5 h-4 w-4" />
					Referrals
				</Button>
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Referrals</DialogTitle>
					<DialogDescription>
						Referral access for {orgName}, and an optional bonus on the first
						credit top-up of organizations it refers.
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-4 py-4">
					<div className="flex items-center justify-between gap-4">
						<div className="space-y-1">
							<Label htmlFor="referralUnlocked">Unlock referral link</Label>
							<p className="text-xs text-muted-foreground">
								Lets {orgName} refer others without the usual minimum of paid
								top-ups.
							</p>
						</div>
						<Checkbox
							id="referralUnlocked"
							checked={isUnlocked}
							onCheckedChange={(checked) => setIsUnlocked(checked === true)}
						/>
					</div>

					<div className="flex items-center justify-between gap-4">
						<div className="space-y-1">
							<Label htmlFor="referralBonusEnabled">Enable bonus</Label>
							<p className="text-xs text-muted-foreground">
								Referred users get the bonus only when signing up via this
								org&apos;s referral link.
							</p>
						</div>
						<Checkbox
							id="referralBonusEnabled"
							checked={isEnabled}
							onCheckedChange={(checked) => setIsEnabled(checked === true)}
						/>
					</div>

					<div className="space-y-2">
						<Label htmlFor="referralBonusPercent">Bonus percent</Label>
						<div className="relative">
							<Input
								id="referralBonusPercent"
								type="number"
								min="0"
								max="1000"
								step="1"
								value={percentValue}
								onChange={(e) => setPercentValue(e.target.value)}
								placeholder="e.g. 50"
								disabled={!isEnabled}
							/>
						</div>
						<p className="text-xs text-muted-foreground">
							Percentage added to the referred org&apos;s first top-up (e.g. 50
							= +50% credits).
						</p>
					</div>

					{error && <p className="text-sm text-destructive">{error}</p>}
				</div>

				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => setOpen(false)}
						disabled={loading}
					>
						Cancel
					</Button>
					<Button onClick={handleSubmit} disabled={loading}>
						{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
						Save
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
