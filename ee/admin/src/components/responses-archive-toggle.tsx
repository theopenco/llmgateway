"use client";

import { useRouter } from "next/navigation";

import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

interface ResponsesArchiveToggleProps {
	enabled: boolean;
}

export function ResponsesArchiveToggle({
	enabled,
}: ResponsesArchiveToggleProps) {
	const router = useRouter();
	const readOnly = !canWrite(useAdminRole());
	const $api = useApi();
	const mutation = $api.useMutation(
		"put",
		"/admin/settings/responses-archive",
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
					id="responses-archive"
					checked={enabled}
					disabled={mutation.isPending || readOnly}
					onCheckedChange={(checked) =>
						mutation.mutate({ body: { enabled: checked } })
					}
				/>
				<Label htmlFor="responses-archive">
					{enabled ? "Object storage, recent ones in Redis" : "Redis only"}
				</Label>
			</div>
			{error && <p className="text-sm text-destructive">{error}</p>}
		</div>
	);
}
