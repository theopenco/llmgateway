"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

function SettingSwitch({
	id,
	path,
	enabled,
}: {
	id: string;
	path:
		"/admin/settings/blocked-address-flag" | "/admin/settings/sign-in-records";
	enabled: boolean;
}) {
	const router = useRouter();
	const $api = useApi();
	const mutation = $api.useMutation("put", path, {
		meta: { inlineError: true },
		onSettled: () => router.refresh(),
	});
	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center gap-3">
				<Switch
					id={id}
					checked={enabled}
					disabled={mutation.isPending}
					aria-invalid={mutation.isError || undefined}
					aria-describedby={mutation.isError ? `${id}-error` : undefined}
					onCheckedChange={(checked) =>
						mutation.mutate({ body: { enabled: checked } })
					}
				/>
				<Label htmlFor={id}>{enabled ? "On" : "Off"}</Label>
			</div>
			{mutation.isError && (
				<p id={`${id}-error`} role="alert" className="text-sm text-destructive">
					{apiErrorMessage(mutation.error, "Failed to update the setting")}
				</p>
			)}
		</div>
	);
}

/** Off by default: keeps sign-in addresses for the retention period. */
export function SignInRecordsToggle({ enabled }: { enabled: boolean }) {
	return (
		<SettingSwitch
			id="sign-in-records"
			path="/admin/settings/sign-in-records"
			enabled={enabled}
		/>
	);
}

/** Off by default: flag only, never a block. */
export function BlockedAddressFlagToggle({ enabled }: { enabled: boolean }) {
	return (
		<SettingSwitch
			id="blocked-address-flag"
			path="/admin/settings/blocked-address-flag"
			enabled={enabled}
		/>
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
