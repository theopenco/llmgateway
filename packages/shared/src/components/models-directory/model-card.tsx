"use client";

import {
	AlertTriangle,
	AlertCircle,
	ArrowUpRight,
	Ban,
	Blocks,
	Brain,
	Braces,
	CalendarClock,
	Clock,
	Copy,
	Check,
	ChevronDown,
	ChevronUp,
	Gem,
	Globe,
	Eye,
	FileText,
	Info,
	Layers,
	Linkedin,
	ListFilter,
	Radio,
	Search,
	Share2,
	SlidersHorizontal,
	Volume2,
	Wrench,
	Zap,
} from "lucide-react";
import Link from "next/link.js";
import { useId, useMemo, useState } from "react";

import { CarrierMark } from "@/components/carrier-mark";
import { getProviderIcon } from "@/components/provider-icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	isDeactivationScheduledSoon,
	isMappingDeactivated,
	MODEL_DEACTIVATION_NOTICE_DAYS,
	shouldShowDeactivationNotice,
} from "@/deactivation";
import { discountFraction } from "@/lib/discount";
import { cn } from "@/lib/utils";
import { formatNumber } from "@/number-format";

import { getDefaultProviderMapping } from "./default-provider-mapping";
import {
	formatContextSize,
	formatDeprecationDate,
	formatPerSecondPriceLabel,
	formatPerUnitPrice,
} from "./format";
import {
	InferenceLocationBadge,
	isEuMapping,
	mappingInferenceLocation,
	mappingRegionLabel,
} from "./inference-location";
import {
	BATCH_DOCS_URL,
	batchSupportDescription,
	getMappingCapabilities,
	hasBatchSupport,
} from "./mapping-capabilities";
import { ModelCodeExampleDialog } from "./model-code-example-dialog";
import { ModelStatusBadge } from "./model-status-badge";
import {
	effectiveUnitPrice,
	formatLocalPeakWindows,
	formatPeakPricingSchedule,
} from "./pricing-schedule";
import { XIcon } from "./x-icon";

import type {
	ApiModel,
	ApiModelProviderMapping,
	ApiProvider,
} from "./api-types";
import type { MAPPING_CAPABILITIES } from "./mapping-capabilities";
import type { StabilityLevel } from "@llmgateway/models";

interface ModelWithProviders extends ApiModel {
	providerDetails: Array<{
		provider: ApiModelProviderMapping;
		providerInfo: ApiProvider;
	}>;
}

function PriceCell({
	label,
	price,
	discount,
	unit,
	formatPrice,
	multiplier = 1,
}: {
	label: string;
	price: string | null | undefined;
	discount?: string | null;
	unit: string;
	formatPrice: (
		price: string | null | undefined,
		discount?: string | null,
	) => string | React.JSX.Element;
	multiplier?: number;
}) {
	const adjustedPrice =
		price !== null && price !== undefined && multiplier !== 1
			? String(Number(price) * multiplier)
			: price;
	const formatted = formatPrice(adjustedPrice, discount);
	return (
		<div className="text-center">
			<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">
				{label}
			</div>
			<div className="font-semibold text-foreground text-sm tabular-nums">
				{formatted}
			</div>
			<div className="text-[10px] text-muted-foreground">{unit}</div>
		</div>
	);
}

function StabilityDot({ stability }: { stability: string | null | undefined }) {
	const level = stability ?? "stable";
	const colorClass =
		level === "stable"
			? "bg-emerald-500"
			: level === "beta"
				? "bg-amber-500"
				: "bg-red-500";
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span
					className={cn(
						"inline-block h-2 w-2 rounded-full shrink-0",
						colorClass,
					)}
				/>
			</TooltipTrigger>
			<TooltipContent side="top" className="text-xs">
				{level.charAt(0).toUpperCase() + level.slice(1)}
			</TooltipContent>
		</Tooltip>
	);
}

/** Rendered only inside an open tooltip, so reading the browser clock cannot cause a hydration mismatch. */
function LocalPeakPricingSchedule({
	peakPricing,
}: {
	peakPricing: NonNullable<ApiModelProviderMapping["peakPricing"]>;
}) {
	const now = new Date();
	const utcOffsetMinutes = -now.getTimezoneOffset();
	const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const offsetLabel =
		new Intl.DateTimeFormat("en-US", { timeZoneName: "shortOffset" })
			.formatToParts(now)
			.find((part) => part.type === "timeZoneName")?.value ?? "";
	return (
		<div className="max-w-64 space-y-1">
			<p className="font-medium">
				In your time zone ({timeZone}, {offsetLabel})
			</p>
			<p>Peak: {formatLocalPeakWindows(peakPricing, utcOffsetMinutes)}.</p>
			<p>All other times are off-peak.</p>
		</div>
	);
}

function isImageGenModel(model: Pick<ApiModel, "output">): boolean {
	return Array.isArray(model.output) && model.output.includes("image");
}

function hasEstimatedImageCost(mapping: ApiModelProviderMapping): boolean {
	return Boolean(
		mapping.imageOutputPrice && mapping.imageOutputTokensByResolution,
	);
}

const MAPPING_CAPABILITY_ICONS = {
	streaming: Zap,
	vision: Eye,
	audio: Volume2,
	document: FileText,
	tools: Wrench,
	reasoning: Brain,
	reasoningMaxTokens: SlidersHorizontal,
	jsonOutput: Braces,
	jsonOutputSchema: Blocks,
	webSearch: Search,
	realtime: Radio,
	rerank: ListFilter,
	batchEndpoints: Layers,
} satisfies Record<(typeof MAPPING_CAPABILITIES)[number]["key"], typeof Zap>;

