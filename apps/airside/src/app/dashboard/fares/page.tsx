"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Radar } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { useCompany } from "@/components/dashboard/company-context";
import { RelativeDate } from "@/components/RelativeDate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Slider } from "@/components/ui/slider";
import { useApi } from "@/lib/fetch-client";
import { formatPercent } from "@/lib/format";
import { useInvalidateFleet } from "@/lib/use-invalidate-fleet";

import {
	AIRSIDE_DISCOUNT_MAX,
	AIRSIDE_MARGIN_MAX,
	AIRSIDE_MARGIN_MIN,
	computeAirsideAdjustment,
} from "@llmgateway/shared/airside-fares";
import { DEFAULT_ROUTING_WEIGHTS } from "@llmgateway/shared/routing-defaults";

import type { paths } from "@/lib/api/v1";

type RoutingSettingsResponse =
	paths["/airside/routing-settings"]["get"]["responses"]["200"]["content"]["application/json"];

type RoutingSetting = RoutingSettingsResponse["settings"][number];

const DISPATCH_FACTORS = [
	{ label: "Fares (price)", weight: DEFAULT_ROUTING_WEIGHTS.price },
	{
		label: "On-time performance (availability)",
		weight: DEFAULT_ROUTING_WEIGHTS.uptime,
	},
	{
		label: "Runway capacity (throughput)",
		weight: DEFAULT_ROUTING_WEIGHTS.throughput,
	},
	{ label: "Taxi time (latency)", weight: DEFAULT_ROUTING_WEIGHTS.latency },
	{ label: "Cache support", weight: DEFAULT_ROUTING_WEIGHTS.cache },
].filter((factor) => factor.weight > 0);

type ModelRoutingSetting = RoutingSetting["modelOverrides"][number];

