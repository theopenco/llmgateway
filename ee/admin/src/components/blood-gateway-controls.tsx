"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { useApi } from "@/lib/fetch-client";

export function BloodGatewayMasterSwitch({ enabled }: { enabled: boolean }) {
	const router = useRouter();
	const readOnly = !canWrite(useAdminRole());
	const mutation = useApi().useMutation(
		"put",
		"/admin/settings/blood-gateway",
		{
			meta: { errorMessage: "Failed to update the master switch" },
			onSettled: () => router.refresh(),
		},
	);

	return (
		<div className="flex items-center gap-3">
			<Switch
				id="blood-gateway-master"
				checked={enabled}
				disabled={mutation.isPending || readOnly}
				onCheckedChange={(checked) =>
					mutation.mutate({ body: { enabled: checked } })
				}
			/>
			<Label htmlFor="blood-gateway-master">
				{enabled ? "Forwarding is on" : "Forwarding is off"}
			</Label>
		</div>
	);
}

function useOptIn(orgId: string) {
	const router = useRouter();
	const readOnly = !canWrite(useAdminRole());
	const mutation = useApi().useMutation(
		"patch",
		"/admin/organizations/{orgId}/blood-gateway",
		{
			meta: { errorMessage: "Failed to update the Blood gateway opt-in" },
			onSettled: () => router.refresh(),
		},
	);
	return {
		pending: mutation.isPending,
		disabled: mutation.isPending || readOnly,
		turn: (bloodGatewayEnabled: boolean) =>
			mutation.mutate({
				params: { path: { orgId } },
				body: { bloodGatewayEnabled },
			}),
	};
}

interface BloodGatewayOptInProps {
	orgId: string;
	orgName: string;
	enabled: boolean;
}

/** Bare, for a list that names the organization next to it. */
export function BloodGatewayOptIn({
	orgId,
	orgName,
	enabled,
}: BloodGatewayOptInProps) {
	const { disabled, turn } = useOptIn(orgId);
	return (
		<Switch
			aria-label={`Blood gateway for ${orgName}`}
			checked={enabled}
			disabled={disabled}
			onCheckedChange={turn}
		/>
	);
}

/** Labelled, to sit among the buttons of the organization page. */
export function BloodGatewayOptInField({
	orgId,
	enabled,
}: Omit<BloodGatewayOptInProps, "orgName">) {
	const id = useId();
	const { disabled, turn } = useOptIn(orgId);
	return (
		<div className="flex h-8 items-center gap-2 rounded-md border bg-background px-3 shadow-xs dark:border-input dark:bg-input/30">
			<Label htmlFor={id}>Blood gateway</Label>
			<Switch
				id={id}
				checked={enabled}
				disabled={disabled}
				onCheckedChange={turn}
			/>
		</div>
	);
}

export function BloodGatewayTurnOffButton({
	orgId,
	orgName,
}: Omit<BloodGatewayOptInProps, "enabled">) {
	const { pending, disabled, turn } = useOptIn(orgId);
	return (
		<Button
			variant="outline"
			size="sm"
			disabled={disabled}
			aria-label={`Turn off for ${orgName}`}
			onClick={() => turn(false)}
		>
			{pending && <Loader2 className="h-4 w-4 animate-spin" />}
			Turn off
		</Button>
	);
}