export function ModelCard({
	model,
	shouldShowStabilityWarning,
	getCapabilityIcons,
	goToModel,
	formatPrice,
	renderCta,
}: {
	model: ModelWithProviders;
	getCapabilityIcons: (
		provider: ApiModelProviderMapping,
		model?: ApiModel,
	) => {
		icon: React.ComponentType<{ className?: string; size?: number | string }>;
		label: string;
		color: string;
	}[];
	shouldShowStabilityWarning: (
		stability?: StabilityLevel | null,
	) => boolean | undefined;
	goToModel: () => void;
	formatPrice: (
		price: string | null | undefined,
		discount?: string | null,
	) => string | React.JSX.Element;
	renderCta?: (args: {
		modelId: string;
		output?: readonly string[] | null;
		size?: "default" | "sm";
		className?: string;
		iconClassName?: string;
		onClick?: (e: React.MouseEvent) => void;
	}) => React.ReactNode;
}) {
	const [copiedModel, setCopiedModel] = useState<string | null>(null);
	const [showAllProviders, setShowAllProviders] = useState(false);

	const copyToClipboard = async (text: string) => {
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			return;
		}
		setCopiedModel(text);
		setTimeout(() => setCopiedModel(null), 2000);
	};

	const now = new Date();
	const allHaveDeactivatedAt =
		model.providerDetails.length > 0 &&
		model.providerDetails.every(({ provider }) => provider.deactivatedAt);
	const showModelDeactivationStatus =
		allHaveDeactivatedAt &&
		model.providerDetails.every(({ provider }) =>
			shouldShowDeactivationNotice(provider, now),
		);
	const allHaveDeprecatedAt =
		!showModelDeactivationStatus &&
		model.providerDetails.length > 0 &&
		model.providerDetails.every(({ provider }) => provider.deprecatedAt);
	const deactivationAllPast =
		allHaveDeactivatedAt &&
		model.providerDetails.every(
			({ provider }) => new Date(provider.deactivatedAt!) <= now,
		);
	const isAllScheduled =
		allHaveDeactivatedAt &&
		!deactivationAllPast &&
		model.providerDetails.every(({ provider }) =>
			shouldShowDeactivationNotice(provider, now),
		);
	const deprecationAllPast =
		allHaveDeprecatedAt &&
		model.providerDetails.every(
			({ provider }) => new Date(provider.deprecatedAt!) <= now,
		);
	// Org directory only: every provider mapping fails the viewing org's
	// compliance policy, so the model is not routable for this org at all.
	const allBlocked =
		model.providerDetails.length > 0 &&
		model.providerDetails.every(
			({ provider }) => provider.blockedReasons?.length,
		);
	const blockedReasons = allBlocked
		? Array.from(
				new Set(
					model.providerDetails.flatMap(
						({ provider }) => provider.blockedReasons ?? [],
					),
				),
			)
		: [];

	const hasProviderStabilityWarning = (
		provider: ApiModelProviderMapping,
	): boolean => {
		return (
			provider.stability !== null &&
			provider.stability !== undefined &&
			["unstable", "experimental"].includes(provider.stability)
		);
	};

	// Group provider details by providerId to handle regional pricing
	const groupedByProvider = useMemo(() => {
		const map = new Map<
			string,
			{
				providerInfo: ApiProvider;
				providerId: string;
				mappings: ApiModelProviderMapping[];
			}
		>();
		for (const { provider, providerInfo } of model.providerDetails) {
			const key = provider.providerId;
			if (!map.has(key)) {
				map.set(key, {
					providerInfo,
					providerId: key,
					mappings: [],
				});
			}
			map.get(key)!.mappings.push(provider);
		}
		// Providers with a marketing badge first
		return Array.from(map.values()).sort(
			(a, b) =>
				Number(Boolean(b.providerInfo?.modelCardBadge)) -
				Number(Boolean(a.providerInfo?.modelCardBadge)),
		);
	}, [model.providerDetails]);

	// Determine the best discount across all providers for the header badge
	const bestDiscount = useMemo(() => {
		let max = 0;
		for (const { provider } of model.providerDetails) {
			if (provider.discount) {
				const d = parseFloat(provider.discount);
				if (d > max) {
					max = d;
				}
			}
		}
		return max;
	}, [model.providerDetails]);

	// Get capabilities as union across all providers
	const capabilities = useMemo(() => {
		if (model.providerDetails.length === 0) {
			return [];
		}
		const seen = new Set<string>();
		const result: ReturnType<typeof getCapabilityIcons> = [];
		for (const { provider } of model.providerDetails) {
			for (const cap of getCapabilityIcons(provider, model)) {
				if (!seen.has(cap.label)) {
					seen.add(cap.label);
					result.push(cap);
				}
			}
		}
		return result;
	}, [model, getCapabilityIcons]);

	return (
		<TooltipProvider>
			<Card
				className="group relative overflow-hidden border border-border/50 bg-background hover:border-border transition-all duration-200 cursor-pointer py-0"
				onClick={goToModel}
				role="link"
				tabIndex={0}
				onKeyDown={(e) => {
					if (e.target === e.currentTarget && e.key === "Enter") {
						goToModel();
					}
				}}
			>
				{/* Subtle top accent line */}
				<div className="h-px bg-gradient-to-r from-transparent via-primary/30 to-transparent" />

				<div className="p-5">
					{/* Header: Model name + meta */}
					<div className="mb-4">
						<div className="flex items-start justify-between gap-3 mb-2">
							<div className="min-w-0 flex-1">
								<h2 className="text-lg font-bold text-foreground tracking-tight truncate">
									{model.name ?? model.id}
								</h2>
							</div>
							<div className="flex items-center gap-1.5 shrink-0">
								{shouldShowStabilityWarning(model.stability) && (
									<AlertTriangle className="h-4 w-4 text-amber-400" />
								)}
								<div
									onClick={(e) => e.stopPropagation()}
									onMouseDown={(e) => e.stopPropagation()}
								>
									<ModelCodeExampleDialog modelId={model.id} />
								</div>
							</div>
						</div>

						<div className="flex flex-wrap items-center gap-1.5">
							<Badge
								variant="secondary"
								className="text-[10px] font-medium bg-muted/80 text-muted-foreground border-0 px-2 py-0.5"
							>
								{model.family}
							</Badge>
							{model.virtualModelTarget && (
								<Tooltip>
									<TooltipTrigger asChild>
										<Badge
											variant="outline"
											className="text-[10px]"
											tabIndex={0}
										>
											Virtual model
										</Badge>
									</TooltipTrigger>
									<TooltipContent>
										<p>
											Currently {model.virtualModelTarget}. The served version
											and pricing may change.
										</p>
									</TooltipContent>
								</Tooltip>
							)}
							{model.premium && (
								<Badge className="text-[10px] px-2 py-0.5 font-semibold bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
									<Gem className="h-2.5 w-2.5" />
									Premium
								</Badge>
							)}
							{model.providerDetails.some(({ provider }) =>
								isEuMapping(provider),
							) && (
								<InferenceLocationBadge
									location="eu"
									className="h-5 px-1.5 text-[10px]"
								/>
							)}
							{bestDiscount > 0 && (
								<Badge className="text-[10px] px-2 py-0.5 font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
									{Math.round(bestDiscount * 100)}% off
								</Badge>
							)}
							{model.source === "custom" && (
								<Badge
									variant="outline"
									className="text-[10px] px-2 py-0.5 font-medium"
								>
									Custom
								</Badge>
							)}
							{allBlocked && (
								<Tooltip>
									<TooltipTrigger asChild>
										<Badge className="text-[10px] px-2 py-0.5 font-semibold bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/20 cursor-help">
											<Ban className="h-2.5 w-2.5" />
											Not eligible
										</Badge>
									</TooltipTrigger>
									<TooltipContent className="max-w-xs">
										<p className="text-xs font-medium mb-1">
											Not available under your organization&apos;s compliance
											policy:
										</p>
										<ul
											className={cn(
												"text-xs",
												blockedReasons.length > 1 &&
													"list-disc pl-4 space-y-0.5",
											)}
										>
											{blockedReasons.map((reason) => (
												<li key={reason}>{reason}</li>
											))}
										</ul>
									</TooltipContent>
								</Tooltip>
							)}
							{deactivationAllPast && (
								<ModelStatusBadge status="deactivated" isPast />
							)}
							{isAllScheduled && <ModelStatusBadge status="scheduled" />}
							{allHaveDeprecatedAt && (
								<ModelStatusBadge
									status="deprecated"
									isPast={deprecationAllPast}
								/>
							)}
						</div>
					</div>

					{/* Model ID bar */}
					<div className="flex items-center gap-1.5 px-2.5 py-2 rounded-md bg-muted/50 border border-border/50 mb-4">
						<code className="text-xs font-mono text-muted-foreground flex-1 truncate">
							{model.id}
						</code>
						<Button
							variant="ghost"
							size="sm"
							className="h-6 w-6 p-0 shrink-0 text-muted-foreground/60 hover:text-foreground hover:bg-transparent"
							onClick={(e) => {
								e.stopPropagation();
								void copyToClipboard(model.id);
							}}
							title="Copy model ID"
						>
							{copiedModel === model.id ? (
								<Check className="h-3.5 w-3.5 text-emerald-400" />
							) : (
								<Copy className="h-3.5 w-3.5" />
							)}
						</Button>
					</div>

					{/* Capabilities row */}
					{capabilities.length > 0 && (
						<div className="flex flex-wrap gap-1.5 mb-4">
							{capabilities.map(({ icon: Icon, label, color }) => (
								<Tooltip key={label}>
									<TooltipTrigger asChild>
										<div
											className={cn(
												"inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium cursor-help transition-colors",
												"bg-muted/50 text-muted-foreground hover:bg-muted border border-transparent hover:border-border/50",
											)}
										>
											<Icon size={12} className={color} />
											{label}
										</div>
									</TooltipTrigger>
									<TooltipContent side="top" className="text-xs">
										Supports {label.toLowerCase()}
									</TooltipContent>
								</Tooltip>
							))}
						</div>
					)}

					{/* Providers section */}
					<div className="space-y-3">
						{(showAllProviders
							? groupedByProvider
							: groupedByProvider.slice(0, 1)
						).map(({ providerInfo, providerId, mappings }) => {
							const ProviderIcon = getProviderIcon(providerId);
							// Determine if this provider has multiple regions
							const hasRegions =
								mappings.length > 1 ||
								(mappings.length === 1 && !!mappings[0].region);

							return (
								<ProviderSection
									key={providerId}
									modelId={model.id}
									providerInfo={providerInfo}
									providerId={providerId}
									ProviderIcon={ProviderIcon}
									mappings={mappings}
									hasRegions={hasRegions}
									hasProviderStabilityWarning={hasProviderStabilityWarning}
									formatPrice={formatPrice}
									copyToClipboard={copyToClipboard}
									copiedModel={copiedModel}
									isImageGen={isImageGenModel(model)}
								/>
							);
						})}

						{groupedByProvider.length > 1 && (
							<button
								type="button"
								className="w-full flex items-center justify-center gap-1.5 py-2 text-xs text-muted-foreground hover:text-foreground transition-colors"
								onClick={(e) => {
									e.stopPropagation();
									setShowAllProviders((v) => !v);
								}}
							>
								{showAllProviders ? (
									<>
										<ChevronUp className="h-3.5 w-3.5" />
										Fewer providers
									</>
								) : (
									<>
										<ChevronDown className="h-3.5 w-3.5" />
										{groupedByProvider.length - 1} more provider
										{groupedByProvider.length - 1 > 1 ? "s" : ""}
									</>
								)}
							</button>
						)}
					</div>

					{/* CTA */}
					<div className="mt-4 pt-4 border-t border-border/30">
						{renderCta?.({
							// First displayed provider this org may route to.
							modelId: `${
								groupedByProvider.find(({ mappings }) =>
									mappings.some((mapping) => !mapping.blockedReasons?.length),
								)?.providerId ?? groupedByProvider[0]?.providerId
							}/${model.id}`,
							output: model.output,
							onClick: (e) => e.stopPropagation(),
						})}
					</div>
				</div>
			</Card>
		</TooltipProvider>
	);
}