function FareEditor({
	providerId,
	providerCompanyId,
	baselineMargin,
	setting,
}: {
	providerId: string;
	providerCompanyId: string;
	baselineMargin: number;
	setting:
		| RoutingSetting
		| (ModelRoutingSetting & { providerId?: never; modelOverrides?: never });
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const invalidateFleet = useInvalidateFleet(providerCompanyId);
	const [discount, setDiscount] = useState(setting.discountPercent);
	const [margin, setMargin] = useState(setting.marginPercent);
	const modelSetting = "modelId" in setting ? setting : undefined;
	const modelId = modelSetting?.modelId;
	const testScope = modelId ? `${providerId}-${modelId}` : providerId;

	const pendingId = setting.pendingFiling?.id;
	useEffect(() => {
		setDiscount(setting.discountPercent);
		setMargin(setting.marginPercent);
	}, [setting.discountPercent, setting.marginPercent, pendingId]);

	const update = api.useMutation(
		"put",
		"/airside/routing-settings/{providerId}",
		{
			onSuccess: async ({ filing }) => {
				await queryClient.invalidateQueries({
					queryKey: api.queryOptions("get", "/airside/routing-settings", {
						params: { query: { providerCompanyId } },
					}).queryKey,
				});
				await invalidateFleet.filings();
				toast.success(
					filing.status === "approved"
						? "Fare change applied — it reaches dispatch within minutes."
						: "Fare change filed — it takes effect once our team approves it.",
				);
			},
			onError: (error) => {
				toast.error(
					(error as { message?: string })?.message ?? "Failed to file fares",
				);
			},
		},
	);

	const pending = setting.pendingFiling;
	const adjustment = computeAirsideAdjustment(discount, margin);
	const dirty =
		discount !== setting.discountPercent || margin !== setting.marginPercent;

	return (
		<div className="space-y-6">
			{modelId ? (
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<p className="font-mono text-sm font-semibold">{modelId}</p>
						{modelSetting?.displayName ? (
							<p className="text-muted-foreground text-xs">
								{modelSetting.displayName}
							</p>
						) : null}
					</div>
					<Badge variant={modelSetting?.overridden ? "default" : "secondary"}>
						{modelSetting?.overridden
							? "Custom fares"
							: "Inherits carrier fares"}
					</Badge>
				</div>
			) : null}
			{pending ? (
				<div
					className="border-primary/40 bg-primary/5 rounded-lg border p-3"
					data-testid={`pending-fare-filing-${testScope}`}
				>
					<p className="text-sm font-medium">Fare change awaiting approval</p>
					<p className="text-muted-foreground mt-1 font-mono text-xs">
						discount {formatPercent(pending.discountPercent)} · landing fee{" "}
						{formatPercent(pending.marginPercent)}
					</p>
					<p className="text-muted-foreground mt-1 text-xs">
						Filed <RelativeDate date={pending.createdAt} />.
					</p>
					<p className="text-muted-foreground mt-1 text-xs">
						This change is waiting for our review. Your current fares stay in
						effect until we approve it.
					</p>
				</div>
			) : null}
			<div>
				<div className="mb-2 flex items-baseline justify-between">
					<span className="text-sm font-medium">Traffic discount</span>
					<span
						className="font-mono text-sm"
						data-testid={
							modelId ? `discount-value-${modelId}` : "discount-value"
						}
					>
						{formatPercent(discount)}
					</span>
				</div>
				<Slider
					aria-label="Traffic discount"
					value={[discount * 100]}
					min={0}
					max={AIRSIDE_DISCOUNT_MAX * 100}
					step={1}
					disabled={!!pending}
					data-testid={
						modelId ? `discount-slider-${modelId}` : "discount-slider"
					}
					onValueChange={([value]) => setDiscount(value / 100)}
				/>
				<p className="text-muted-foreground mt-1.5 text-xs">
					Once approved, this lowers customer prices and appears on model cards.
					Explicit customer or platform discounts take precedence.
				</p>
			</div>

			<div>
				<div className="mb-2 flex items-baseline justify-between">
					<span className="text-sm font-medium">
						Landing fee (gateway margin)
					</span>
					<span
						className="font-mono text-sm"
						data-testid={modelId ? `margin-value-${modelId}` : "margin-value"}
					>
						{formatPercent(margin)}
					</span>
				</div>
				<Slider
					aria-label="Landing fee (gateway margin)"
					value={[margin * 100]}
					min={AIRSIDE_MARGIN_MIN * 100}
					max={AIRSIDE_MARGIN_MAX * 100}
					step={1}
					disabled={!!pending}
					data-testid={modelId ? `margin-slider-${modelId}` : "margin-slider"}
					onValueChange={([value]) => setMargin(value / 100)}
				/>
				<p className="text-muted-foreground mt-1.5 text-xs">
					The gateway's cut of your billed traffic (standard{" "}
					{formatPercent(baselineMargin)}). You keep {formatPercent(1 - margin)}
					. Accepting more than standard boosts your routing; less costs you
					routing priority.
				</p>
			</div>

			<div className="flex items-center justify-between">
				<p className="text-muted-foreground font-mono text-xs">
					net adjustment:{" "}
					<span
						className={adjustment < 0 ? "text-signal" : "text-muted-foreground"}
					>
						{adjustment < 0 ? "-" : "+"}
						{formatPercent(Math.abs(adjustment))}
					</span>
				</p>
				<Button
					size="sm"
					className="font-semibold"
					disabled={!!pending || !dirty || update.isPending}
					data-testid={`save-fares-${testScope}`}
					onClick={() =>
						update.mutate({
							params: { path: { providerId } },
							body: {
								providerCompanyId,
								modelId,
								discountPercent: discount,
								marginPercent: margin,
							},
						})
					}
				>
					{pending
						? "Awaiting approval"
						: update.isPending
							? "Filing…"
							: "File fare change"}
				</Button>
			</div>
		</div>
	);
}

