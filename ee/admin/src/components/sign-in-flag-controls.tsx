"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

/** Admin switch, off by default: flag only, never a block. */
export function BlockedAddressFlagToggle({ enabled }: { enabled: boolean }) {
	const router = useRouter();
	const $api = useApi();
	const mutation = $api.useMutation(
		"put",
		"/admin/settings/blocked-address-flag",
		{ meta: { inlineError: true }, onSettled: () => router.refresh() },
	);
	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center gap-3">
				<Switch
					id="blocked-address-flag"
					checked={enabled}
					disabled={mutation.isPending}
					aria-invalid={mutation.isError || undefined}
					aria-describedby={
						mutation.isError ? "blocked-address-flag-error" : undefined
					}
					onCheckedChange={(checked) =>
						mutation.mutate({ body: { enabled: checked } })
					}
				/>
				<Label htmlFor="blocked-address-flag">
					{enabled ? "Flagging on" : "Off"}
				</Label>
			</div>
			{mutation.isError && (
				<p
					id="blocked-address-flag-error"
					role="alert"
					className="text-sm text-destructive"
				>
					{apiErrorMessage(mutation.error, "Failed to update the setting")}
				</p>
			)}
		</div>
	);
}

export function ReviewSignInFlagButton({ id }: { id: string }) {
	const router = useRouter();
	const $api = useApi();
	const mutation = $api.useMutation(
		"post",
		"/admin/sign-in-flags/{id}/review",
		{
			meta: { errorMessage: "Failed to mark the flag reviewed" },
			onSuccess: () => router.refresh(),
		},
	);
	return (
		<Button
			size="sm"
			variant="outline"
			disabled={mutation.isPending}
			onClick={() => mutation.mutate({ params: { path: { id } } })}
		>
			{mutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
			Mark reviewed
		</Button>
	);
}
