"use client";

import { useEffect, useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/lib/components/dialog";
import { toast } from "@/lib/components/use-toast";

import {
	ApiKeyTtlFields,
	buildApiKeyTtlExpiresAt,
	createApiKeyTtlFormValue,
	formatApiKeyExpiry,
} from "./api-key-ttl-fields";

import type { ApiKey } from "@/lib/types";

interface ReactivateApiKeyDialogProps {
	apiKey: ApiKey | null;
	isPending?: boolean;
	/** Organization maximum key lifetime in days, if any. */
	maxLifetimeDays?: number | null;
	/** "expiry" only sets a compliant expiration on an active key. */
	mode?: "reactivate" | "expiry";
	onConfirm: (expiresAt: string) => Promise<void> | void;
	onOpenChange: (open: boolean) => void;
	open: boolean;
}

export function ReactivateApiKeyDialog({
	apiKey,
	isPending = false,
	maxLifetimeDays,
	mode = "reactivate",
	onConfirm,
	onOpenChange,
	open,
}: ReactivateApiKeyDialogProps) {
	const [ttlValue, setTtlValue] = useState(() =>
		createApiKeyTtlFormValue(true, maxLifetimeDays),
	);

	useEffect(() => {
		if (open) {
			setTtlValue(createApiKeyTtlFormValue(true, maxLifetimeDays));
		}
	}, [open, maxLifetimeDays]);

	const name = apiKey?.description ? `"${apiKey.description}" ` : "This key ";
	const description =
		mode === "expiry"
			? `${name}expires later than your organization's maximum key lifetime allows, or never. Set a compliant expiration.`
			: apiKey?.exceedsMaxLifetime &&
				  !formatApiKeyExpiry(apiKey.expiresAt)?.expired
				? `${name}needs an expiration within your organization's maximum key lifetime to be reactivated.`
				: `${name}has expired. Set a new expiration to bring it back online.`;

	const handleConfirm = async () => {
		const { error, expiresAt } = buildApiKeyTtlExpiresAt(
			ttlValue,
			maxLifetimeDays,
		);
		if (error || !expiresAt) {
			toast({
				title: error ?? "Set a future expiration date.",
				variant: "destructive",
			});
			return;
		}

		await onConfirm(expiresAt);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-[500px]">
				<DialogHeader>
					<DialogTitle>
						{mode === "expiry" ? "Set Expiration" : "Reactivate API Key"}
					</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				<div className="py-4">
					<ApiKeyTtlFields
						idPrefix="reactivate-api-key"
						lockEnabled
						maxLifetimeDays={maxLifetimeDays}
						value={ttlValue}
						onChange={setTtlValue}
					/>
				</div>
				<DialogFooter>
					<Button
						type="button"
						variant="outline"
						onClick={() => onOpenChange(false)}
						disabled={isPending}
					>
						Cancel
					</Button>
					<Button type="button" onClick={handleConfirm} disabled={isPending}>
						{mode === "expiry"
							? isPending
								? "Saving..."
								: "Save Expiration"
							: isPending
								? "Reactivating..."
								: "Reactivate Key"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
