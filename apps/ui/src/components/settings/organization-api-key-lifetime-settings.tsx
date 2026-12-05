"use client";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState } from "react";

import { ContactSalesLink } from "@/components/contact-sales";
import { useUpdateOrganization } from "@/hooks/useOrganization";
import { getApiErrorMessage } from "@/lib/api-error";
import { Alert, AlertDescription } from "@/lib/components/alert";
import { Button } from "@/lib/components/button";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import { Switch } from "@/lib/components/switch";
import { toast } from "@/lib/components/use-toast";
import { useDashboardState } from "@/lib/dashboard-state";
import { hasEnterpriseFeature } from "@/lib/enterprise-feature-access";
import { useApi } from "@/lib/fetch-client";

import { formatNumber } from "@llmgateway/shared/number-format";

const MIN_DAYS = 1;
const MAX_DAYS = 3650;

export function OrganizationApiKeyLifetimeSettings() {
	const { selectedOrganization } = useDashboardState();
	const api = useApi();
	const queryClient = useQueryClient();
	const updateOrganization = useUpdateOrganization();

	const saved = selectedOrganization?.maxApiKeyLifetimeDays ?? null;
	const [enabled, setEnabled] = useState(saved !== null);
	const [days, setDays] = useState(String(saved ?? 90));
	useEffect(() => {
		setEnabled(saved !== null);
		setDays(String(saved ?? 90));
	}, [selectedOrganization?.id, saved]);

	const isAdmin =
		selectedOrganization?.role === "owner" ||
		selectedOrganization?.role === "admin";
	const complianceQueryOptions = api.queryOptions(
		"get",
		"/orgs/{id}/api-key-lifetime",
		{ params: { path: { id: selectedOrganization?.id ?? "" } } },
	);
	const { data: compliance } = api.useQuery(
		"get",
		"/orgs/{id}/api-key-lifetime",
		{ params: { path: { id: selectedOrganization?.id ?? "" } } },
		{ enabled: !!selectedOrganization && isAdmin && saved !== null },
	);

	if (!selectedOrganization) {
		return null;
	}

	const isEnterprise = hasEnterpriseFeature(
		selectedOrganization,
		"access_control",
	);
	// Clearing a leftover limit stays possible after a downgrade.
	const canEnable = isAdmin && isEnterprise;
	const numericDays = Number(days);
	const daysValid =
		Number.isInteger(numericDays) &&
		numericDays >= MIN_DAYS &&
		numericDays <= MAX_DAYS;
	const next = enabled ? numericDays : null;
	const unchanged = next === saved;

	const handleSave = async () => {
		if (enabled && !daysValid) {
			toast({
				title: `Enter a whole number of days between ${MIN_DAYS} and ${formatNumber(MAX_DAYS)}.`,
				variant: "destructive",
			});
			return;
		}
		try {
			await updateOrganization.mutateAsync({
				params: { path: { id: selectedOrganization.id } },
				body: { maxApiKeyLifetimeDays: next },
			});
			await queryClient.invalidateQueries({
				queryKey: complianceQueryOptions.queryKey,
			});
			await queryClient.invalidateQueries({ queryKey: ["get", "/keys/api"] });
			toast({
				title: "Settings saved",
				description:
					next === null
						? "API keys no longer have a maximum lifetime."
						: `New API keys must expire within ${formatNumber(next)} days.`,
			});
		} catch (error) {
			toast({
				title: "Failed to save the maximum API key lifetime.",
				description: getApiErrorMessage(error, "Please try again."),
				variant: "destructive",
			});
		}
	};

	const nonCompliantCount = compliance?.nonCompliantKeyCount ?? 0;

	return (
		<div className="space-y-4">
			<p className="text-sm text-muted-foreground">
				Require every API key to expire. New keys default to the maximum and
				cannot be created, extended, or reactivated beyond it. Existing keys are
				left unchanged.
				{!isAdmin && " Only organization owners and admins can change it."}
			</p>
			{!isEnterprise && saved === null && (
				<Alert>
					<AlertDescription>
						<strong>A maximum API key lifetime requires Enterprise.</strong>
						{` `}
						<ContactSalesLink className="font-semibold underline hover:no-underline">
							Contact us
						</ContactSalesLink>
						{` `}to enable it.
					</AlertDescription>
				</Alert>
			)}
			{saved !== null && nonCompliantCount > 0 && (
				<Alert>
					<AlertDescription>
						<p>
							<strong>
								{formatNumber(nonCompliantCount)} active{" "}
								{nonCompliantCount === 1 ? "key expires" : "keys expire"} later
								than this limit allows, or never.
							</strong>{" "}
							{nonCompliantCount === 1 ? "It keeps" : "They keep"} working until
							you set a compliant expiration on the{" "}
							<Link
								href={`/dashboard/${selectedOrganization.id}/org/api-keys`}
								className="font-semibold underline hover:no-underline whitespace-nowrap"
							>
								API Keys page
							</Link>
							.
						</p>
					</AlertDescription>
				</Alert>
			)}
			<div className="flex items-center gap-2">
				<Switch
					id="max-api-key-lifetime-enabled"
					checked={enabled}
					disabled={!isAdmin || (!enabled && !canEnable)}
					onCheckedChange={(checked) => setEnabled(checked === true)}
				/>
				<Label htmlFor="max-api-key-lifetime-enabled">
					Limit API key lifetime
				</Label>
			</div>
			{enabled && (
				<div className="space-y-2 max-w-xs">
					<Label htmlFor="max-api-key-lifetime-days">
						Maximum lifetime (days)
					</Label>
					<Input
						id="max-api-key-lifetime-days"
						type="number"
						min={MIN_DAYS}
						max={MAX_DAYS}
						step={1}
						value={days}
						disabled={!canEnable}
						onChange={(event) => setDays(event.target.value)}
					/>
				</div>
			)}
			<div className="flex justify-end">
				<Button
					onClick={handleSave}
					disabled={
						!isAdmin ||
						updateOrganization.isPending ||
						unchanged ||
						(enabled && !canEnable)
					}
				>
					{updateOrganization.isPending ? "Saving..." : "Save Settings"}
				</Button>
			</div>
		</div>
	);
}
