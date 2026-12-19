"use client";

import { useQueryClient } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import { useState } from "react";
import { toast } from "sonner";

import ApiKeySection from "@/app/dashboard/components/ApiKeySection";
import UsageSummaryCard from "@/app/dashboard/components/UsageSummaryCard";
import { getCycleCarriedIn, usePlans } from "@/app/dashboard/plans";
import { useDevPlanStatus } from "@/app/dashboard/useDevPlanStatus";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";

import { usePostHog } from "@llmgateway/shared/posthog-lazy";

const ActivityHeatmap = dynamic(
	() => import("@/app/dashboard/components/ActivityHeatmap"),
);
const DashboardIntegrations = dynamic(
	() => import("@/app/dashboard/components/DashboardIntegrations"),
);
const CodingAgents = dynamic(
	() => import("@/app/dashboard/components/CodingAgents"),
);
const QuickStart = dynamic(
	() => import("@/app/dashboard/components/QuickStart"),
);
const EuEndpointCard = dynamic(
	() => import("@/app/dashboard/components/EuEndpointCard"),
);
const CapHitResetOfferDialog = dynamic(
	() => import("@/app/dashboard/components/CapHitResetOfferDialog"),
);

export default function OverviewPage() {
	const config = useAppConfig();
	const { posthogKey } = config;
	const posthog = usePostHog();
	const api = useApi();
	const queryClient = useQueryClient();
	const [revealedApiKey, setRevealedApiKey] = useState<{
		id: string;
		token: string;
	} | null>(null);

	const { data: devPlanStatus } = useDevPlanStatus();
	const plans = usePlans();

	const rotateApiKeyMutation = api.useMutation(
		"post",
		"/dev-plans/rotate-api-key",
	);

	const handleRotateApiKey = async (): Promise<void> => {
		const apiKeyId = devPlanStatus?.apiKey?.id;
		if (!apiKeyId) {
			toast.error("No API key to rotate");
			return;
		}
		try {
			const result = await rotateApiKeyMutation.mutateAsync({
				body: { apiKeyId },
			});
			await queryClient.invalidateQueries({
				predicate: (query) => {
					const key = query.queryKey;
					return Array.isArray(key) && key[1] === "/dev-plans/status";
				},
			});
			setRevealedApiKey({ id: result.apiKeyId, token: result.apiKey });
			if (posthogKey) {
				posthog.capture("dev_plan_api_key_rotated");
			}
			toast.success("API key rotated", {
				description:
					"Update your tools with the new key. The previous key no longer works.",
			});
		} catch {
			toast.error("Failed to rotate API key");
		}
	};

	if (!devPlanStatus) {
		return null;
	}

	const creditsUsed = parseFloat(devPlanStatus.devPlanCreditsUsed ?? "0");
	const creditsLimit = parseFloat(devPlanStatus.devPlanCreditsLimit ?? "0");
	const premiumCreditsUsed = parseFloat(
		devPlanStatus.devPlanPremiumCreditsUsed ?? "0",
	);
	const premiumWeeklyLimit = parseFloat(
		devPlanStatus.devPlanPremiumWeeklyLimit ?? "0",
	);
	// Mounted only once the cap is hit so the dialog's chunk is not fetched on
	// every dashboard visit; the dialog still owns the finer eligibility gates.
	const premiumCapHit =
		premiumWeeklyLimit > 0 && premiumCreditsUsed >= premiumWeeklyLimit;
	const currentPlanName = devPlanStatus.devPlan?.toUpperCase() ?? "";
	const currentPlanData = plans.find((p) => p.tier === devPlanStatus.devPlan);
	const activeRevealedApiKey =
		revealedApiKey && revealedApiKey.id === devPlanStatus.apiKey?.id
			? revealedApiKey.token
			: null;

	return (
		<div className="space-y-10">
			{/* Contextual Reset Pass offer, shown the moment the weekly premium
			    cap is hit (the 5s status poll picks up mid-session crossings) */}
			{premiumCapHit ? (
				<CapHitResetOfferDialog
					tier={devPlanStatus.devPlan ?? ""}
					premiumCreditsUsed={premiumCreditsUsed}
					premiumWeeklyLimit={premiumWeeklyLimit}
					premiumWeekResetsAt={devPlanStatus.devPlanPremiumWeekResetsAt ?? null}
					purchased={devPlanStatus.devPlanResetPasses ?? 0}
					includedRemaining={
						devPlanStatus.devPlanIncludedResetPassesRemaining ?? 0
					}
					price={devPlanStatus.devPlanResetPassPrice ?? null}
					cycleCreditsUsed={creditsUsed}
					cycleCreditsLimit={creditsLimit}
				/>
			) : null}

			{/* GitHub-style activity heatmap — first thing the user sees */}
			<ActivityHeatmap projectId={devPlanStatus.projectId ?? null} />

			{/* Compact allowance snapshot; full meters and charts live on
			    /dashboard/usage */}
			<UsageSummaryCard
				planName={currentPlanName}
				planPrice={currentPlanData?.price}
				creditsUsed={creditsUsed}
				creditsLimit={creditsLimit}
				carriedIn={getCycleCarriedIn(plans, devPlanStatus)}
				dailyCreditsUsed={parseFloat(
					devPlanStatus.devPlanDailyCreditsUsed ?? "0",
				)}
				dailyLimit={parseFloat(devPlanStatus.devPlanDailyLimit ?? "0")}
				dayResetsAt={devPlanStatus.devPlanDayResetsAt ?? null}
				premiumCreditsUsed={parseFloat(
					devPlanStatus.devPlanPremiumCreditsUsed ?? "0",
				)}
				premiumWeeklyLimit={parseFloat(
					devPlanStatus.devPlanPremiumWeeklyLimit ?? "0",
				)}
				premiumWeekResetsAt={devPlanStatus.devPlanPremiumWeekResetsAt ?? null}
				renewsAt={
					devPlanStatus.devPlanCancelled
						? null
						: (devPlanStatus.devPlanExpiresAt ?? null)
				}
				paygEnabled={devPlanStatus.devPlanPaygEnabled ?? false}
				regularCredits={parseFloat(devPlanStatus.regularCredits ?? "0")}
			/>

			{/* API Key + Quick start */}
			<div className="grid gap-6 lg:grid-cols-2">
				<div className="rounded-xl border bg-card p-6">
					{devPlanStatus.apiKey ? (
						<ApiKeySection
							apiKey={activeRevealedApiKey ?? devPlanStatus.apiKey.maskedToken}
							isRevealable={activeRevealedApiKey !== null}
							uiUrl={config.uiUrl}
							onRotate={handleRotateApiKey}
							isRotating={rotateApiKeyMutation.isPending}
						/>
					) : (
						<div className="flex h-full items-center justify-center text-sm text-muted-foreground">
							API key will appear here after setup
						</div>
					)}
				</div>
				<div className="rounded-xl border bg-card p-6">
					{activeRevealedApiKey ? (
						<QuickStart apiKey={activeRevealedApiKey} />
					) : (
						<div className="flex h-full items-center justify-center text-center text-sm text-muted-foreground">
							Rotate the API key to configure a new tool with its secret.
						</div>
					)}
				</div>
			</div>

			{/* Same key on eu.llmgateway.io */}
			<EuEndpointCard />

			{/* Coding Agents */}
			{devPlanStatus.organizationId && (
				<CodingAgents
					orgId={devPlanStatus.organizationId}
					projectId={devPlanStatus.projectId ?? null}
				/>
			)}

			{/* Integrations */}
			<DashboardIntegrations uiUrl={config.uiUrl} />
		</div>
	);
}
