"use client";

import { useRouter } from "next/navigation";

import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

interface DailyVerificationScopeToggleProps {
	includeCatalogue: boolean;
}

export function DailyVerificationScopeToggle({
	includeCatalogue,
}: DailyVerificationScopeToggleProps) {
	const router = useRouter();
	const readOnly = !canWrite(useAdminRole());
	const $api = useApi();
	const mutation = $api.useMutation(
		"put",
		"/admin/settings/daily-verification-scope",
		{
			meta: { inlineError: true },
			onSettled: () => router.refresh(),
		},
	);
	const error = mutation.isError
		? apiErrorMessage(
				mutation.error,
				"Failed to update the setting. Try again.",
			)
		: null;

	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center gap-3">
				<Switch
					id="daily-verification-include-catalogue"
					checked={includeCatalogue}
					disabled={mutation.isPending || readOnly}
					onCheckedChange={(checked) =>
						mutation.mutate({ body: { includeCatalogue: checked } })
					}
				/>
				<Label htmlFor="daily-verification-include-catalogue">
					{includeCatalogue
						? "Airside listings and catalogue models"
						: "Airside listings only"}
				</Label>
			</div>
			{error && <p className="text-sm text-destructive">{error}</p>}
		</div>
	);
}