function FareCard({
	setting,
	baselineMargin,
	providerCompanyId,
}: {
	setting: RoutingSetting;
	baselineMargin: number;
	providerCompanyId: string;
}) {
	const adjustment = setting.routingAdjustment;
	return (
		<Card data-testid={`fare-card-${setting.providerId}`}>
			<CardHeader className="flex-row items-center justify-between">
				<div>
					<CardTitle className="font-display font-mono uppercase">
						{setting.providerId}
					</CardTitle>
					<CardDescription>Carrier-wide fares & landing fees</CardDescription>
				</div>
				<div className="flex items-center gap-2">
					<Badge variant={adjustment < 0 ? "success" : "secondary"}>
						{adjustment < 0
							? `Routing boost ${formatPercent(-adjustment)}`
							: adjustment > 0
								? `Routing penalty ${formatPercent(adjustment)}`
								: "Neutral"}
					</Badge>
				</div>
			</CardHeader>
			<CardContent className="space-y-8">
				<FareEditor
					providerId={setting.providerId}
					providerCompanyId={providerCompanyId}
					baselineMargin={baselineMargin}
					setting={setting}
				/>
				{setting.modelOverrides.length > 0 ? (
					<div className="border-border space-y-5 border-t pt-6">
						<div>
							<p className="text-sm font-semibold">Per-model overrides</p>
							<p className="text-muted-foreground text-xs">
								Each model inherits the carrier fares until you file a custom
								rate.
							</p>
						</div>
						{setting.modelOverrides.map((modelSetting) => (
							<div
								key={modelSetting.modelId}
								className="border-border rounded-lg border p-4"
							>
								<FareEditor
									providerId={setting.providerId}
									providerCompanyId={providerCompanyId}
									baselineMargin={baselineMargin}
									setting={modelSetting}
								/>
							</div>
						))}
					</div>
				) : null}
			</CardContent>
		</Card>
	);
}

export default function FaresPage() {
	const api = useApi();
	const { company, isLoading: companyLoading } = useCompany();

	const settingsQuery = api.useQuery(
		"get",
		"/airside/routing-settings",
		{
			params: { query: { providerCompanyId: company?.id ?? "" } },
		},
		{ enabled: !!company },
	);

	if (companyLoading || (company && settingsQuery.isLoading)) {
		return (
			<div className="flex h-64 items-center justify-center">
				<Loader2 className="text-muted-foreground size-5 animate-spin" />
			</div>
		);
	}

	if (!company) {
		return (
			<p className="text-muted-foreground py-20 text-center text-sm">
				Register your company first —{" "}
				<Link href="/onboarding" className="text-primary hover:underline">
					start onboarding
				</Link>
				.
			</p>
		);
	}

	const data = settingsQuery.data;

	return (
		<div className="space-y-6" data-testid="fares-page">
			<div>
				<p className="text-primary font-mono text-[0.65rem] tracking-[0.3em] uppercase">
					Fares & landing fees
				</p>
				<h1 className="font-display text-3xl font-black tracking-tight">
					Buy yourself better routes
				</h1>
			</div>

			<div className="grid gap-4 lg:grid-cols-[1fr_320px]">
				<div className="space-y-4">
					{!data || data.settings.length === 0 ? (
						<p className="text-muted-foreground text-sm">
							Claim a carrier first —{" "}
							<Link href="/onboarding" className="text-primary hover:underline">
								claim yours
							</Link>
							.
						</p>
					) : (
						data.settings.map((setting) => (
							<FareCard
								key={setting.providerId}
								setting={setting}
								baselineMargin={data.baselineMargin}
								providerCompanyId={company.id}
							/>
						))
					)}
				</div>

				<Card className="h-fit">
					<CardHeader>
						<CardTitle className="font-display flex items-center gap-2">
							<Radar className="text-primary size-4" /> How dispatch decides
						</CardTitle>
						<CardDescription>
							The smart routing election scores every eligible carrier — the
							lowest score wins the passenger.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-3">
						{DISPATCH_FACTORS.map((factor) => (
							<div
								key={factor.label}
								className="flex items-center justify-between text-sm"
							>
								<span>{factor.label}</span>
								<span className="text-muted-foreground font-mono text-xs">
									w={factor.weight}
								</span>
							</div>
						))}
						<p className="text-muted-foreground border-border border-t pt-3 text-xs">
							Cost dominates: your fares, discount and landing fee all feed the
							price score. Availability comes next, with an extra penalty for
							sustained downtime, then throughput and latency. We decide for
							each provider whether to review fare changes or approve them
							automatically. Approved fares reach dispatch within minutes.
						</p>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