function ShareDropdown({
	modelId,
	providerId,
}: {
	modelId: string;
	providerId: string;
}) {
	const [urlCopied, setUrlCopied] = useState(false);
	const shareUrl = `https://llmgateway.io/models/${encodeURIComponent(modelId)}/${encodeURIComponent(providerId)}`;
	const shareTitle = `${providerId} - ${modelId} on LLM Gateway`;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="sm"
					className="h-6 w-6 p-0 text-muted-foreground/60 hover:text-foreground hover:bg-transparent"
					onClick={(e) => e.stopPropagation()}
					title="Share"
				>
					<Share2 className="h-3 w-3" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuItem
					onClick={async (e) => {
						e.stopPropagation();
						try {
							await navigator.clipboard.writeText(shareUrl);
						} catch {
							return;
						}
						setUrlCopied(true);
						setTimeout(() => setUrlCopied(false), 2000);
					}}
					className="cursor-pointer"
				>
					{urlCopied ? (
						<Check className="h-4 w-4 mr-2 text-green-500" />
					) : (
						<Copy className="h-4 w-4 mr-2" />
					)}
					{urlCopied ? "Copied!" : "Copy URL"}
				</DropdownMenuItem>
				<DropdownMenuItem asChild className="cursor-pointer">
					<a
						href={`https://x.com/intent/tweet?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(shareTitle)}`}
						target="_blank"
						rel="noopener noreferrer"
						onClick={(e) => e.stopPropagation()}
					>
						<XIcon className="h-4 w-4 mr-2" />
						Share on X
					</a>
				</DropdownMenuItem>
				<DropdownMenuItem asChild className="cursor-pointer">
					<a
						href={`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}`}
						target="_blank"
						rel="noopener noreferrer"
						onClick={(e) => e.stopPropagation()}
					>
						<Linkedin className="h-4 w-4 mr-2" />
						Share on LinkedIn
					</a>
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function ProviderSection({
	modelId,
	providerInfo,
	providerId,
	ProviderIcon,
	mappings,
	hasRegions,
	hasProviderStabilityWarning,
	formatPrice,
	copyToClipboard,
	copiedModel,
	isImageGen = false,
	detailed = false,
	providerHref,
	headerExtra,
}: {
	modelId: string;
	providerInfo: ApiProvider;
	providerId: string;
	ProviderIcon: React.ComponentType<{ className?: string }> | null;
	mappings: ApiModelProviderMapping[];
	hasRegions: boolean;
	hasProviderStabilityWarning: (provider: ApiModelProviderMapping) => boolean;
	formatPrice: (
		price: string | null | undefined,
		discount?: string | null,
		align?: "center" | "end",
		multiplier?: number,
	) => string | React.JSX.Element;
	copyToClipboard: (text: string) => void;
	copiedModel: string | null;
	isImageGen?: boolean;
	detailed?: boolean;
	/** Links the provider name to the provider's page when set. */
	providerHref?: string;
	headerExtra?: React.ReactNode;
}) {
	const [selectedRegion, setSelectedRegion] = useState<
		string | null | undefined
	>();
	const mappingDetailsId = useId();
	const [showTokenPricing, setShowTokenPricing] = useState(false);
	const [showMappingDetails, setShowMappingDetails] = useState(false);
	const [timeBasedPricingMode, setTimeBasedPricingMode] = useState<
		"peak" | "offPeak"
	>("peak");
	const [selectedServiceTierId, setSelectedServiceTierId] =
		useState("standard");
	const activeMapping =
		mappings.find(
			(mapping) =>
				selectedRegion !== undefined &&
				(mapping.region ?? null) === selectedRegion,
		) ?? getDefaultProviderMapping(mappings);
	const isDeactivated = isMappingDeactivated(activeMapping);
	const isScheduled =
		!isDeactivated &&
		isDeactivationScheduledSoon(
			activeMapping,
			undefined,
			MODEL_DEACTIVATION_NOTICE_DAYS,
		);
	const showDeactivationNotice = isDeactivated || isScheduled;
	const mappingCapabilities = getMappingCapabilities(activeMapping);
	const hasMappingDetails =
		mappingCapabilities.length > 0 ||
		(activeMapping.reasoningEfforts?.length ?? 0) > 0 ||
		(activeMapping.supportedParameters?.length ?? 0) > 0;
	const supportedServiceTierIds = new Set(activeMapping.serviceTiers ?? []);
	const serviceTiers = (providerInfo.serviceTiers ?? []).filter((tier) =>
		supportedServiceTierIds.has(tier.id),
	);
	const activeServiceTierId =
		selectedServiceTierId === "standard" ||
		serviceTiers.some((tier) => tier.id === selectedServiceTierId)
			? selectedServiceTierId
			: "standard";
	const serviceTierMultiplier =
		serviceTiers.find((tier) => tier.id === activeServiceTierId)?.multiplier ??
		1;
	const providerModelId = activeMapping.region
		? `${providerId}/${modelId}:${activeMapping.region}`
		: `${providerId}/${modelId}`;
	const hasImageCostEstimate = hasEstimatedImageCost(activeMapping);
	const shouldShowTokenPricing =
		!isImageGen || showTokenPricing || !hasImageCostEstimate;
	const ocrPagePrice = parseFloat(activeMapping.ocrPagePrice ?? "0");
	// OCR is billed per page; its zero token prices would read as "free".
	const isOcrPagePriced =
		ocrPagePrice > 0 &&
		!(parseFloat(activeMapping.inputPrice ?? "0") > 0) &&
		!(parseFloat(activeMapping.outputPrice ?? "0") > 0);
	const timeBasedPrices = activeMapping.peakPricing?.[timeBasedPricingMode];
	const displayedInputPrice =
		timeBasedPrices?.inputPrice ?? activeMapping.inputPrice;
	const displayedCachedInputPrice =
		timeBasedPrices?.cachedInputPrice ?? activeMapping.cachedInputPrice;
	const displayedOutputPrice =
		timeBasedPrices?.outputPrice ?? activeMapping.outputPrice;
	const pricingSchedule = activeMapping.peakPricing
		? formatPeakPricingSchedule(activeMapping.peakPricing)
		: null;
	const providerBrandUrl =
		providerInfo.airsideIconUrl ?? providerInfo.airsideLogoUrl;
	const providerMark = (
		<div className="w-5 h-5 rounded flex items-center justify-center shrink-0">
			{providerBrandUrl ? (
				<CarrierMark
					src={providerBrandUrl}
					className="h-4 w-4 object-contain"
				/>
			) : ProviderIcon ? (
				<ProviderIcon className="h-4 w-4" />
			) : (
				<span className="text-[10px] font-bold text-muted-foreground">
					{(providerInfo.name ?? providerId).charAt(0).toUpperCase()}
				</span>
			)}
		</div>
	);

	return (
		<div className="flex flex-1 flex-col rounded-lg border border-border/50 bg-muted/20 overflow-hidden">
			{/* Provider header */}
			<div className="flex items-center justify-between gap-2 px-3 py-2.5 border-b border-border/30">
				<div className="flex items-center gap-2 min-w-0">
					{providerHref ? (
						<Link
							href={providerHref}
							onClick={(e) => e.stopPropagation()}
							className="group/provider flex items-center gap-2 min-w-0"
							title={`About ${providerInfo?.name ?? providerId}`}
						>
							{providerMark}
							<span className="text-sm font-semibold text-foreground truncate underline-offset-4 decoration-border group-hover/provider:underline">
								{providerInfo?.name ?? providerId}
							</span>
							<ArrowUpRight className="h-3 w-3 shrink-0 text-muted-foreground/50 transition-[transform,color] duration-150 ease-out group-hover/provider:text-foreground group-hover/provider:translate-x-px group-hover/provider:-translate-y-px" />
						</Link>
					) : (
						<>
							{providerMark}
							<span className="text-sm font-semibold text-foreground truncate">
								{providerInfo?.name ?? providerId}
							</span>
						</>
					)}
					<StabilityDot stability={activeMapping.stability} />
					{hasProviderStabilityWarning(activeMapping) && (
						<AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
					)}
					{providerInfo?.modelCardBadge && (
						<Badge className="text-[10px] px-1.5 py-0 h-4 gap-1 font-semibold whitespace-nowrap shrink-0 bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
							<Zap className="h-2.5 w-2.5" />
							{providerInfo.modelCardBadge}
						</Badge>
					)}
					{hasBatchSupport(activeMapping) && (
						<Tooltip>
							<TooltipTrigger asChild>
								<a
									href={BATCH_DOCS_URL}
									target="_blank"
									rel="noopener noreferrer"
									onClick={(e) => e.stopPropagation()}
									aria-label={`Batch API: ${batchSupportDescription(activeMapping.batchEndpoints)}`}
									className="shrink-0"
								>
									<Badge className="text-[10px] px-1.5 py-0 h-4 gap-1 font-semibold whitespace-nowrap bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-300 border border-fuchsia-500/20 hover:bg-fuchsia-500/15">
										<Layers className="h-2.5 w-2.5" aria-hidden="true" />
										Batch
									</Badge>
								</a>
							</TooltipTrigger>
							<TooltipContent side="top" className="max-w-xs text-xs">
								{batchSupportDescription(activeMapping.batchEndpoints)} Learn
								more in the Batch API docs.
							</TooltipContent>
						</Tooltip>
					)}
					{headerExtra}
				</div>
				<div className="flex items-center gap-1 shrink-0">
					{serviceTiers.length > 0 && (
						<div
							className="flex h-6 items-center rounded-md border border-border/50 bg-background/80 p-0.5"
							aria-label="Service tier"
						>
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									setSelectedServiceTierId("standard");
								}}
								className={cn(
									"inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] font-medium leading-none transition-colors",
									activeServiceTierId === "standard"
										? "bg-muted text-foreground shadow-sm"
										: "text-muted-foreground hover:text-foreground",
								)}
								aria-pressed={activeServiceTierId === "standard"}
								title="Standard pricing (1x)"
							>
								<span>Std</span>
								<span
									className={cn(
										"text-[9px] font-medium",
										activeServiceTierId === "standard"
											? "text-foreground/65"
											: "text-muted-foreground",
									)}
								>
									1x
								</span>
							</button>
							{serviceTiers.map((tier) => {
								const isSelected = activeServiceTierId === tier.id;
								return (
									<button
										key={tier.id}
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											setSelectedServiceTierId(tier.id);
										}}
										className={cn(
											"inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] font-medium leading-none transition-colors",
											isSelected
												? "bg-muted text-foreground shadow-sm"
												: "text-muted-foreground hover:text-foreground",
										)}
										aria-pressed={isSelected}
										title={`${tier.name} (${tier.multiplier}x pricing)`}
									>
										<span>{tier.name}</span>
										<span
											className={cn(
												"text-[9px] font-medium",
												isSelected
													? "text-foreground/65"
													: "text-muted-foreground",
											)}
										>
											{tier.multiplier}x
										</span>
									</button>
								);
							})}
						</div>
					)}
					<ShareDropdown modelId={modelId} providerId={providerId} />
					<Button
						variant="ghost"
						size="sm"
						className="h-6 w-6 p-0 text-muted-foreground/60 hover:text-foreground hover:bg-transparent"
						onClick={(e) => {
							e.stopPropagation();
							copyToClipboard(providerModelId);
						}}
						title="Copy provider/model ID"
					>
						{copiedModel === providerModelId ? (
							<Check className="h-3 w-3 text-emerald-400" />
						) : (
							<Copy className="h-3 w-3" />
						)}
					</Button>
					<div
						onClick={(e) => e.stopPropagation()}
						onMouseDown={(e) => e.stopPropagation()}
					>
						<ModelCodeExampleDialog modelId={providerModelId} />
					</div>
				</div>
			</div>

			{/* Region tabs (if applicable) */}
			{hasRegions && (
				<div className="flex items-center gap-0.5 px-3 py-1.5 border-b border-border/30 bg-muted/30 overflow-x-auto">
					<Globe className="h-3 w-3 text-muted-foreground/50 shrink-0 mr-1" />
					{mappings.length > 1 ? (
						mappings.map((mapping, idx) => (
							<button
								key={`${mapping.providerId}-${mapping.region ?? "default"}-${idx}`}
								type="button"
								aria-pressed={activeMapping === mapping}
								title={mapping.region ?? undefined}
								onClick={(e) => {
									e.stopPropagation();
									setSelectedRegion(mapping.region ?? null);
								}}
								className={cn(
									"inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium transition-colors whitespace-nowrap",
									activeMapping === mapping
										? "bg-background text-foreground shadow-sm border border-border/50"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{mappingRegionLabel(mapping) ?? "Default"}
								<InferenceLocationBadge
									location={mappingInferenceLocation(mapping)}
								/>
							</button>
						))
					) : (
						<span
							className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium text-foreground whitespace-nowrap"
							title={activeMapping.region ?? undefined}
						>
							{mappingRegionLabel(activeMapping)}
							<InferenceLocationBadge
								location={mappingInferenceLocation(activeMapping)}
							/>
						</span>
					)}
				</div>
			)}

			{/* Content */}
			<div className="px-3 py-3 space-y-3">
				{/* Context + deprecation info */}
				<div className="flex items-center justify-between text-xs">
					<span className="flex items-center gap-3 text-muted-foreground">
						<span>
							Context:{" "}
							<span className="text-foreground font-medium">
								{activeMapping.contextSize
									? formatContextSize(activeMapping.contextSize)
									: "—"}
							</span>
						</span>
						{activeMapping.quantization && (
							<span>
								Quant:{" "}
								<span className="text-foreground font-medium uppercase">
									{activeMapping.quantization}
								</span>
							</span>
						)}
					</span>
					{activeMapping.discount && parseFloat(activeMapping.discount) > 0 && (
						<Badge className="text-[10px] px-1.5 py-0 h-4 font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
							{Math.round(parseFloat(activeMapping.discount) * 100)}% off
						</Badge>
					)}
				</div>

				{/* Deprecation/deactivation warnings */}
				{(activeMapping.deprecatedAt || showDeactivationNotice) && (
					<div className="flex flex-wrap gap-1.5">
						{activeMapping.deprecatedAt && (
							<Badge
								variant="outline"
								className="text-[10px] px-2 py-0.5 gap-1 bg-amber-500/5 text-amber-600 dark:text-amber-400 border-amber-500/20"
							>
								<AlertTriangle className="h-2.5 w-2.5" />
								{formatDeprecationDate(
									activeMapping.deprecatedAt,
									"deprecated",
								)}
							</Badge>
						)}
						{isDeactivated && (
							<Badge
								variant="outline"
								className="text-[10px] px-2 py-0.5 gap-1 bg-red-500/5 text-red-600 dark:text-red-400 border-red-500/20"
							>
								<AlertCircle className="h-2.5 w-2.5" />
								{formatDeprecationDate(
									activeMapping.deactivatedAt!,
									"deactivated",
								)}
							</Badge>
						)}
						{isScheduled && (
							<Badge
								variant="outline"
								className="text-[10px] px-2 py-0.5 gap-1 bg-amber-500/5 text-amber-600 dark:text-amber-400 border-amber-500/20"
							>
								<Clock className="h-2.5 w-2.5" />
								{formatDeprecationDate(
									activeMapping.deactivatedAt!,
									"deactivated",
								)}
							</Badge>
						)}
					</div>
				)}

				{/* Per-image summary for image-gen models */}
				{isImageGen &&
					(() => {
						const discountNum = discountFraction(activeMapping.discount);
						const requestPriceNum =
							activeMapping.requestPrice !== null &&
							activeMapping.requestPrice !== undefined
								? parseFloat(activeMapping.requestPrice)
								: 0;
						let perImage: number | null = null;
						let label = "Per image";
						let outputCost = 0;
						let resolutionKey: string | null = null;
						if (
							activeMapping.imageOutputPrice &&
							activeMapping.imageOutputTokensByResolution
						) {
							const outPrice = parseFloat(activeMapping.imageOutputPrice);
							const entries = Object.entries(
								activeMapping.imageOutputTokensByResolution,
							);
							const preferred =
								entries.find(([k]) => k !== "default") ?? entries[0];
							if (preferred) {
								outputCost = preferred[1] * outPrice;
								resolutionKey = preferred[0];
							}
							if (requestPriceNum > 0 || outputCost > 0) {
								perImage =
									(requestPriceNum + outputCost) * serviceTierMultiplier;
								if (resolutionKey) {
									label = `Per image (${resolutionKey})`;
								}
							}
						}
						if (perImage === null && activeMapping.perImagePrice) {
							const tierEntries = Object.entries(
								activeMapping.perImagePrice,
							).filter(([k]) => k !== "default");
							const entries =
								tierEntries.length > 0
									? tierEntries
									: Object.entries(activeMapping.perImagePrice);
							const values = entries
								.map(([, v]) => parseFloat(v))
								.filter(Number.isFinite);
							if (values.length > 0) {
								const min = Math.min(...values);
								const max = Math.max(...values);
								perImage = max * serviceTierMultiplier;
								if (min !== max) {
									const maxKey = entries.find(
										([, v]) => parseFloat(v) === max,
									)?.[0];
									label = maxKey
										? `Per image (${maxKey}, cheaper at lower resolutions)`
										: "Per image";
								}
							}
						}
						if (perImage === null) {
							return null;
						}
						const discounted = perImage * (1 - discountNum);
						return (
							<div className="rounded-md bg-muted/40 border border-border/30 p-3">
								<div className="flex items-center justify-between gap-2">
									<div className="text-[10px] uppercase tracking-wider text-muted-foreground">
										{label}
									</div>
									<div className="font-semibold tabular-nums text-sm">
										{discountNum > 0 ? (
											<>
												<span className="line-through text-muted-foreground mr-1 text-xs">
													${perImage.toFixed(5)}
												</span>
												<span className="text-green-600">
													${discounted.toFixed(5)}
												</span>
											</>
										) : (
											`$${perImage.toFixed(5)}`
										)}
									</div>
								</div>
							</div>
						);
					})()}

				{/* Per-character pricing for character-billed speech models */}
				{shouldShowTokenPricing &&
					activeMapping.inputCharacterPrice &&
					parseFloat(activeMapping.inputCharacterPrice) > 0 &&
					(() => {
						const discountNum = discountFraction(activeMapping.discount);
						const perThousandChars =
							parseFloat(activeMapping.inputCharacterPrice!) *
							1000 *
							serviceTierMultiplier;
						const formatChars = (value: number) =>
							`$${parseFloat(value.toFixed(5))}`;
						return (
							<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
								<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
									Per Character Pricing
								</div>
								<div className="flex justify-between text-sm">
									<span className="text-muted-foreground">Input text</span>
									<span className="font-semibold tabular-nums">
										{discountNum > 0 ? (
											<>
												<span className="line-through text-muted-foreground mr-1 text-xs">
													{formatChars(perThousandChars)}
												</span>
												<span className="text-green-600">
													{formatChars(perThousandChars * (1 - discountNum))}
												</span>
											</>
										) : (
											formatChars(perThousandChars)
										)}
										<span className="text-muted-foreground text-xs ml-0.5">
											/1K chars
										</span>
									</span>
								</div>
							</div>
						);
					})()}

				{/* Token pricing (hidden by default for image-gen models) */}
				{!shouldShowTokenPricing ||
				(activeMapping.inputCharacterPrice &&
					parseFloat(activeMapping.inputCharacterPrice) >
						0) ? null : activeMapping.perSecondPrice &&
				  Object.keys(activeMapping.perSecondPrice).length > 0 ? (
					<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
						<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
							Per Second Pricing
						</div>
						<div className="space-y-1">
							{(() => {
								const prices = activeMapping.perSecondPrice!;
								const discounted = discountFraction(activeMapping.discount) > 0;
								const label = formatPerSecondPriceLabel(
									prices,
									activeMapping.discount,
									serviceTierMultiplier,
								);
								if (label) {
									return (
										<div className="flex justify-between text-sm">
											<span className="text-muted-foreground">
												{label.tiers.length > 1 ? "Video / Audio" : "Default"}
											</span>
											<span className="font-semibold tabular-nums">
												{discounted ? (
													<>
														<span className="line-through text-muted-foreground mr-1 text-xs">
															{label.original}
														</span>
														<span className="text-green-600">
															{label.value}
														</span>
													</>
												) : (
													label.value
												)}
												<span className="text-muted-foreground text-xs ml-0.5">
													/sec
												</span>
											</span>
										</div>
									);
								}
								return Object.entries(prices).map(([key, value]) => {
									const price = effectiveUnitPrice(
										value,
										activeMapping.discount,
									);
									return price === null ? null : (
										<div key={key} className="flex justify-between text-xs">
											<span className="text-muted-foreground">{key}</span>
											<span className="font-mono tabular-nums">
												{formatPerUnitPrice(price * serviceTierMultiplier)}/sec
											</span>
										</div>
									);
								});
							})()}
						</div>
					</div>
				) : isOcrPagePriced ? (
					(() => {
						const discountNum = discountFraction(activeMapping.discount);
						const perThousandPages =
							ocrPagePrice * 1000 * serviceTierMultiplier;
						const formatPages = (value: number) => `$${value.toFixed(2)}`;
						return (
							<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
								<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
									Per Page Pricing
								</div>
								<div className="flex justify-between text-sm">
									<span className="text-muted-foreground">OCR</span>
									<span className="font-semibold tabular-nums">
										{discountNum > 0 ? (
											<>
												<span className="line-through text-muted-foreground mr-1 text-xs">
													{formatPages(perThousandPages)}
												</span>
												<span className="text-green-600">
													{formatPages(perThousandPages * (1 - discountNum))}
												</span>
											</>
										) : (
											formatPages(perThousandPages)
										)}
										<span className="text-muted-foreground text-xs ml-0.5">
											/1K pages
										</span>
									</span>
								</div>
							</div>
						);
					})()
				) : activeMapping.inputAudioHourPrice &&
				  parseFloat(activeMapping.inputAudioHourPrice) > 0 &&
				  !(parseFloat(activeMapping.inputPrice ?? "0") > 0) &&
				  !(parseFloat(activeMapping.outputPrice ?? "0") > 0) ? (
					(() => {
						const discountNum = discountFraction(activeMapping.discount);
						const perHour =
							parseFloat(activeMapping.inputAudioHourPrice!) *
							serviceTierMultiplier;
						const formatHour = (value: number) =>
							`$${parseFloat(value.toFixed(5))}`;
						return (
							<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
								<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
									Audio Transcription Pricing
								</div>
								<div className="flex justify-between text-sm">
									<span className="text-muted-foreground">Input audio</span>
									<span className="font-semibold tabular-nums">
										{discountNum > 0 ? (
											<>
												<span className="line-through text-muted-foreground mr-1 text-xs">
													{formatHour(perHour)}
												</span>
												<span className="text-green-600">
													{formatHour(perHour * (1 - discountNum))}
												</span>
											</>
										) : (
											formatHour(perHour)
										)}
										<span className="text-muted-foreground text-xs ml-0.5">
											/hour
										</span>
									</span>
								</div>
							</div>
						);
					})()
				) : (
					<div className="space-y-2">
						{activeMapping.peakPricing && (
							<div className="flex items-center justify-between gap-3">
								<span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
									Time-based pricing
								</span>
								<div
									className="flex h-7 items-center rounded-md border border-border/50 bg-background p-0.5"
									role="group"
									aria-label="Pricing rate"
								>
									{(
										[
											["peak", "Peak"],
											["offPeak", "Off-peak"],
										] as const
									).map(([mode, label]) => {
										const isSelected = timeBasedPricingMode === mode;
										return (
											<button
												key={mode}
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													setTimeBasedPricingMode(mode);
												}}
												className={cn(
													"h-6 rounded px-2 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
													isSelected
														? "bg-muted text-foreground shadow-sm"
														: "text-muted-foreground hover:text-foreground",
												)}
												aria-pressed={isSelected}
											>
												{label}
											</button>
										);
									})}
								</div>
							</div>
						)}
						<div className="grid grid-cols-3 gap-px rounded-md bg-border/30 border border-border/30 overflow-hidden">
							<div className="bg-background p-2">
								<PriceCell
									label="Input"
									price={displayedInputPrice}
									discount={activeMapping.discount}
									unit="/M tokens"
									formatPrice={formatPrice}
									multiplier={serviceTierMultiplier}
								/>
							</div>
							<div className="bg-background p-2">
								<PriceCell
									label={detailed ? "Cache Read" : "Cached"}
									price={displayedCachedInputPrice}
									discount={activeMapping.discount}
									unit="/M tokens"
									formatPrice={formatPrice}
									multiplier={serviceTierMultiplier}
								/>
							</div>
							<div className="bg-background p-2">
								<PriceCell
									label="Output"
									price={displayedOutputPrice}
									discount={activeMapping.discount}
									unit="/M tokens"
									formatPrice={formatPrice}
									multiplier={serviceTierMultiplier}
								/>
							</div>
						</div>
						{activeMapping.peakPricing && pricingSchedule && (
							<div className="flex items-start gap-2 px-0.5 pt-0.5 text-[11px] leading-relaxed text-muted-foreground">
								<CalendarClock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground/65" />
								<div>
									<p>
										<span className="font-medium text-foreground">Peak:</span>{" "}
										{pricingSchedule.peakDays}, {pricingSchedule.peakHours} UTC.
										<Tooltip>
											<TooltipTrigger asChild>
												<button
													type="button"
													onClick={(e) => e.stopPropagation()}
													className="ml-1 inline-flex align-middle text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
													aria-label="Show schedule in your time zone"
												>
													<Info className="h-3 w-3" />
												</button>
											</TooltipTrigger>
											<TooltipContent side="top" className="text-xs">
												<LocalPeakPricingSchedule
													peakPricing={activeMapping.peakPricing}
												/>
											</TooltipContent>
										</Tooltip>
									</p>
									<p>
										<span className="font-medium text-foreground">
											Off-peak:
										</span>{" "}
										{pricingSchedule.peakDays} outside those hours
										{pricingSchedule.offPeakDays
											? `, plus all day ${pricingSchedule.offPeakDays} UTC`
											: ""}
										.
									</p>
								</div>
							</div>
						)}
						{activeMapping.ocrPagePrice !== null &&
							activeMapping.ocrPagePrice !== undefined &&
							Number(activeMapping.ocrPagePrice) > 0 && (
								<div className="rounded-md bg-background border border-border/30 p-2 flex items-baseline justify-between">
									<span className="text-[10px] uppercase tracking-wider text-muted-foreground">
										OCR
									</span>
									<span className="font-mono tabular-nums text-sm">
										$
										{(
											ocrPagePrice *
											1000 *
											serviceTierMultiplier *
											(1 - discountFraction(activeMapping.discount))
										).toFixed(2)}
										<span className="text-muted-foreground text-xs">
											{" "}
											/1K pages
										</span>
									</span>
								</div>
							)}
						{detailed &&
							(activeMapping.cacheWriteInputPrice ||
								activeMapping.cacheWriteInputPrice1h) && (
								<div className="grid grid-cols-2 gap-px rounded-md bg-border/30 border border-border/30 overflow-hidden">
									<div className="bg-background p-2">
										<PriceCell
											label="Cache Write 5m"
											price={activeMapping.cacheWriteInputPrice}
											discount={activeMapping.discount}
											unit="/M tokens"
											formatPrice={formatPrice}
											multiplier={serviceTierMultiplier}
										/>
									</div>
									<div className="bg-background p-2">
										<PriceCell
											label="Cache Write 1h"
											price={
												activeMapping.cacheWriteInputPrice1h ??
												activeMapping.cacheWriteInputPrice
											}
											discount={activeMapping.discount}
											unit="/M tokens"
											formatPrice={formatPrice}
											multiplier={serviceTierMultiplier}
										/>
									</div>
								</div>
							)}
						{detailed &&
							activeMapping.outputAudioPrice !== null &&
							activeMapping.outputAudioPrice !== undefined && (
								<div className="rounded-md bg-background border border-border/30 p-2">
									<PriceCell
										label="Audio Output"
										price={activeMapping.outputAudioPrice}
										discount={activeMapping.discount}
										unit="/M tokens"
										formatPrice={formatPrice}
										multiplier={serviceTierMultiplier}
									/>
								</div>
							)}
					</div>
				)}

				{/* Tiered pricing (if applicable) */}
				{(activeMapping.pricingTiers?.length ?? 0) > 1 && (
					<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
						<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
							Tiered Pricing
						</div>
						<div className="space-y-2">
							{(() => {
								const hasCached = activeMapping.pricingTiers!.some(
									(t) =>
										t.peakPricing?.[timeBasedPricingMode].cachedInputPrice ??
										t.cachedInputPrice,
								);
								return (
									<>
										<div
											className={`grid ${hasCached ? "grid-cols-[1fr_1fr_1fr_1fr]" : "grid-cols-[1fr_1fr_1fr]"} gap-x-2 text-[10px] text-muted-foreground text-right`}
										>
											<div />
											<div>IN</div>
											{hasCached && <div>CACHED</div>}
											<div>OUT</div>
										</div>
										{activeMapping.pricingTiers!.map((pricingTier, index) => {
											const tier = {
												...pricingTier,
												...pricingTier.peakPricing?.[timeBasedPricingMode],
											};
											const discountNum = discountFraction(
												activeMapping.discount,
											);
											const prevTokens =
												activeMapping.pricingTiers![index - 1]?.upToTokens ?? 0;
											const label =
												tier.upToTokens === null
													? `>${formatNumber(prevTokens / 1000)}K tokens`
													: `≤${formatNumber(tier.upToTokens / 1000)}K tokens`;
											return (
												<div
													key={index}
													className={`grid ${hasCached ? "grid-cols-[1fr_1fr_1fr_1fr]" : "grid-cols-[1fr_1fr_1fr]"} gap-x-2 items-center text-xs`}
												>
													<span className="text-muted-foreground">{label}</span>
													<div className="font-mono tabular-nums flex justify-end">
														{formatPrice(
															tier.inputPrice,
															discountNum > 0 ? String(discountNum) : null,
															"end",
															serviceTierMultiplier,
														)}
													</div>
													{hasCached && (
														<div className="font-mono tabular-nums flex justify-end">
															{tier.cachedInputPrice
																? formatPrice(
																		tier.cachedInputPrice,
																		discountNum > 0
																			? String(discountNum)
																			: null,
																		"end",
																		serviceTierMultiplier,
																	)
																: "—"}
														</div>
													)}
													<div className="font-mono tabular-nums flex justify-end">
														{formatPrice(
															tier.outputPrice,
															discountNum > 0 ? String(discountNum) : null,
															"end",
															serviceTierMultiplier,
														)}
													</div>
												</div>
											);
										})}
									</>
								);
							})()}
						</div>
					</div>
				)}

				{/* Image pricing (if applicable) */}
				{(activeMapping.imageInputTokensByResolution ??
					activeMapping.imageOutputTokensByResolution ??
					activeMapping.imageOutputPrice) && (
					<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
						<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
							{activeMapping.imageOutputTokensByResolution
								? "Image Pricing (est. per image)"
								: "Image Pricing"}
						</div>
						{activeMapping.imageInputPrice &&
							activeMapping.imageInputTokensByResolution &&
							(() => {
								const imageInputPriceNum = parseFloat(
									activeMapping.imageInputPrice!,
								);
								const named = Object.entries(
									activeMapping.imageInputTokensByResolution!,
								).filter(([k]) => k !== "default");
								const defaultTokens =
									activeMapping.imageInputTokensByResolution!["default"];
								const entries: Array<[string, number]> =
									named.length > 0
										? named
										: defaultTokens !== undefined
											? [["any size", defaultTokens]]
											: [];
								if (entries.length === 0) {
									return null;
								}
								const discountNum = discountFraction(activeMapping.discount);
								return (
									<div className="mb-1.5">
										<div className="text-[10px] text-muted-foreground mb-0.5">
											Input
										</div>
										{entries.map(([res, tokensPerImage]) => {
											const raw =
												tokensPerImage *
												imageInputPriceNum *
												serviceTierMultiplier;
											const discounted = raw * (1 - discountNum);
											return (
												<div
													key={res}
													className="flex justify-between items-center text-xs py-0.5"
												>
													<span className="text-muted-foreground">{res}</span>
													<span className="font-mono tabular-nums">
														{discountNum > 0 ? (
															<>
																<span className="line-through text-muted-foreground mr-1">
																	~${raw.toFixed(5)}
																</span>
																<span className="text-green-600 font-semibold">
																	~${discounted.toFixed(5)}
																</span>
															</>
														) : (
															`~$${raw.toFixed(5)}`
														)}
													</span>
												</div>
											);
										})}
									</div>
								);
							})()}
						{activeMapping.imageOutputPrice &&
							!activeMapping.imageOutputTokensByResolution && (
								<div>
									<div className="text-[10px] text-muted-foreground mb-0.5">
										Image Output
									</div>
									<div className="flex justify-between items-center text-xs py-0.5">
										<span className="text-muted-foreground">Tokens</span>
										<div className="font-mono tabular-nums flex items-center gap-1">
											{formatPrice(
												activeMapping.imageOutputPrice,
												activeMapping.discount,
												"end",
												serviceTierMultiplier,
											)}
											<span className="text-muted-foreground">/M tokens</span>
										</div>
									</div>
								</div>
							)}
						{activeMapping.imageOutputPrice &&
							activeMapping.imageOutputTokensByResolution &&
							(() => {
								const imageOutputPriceNum = parseFloat(
									activeMapping.imageOutputPrice!,
								);
								const entries = Object.entries(
									activeMapping.imageOutputTokensByResolution!,
								).filter(([k]) => k !== "default");
								if (entries.length === 0) {
									return null;
								}
								const discountNum = discountFraction(activeMapping.discount);
								return (
									<div>
										<div className="text-[10px] text-muted-foreground mb-0.5">
											Output
										</div>
										{entries.map(([res, tokensPerImage]) => {
											const raw =
												tokensPerImage *
												imageOutputPriceNum *
												serviceTierMultiplier;
											const discounted = raw * (1 - discountNum);
											return (
												<div
													key={res}
													className="flex justify-between items-center text-xs py-0.5"
												>
													<span className="text-muted-foreground">{res}</span>
													<span className="font-mono tabular-nums">
														{discountNum > 0 ? (
															<>
																<span className="line-through text-muted-foreground mr-1">
																	~${raw.toFixed(5)}
																</span>
																<span className="text-green-600 font-semibold">
																	~${discounted.toFixed(5)}
																</span>
															</>
														) : (
															`~$${raw.toFixed(5)}`
														)}
													</span>
												</div>
											);
										})}
									</div>
								);
							})()}
					</div>
				)}

				{/* Per-request / per-search price (if applicable) */}
				{(!isImageGen &&
					activeMapping.requestPrice !== null &&
					activeMapping.requestPrice !== undefined &&
					parseFloat(activeMapping.requestPrice) > 0) ||
				(activeMapping.webSearchPrice !== null &&
					activeMapping.webSearchPrice !== undefined &&
					parseFloat(activeMapping.webSearchPrice) > 0) ? (
					<div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
						{!isImageGen &&
							activeMapping.requestPrice !== null &&
							activeMapping.requestPrice !== undefined &&
							parseFloat(activeMapping.requestPrice) > 0 &&
							(() => {
								const original = parseFloat(activeMapping.requestPrice);
								const discountNum = discountFraction(activeMapping.discount);
								return (
									<span>
										+{" "}
										{discountNum > 0 ? (
											<>
												<span className="line-through text-muted-foreground mr-1">
													${original.toFixed(3)}
												</span>
												<span className="text-green-600 font-semibold">
													${(original * (1 - discountNum)).toFixed(3)}
												</span>
											</>
										) : (
											`$${original.toFixed(3)}`
										)}
										<span className="text-muted-foreground"> per request</span>
									</span>
								);
							})()}
						{activeMapping.webSearchPrice !== null &&
							activeMapping.webSearchPrice !== undefined &&
							parseFloat(activeMapping.webSearchPrice) > 0 &&
							(() => {
								const original = parseFloat(activeMapping.webSearchPrice);
								const discountNum =
									activeMapping.discountExcludedCostTypes?.includes(
										"web_search",
									)
										? 0
										: discountFraction(activeMapping.discount);
								return (
									<span>
										+{" "}
										{discountNum > 0 ? (
											<>
												<span className="line-through text-muted-foreground mr-1">
													${original.toFixed(3)}
												</span>
												<span className="text-green-600 font-semibold">
													${(original * (1 - discountNum)).toFixed(3)}
												</span>
											</>
										) : (
											`$${original.toFixed(3)}`
										)}
										<span className="text-muted-foreground"> per search</span>
									</span>
								);
							})()}
					</div>
				) : null}

				{isImageGen && hasImageCostEstimate && (
					<button
						type="button"
						className="w-full flex items-center justify-center gap-1.5 py-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
						onClick={(e) => {
							e.stopPropagation();
							setShowTokenPricing((v) => !v);
						}}
					>
						{showTokenPricing ? (
							<>
								<ChevronUp className="h-3 w-3" />
								Hide token pricing
							</>
						) : (
							<>
								<ChevronDown className="h-3 w-3" />
								Expand details
							</>
						)}
					</button>
				)}

				{/* Mapping metadata, collapsed by default */}
				{hasMappingDetails && (
					<>
						{showMappingDetails && (
							<div
								id={mappingDetailsId}
								className="space-y-2.5"
								onClick={(event) => event.stopPropagation()}
							>
								{mappingCapabilities.length > 0 && (
									<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
										<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
											Capabilities
										</div>
										<div className="flex flex-wrap gap-1.5">
											{mappingCapabilities.map(({ key, label }) => {
												const Icon = MAPPING_CAPABILITY_ICONS[key];
												return (
													<Badge
														key={key}
														variant="outline"
														className="h-6 gap-1.5 border-border/60 bg-background/70 px-2 text-[10px] font-medium text-foreground"
													>
														<Icon
															className="h-3 w-3 text-primary"
															aria-hidden="true"
														/>
														{label}
													</Badge>
												);
											})}
										</div>
									</div>
								)}
								{(activeMapping.reasoningEfforts?.length ?? 0) > 0 && (
									<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
										<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
											Reasoning Efforts
										</div>
										<div className="flex flex-wrap gap-1">
											{activeMapping.reasoningEfforts!.map((effort) => (
												<Badge
													key={effort}
													variant="outline"
													className="text-[10px] px-1.5 py-0 h-4 font-mono text-muted-foreground"
												>
													{effort}
												</Badge>
											))}
										</div>
									</div>
								)}
								{(activeMapping.supportedParameters?.length ?? 0) > 0 && (
									<div className="rounded-md bg-muted/40 border border-border/30 p-2.5">
										<div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
											Supported Parameters
										</div>
										<div className="flex flex-wrap gap-1">
											{activeMapping.supportedParameters!.map((param) => (
												<Badge
													key={param}
													variant="outline"
													className="text-[10px] px-1.5 py-0 h-4 font-mono text-muted-foreground"
												>
													{param}
												</Badge>
											))}
										</div>
									</div>
								)}
							</div>
						)}
						<button
							type="button"
							aria-expanded={showMappingDetails}
							aria-controls={mappingDetailsId}
							className="w-full flex items-center justify-center gap-1.5 py-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
							onClick={(e) => {
								e.stopPropagation();
								setShowMappingDetails((v) => !v);
							}}
						>
							{showMappingDetails ? (
								<>
									<ChevronUp className="h-3 w-3" />
									Hide details
								</>
							) : (
								<>
									<ChevronDown className="h-3 w-3" />
									Show details
								</>
							)}
						</button>
					</>
				)}
			</div>
		</div>
	);
}
