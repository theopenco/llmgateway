"use client";

import { useWindowVirtualizer } from "@tanstack/react-virtual";
import {
	AlertCircle,
	AlertTriangle,
	Ban,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Code,
	Copy,
	Eye,
	Gift,
	Globe,
	Layers,
	MessageSquare,
	Wrench,
	Zap,
	Search,
	Filter,
	X,
	ArrowUpDown,
	ArrowUp,
	ArrowDown,
	Video,
	ImagePlus,
	ExternalLink,
	Gem,
	Percent,
	Scale,
	Braces,
	FileJson2,
	List,
	Grid,
	Bot,
	Boxes,
	Brain,
	Sparkles,
	PenTool,
	Sliders,
	Volume2,
	Mic,
	ListOrdered,
	SlidersHorizontal,
	Clock,
	AudioLines,
	FileText,
	Radio,
	ScanText,
	Rows3,
} from "lucide-react";
import Link from "next/link.js";
import { usePathname, useRouter, useSearchParams } from "next/navigation.js";
import React, {
	useMemo,
	useState,
	useCallback,
	useEffect,
	useDeferredValue,
	useLayoutEffect,
	useRef,
} from "react";

import { getProviderIcon } from "@/components/provider-icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Toggle } from "@/components/ui/toggle";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	getMappingStatus,
	isModelMappingStatus,
	shouldShowDeactivationNotice,
	type ModelMappingStatus,
} from "@/deactivation";
import { useIsMobile } from "@/hooks/use-mobile";
import { discountFraction } from "@/lib/discount";
import { cn } from "@/lib/utils";

import { expandVirtualModels } from "@llmgateway/models";

import {
	matchesCapability,
	matchesOutputCapabilities,
} from "./capability-filters";
import {
	formatDeprecationDate,
	formatPerImagePriceRange,
	formatPerSecondPriceLabel,
	formatPerUnitPrice,
} from "./format";
import {
	InferenceLocationBadge,
	isEuMapping,
	mappingInferenceLocation,
	parseRegionFilter,
	REGION_FILTER_LABELS,
	REGION_FILTERS,
} from "./inference-location";
import { hasBatchSupport } from "./mapping-capabilities";
import { ModelCard } from "./model-card";
import { applyCategoryFilter } from "./model-category-filters";
import {
	compareSortValues,
	effectiveTokenPrice,
	getInputAudioHourPrice,
	getInputCharacterPricePer1K,
	getMaxPerSecondPrice,
	getMinPerSecondPrice,
	hasPaidTier,
	inputPriceInUnit,
	isPriceUnitField,
	minUnitPrice,
	outputPriceInUnit,
	parseStrictPrice,
	PRICE_UNIT_FIELDS,
} from "./pricing-schedule";
import { normalizeSearchText } from "./search-normalize";
import { isVisibleMapping, isPublicDirectoryProvider } from "./status-filters";
import {
	applyUseCaseFilter,
	getExcludedCapabilityKeys,
	getImpliedCapabilityKeys,
	isUseCaseCategory,
	providerRowPassesFilters,
} from "./use-case-filters";

import type {
	ApiModel,
	ApiModelProviderMapping,
	ApiProvider,
} from "./api-types";
import type { ModelCategoryFilter } from "./model-category-filters";
import type { PriceUnitField } from "./pricing-schedule";
import type { StabilityLevel } from "@llmgateway/models";

interface ModelWithProviders extends ApiModel {
	providerDetails: Array<{
		provider: ApiModelProviderMapping;
		providerInfo: ApiProvider;
	}>;
}

interface AllModelsProps {
	children: React.ReactNode;
	models: ApiModel[];
	providers: ApiProvider[];
	title?: string;
	description?: string;
	categoryFilter?: ModelCategoryFilter;
	seoContent?: React.ReactNode;
	footer?: React.ReactNode;
	renderCta?: (args: {
		modelId: string;
		output?: readonly string[] | null;
		size?: "default" | "sm";
		className?: string;
		iconClassName?: string;
		onClick?: (e: React.MouseEvent) => void;
	}) => React.ReactNode;
	modelHrefBase?: string;
	/**
	 * The premium/standard pricing tier only matters for DevPass fair-use
	 * limits, so the filter is hidden unless the surface opts in.
	 */
	showPricingTierFilter?: boolean;
	/**
	 * Show the Lounge membership filter and the per-row "Plus" marker. Only
	 * surfaces fed by fetchModelsFromApi carry `loungePlan`, so it is opt-in.
	 */
	showLoungePlanFilter?: boolean;
	/**
	 * Use Case category applied when the URL has no `category` param
	 * (e.g. DevPass pins its directory to `code`).
	 */
	defaultCategory?: string;
	/**
	 * Hide the Use Case select entirely. Combine with `defaultCategory` when a
	 * surface is pinned to a single use case.
	 */
	hideUseCaseFilter?: boolean;
	/**
	 * Hide the page header (title, description and API docs/Compare buttons).
	 * Embedding surfaces like the dashboard render their own header instead.
	 */
	hideHeader?: boolean;
	/**
	 * Offer the "All" list mode: every result on one window-virtualized page
	 * instead of numbered pages. Only for surfaces that scroll the window.
	 */
	allowShowAll?: boolean;
}

type SortField =
	| "provider"
	| "name"
	| "inputPrice"
	| "outputPrice"
	| "cachedInputPrice"
	| "discount";
type SortDirection = "asc" | "desc";

const PRICE_UNIT_OPTIONS: {
	field: PriceUnitField;
	Icon: React.ComponentType<{ className?: string }>;
	iconClass: string;
	name: string;
	unit: string;
}[] = [
	{
		field: "perImagePrice",
		Icon: ImagePlus,
		iconClass: "text-pink-500",
		name: "Image",
		unit: "$/image",
	},
	{
		field: "perSecondPrice",
		Icon: Video,
		iconClass: "text-violet-500",
		name: "Video",
		unit: "$/sec",
	},
	{
		field: "inputCharacterPrice",
		Icon: Volume2,
		iconClass: "text-rose-500",
		name: "Speech",
		unit: "$/1K chars",
	},
	{
		field: "inputAudioHourPrice",
		Icon: Mic,
		iconClass: "text-sky-500",
		name: "Transcription",
		unit: "$/hour",
	},
];

function addedAtMs(model: ApiModel): number {
	const addedAt = model.createdAt ?? model.releasedAt;
	return addedAt ? new Date(addedAt).getTime() : 0;
}

// Newest first. Many models share a date, and the API returns ties in no fixed
// order, so the id tiebreak keeps pagination stable across fetches.
function compareNewestFirst(a: ApiModel, b: ApiModel): number {
	return addedAtMs(b) - addedAtMs(a) || a.id.localeCompare(b.id);
}

function minAcross<T>(
	items: T[],
	value: (item: T) => number | null,
): number | null {
	const values = items.map(value).filter((v): v is number => v !== null);
	return values.length > 0 ? Math.min(...values) : null;
}

function withinBounds(value: number | null, min: string, max: string) {
	if (value === null) {
		return !min && !max;
	}
	const minPrice = min ? parseFloat(min) : -Infinity;
	const maxPrice = max ? parseFloat(max) : Infinity;
	return value >= minPrice && value <= maxPrice;
}

// Capability icon type
interface CapabilityIcon {
	icon: React.ComponentType<{ className?: string; size?: number | string }>;
	label: string;
	color: string;
}

// Flattened row structure for table view
interface FlattenedModelRow {
	model: ApiModel;
	provider: ApiModelProviderMapping;
	providerInfo: ApiProvider;
	hasAdditionalPricing: boolean;
	rowKey: string;
	capabilities: CapabilityIcon[];
	ProviderIcon: React.ComponentType<{ className?: string }> | null;
}

// Helper to compute capabilities (moved outside component for performance).
// Single source of truth for capability conditions and labels in both the
// table and grid views.
function computeCapabilities(
	provider: ApiModelProviderMapping,
	model?: ApiModel,
): CapabilityIcon[] {
	const capabilities: CapabilityIcon[] = [];
	if (provider.streaming) {
		capabilities.push({
			icon: Zap,
			label: "Streaming",
			color: "text-blue-500",
		});
	}
	if (provider.vision) {
		capabilities.push({ icon: Eye, label: "Vision", color: "text-green-500" });
	}
	if (provider.audio) {
		capabilities.push({
			icon: AudioLines,
			label: "Audio Input",
			color: "text-rose-500",
		});
	}
	if (provider.document) {
		capabilities.push({
			icon: FileText,
			label: "Documents",
			color: "text-slate-500",
		});
	}
	if (provider.tools) {
		capabilities.push({
			icon: Wrench,
			label: "Tools",
			color: "text-purple-500",
		});
	}
	if (provider.reasoning) {
		capabilities.push({
			icon: MessageSquare,
			label: "Reasoning",
			color: "text-orange-500",
		});
	}
	if (provider.reasoningMaxTokens) {
		capabilities.push({
			icon: Sliders,
			label: "Reasoning Budget",
			color: "text-amber-500",
		});
	}
	if (provider.jsonOutput) {
		capabilities.push({
			icon: Braces,
			label: "JSON Output",
			color: "text-cyan-500",
		});
	}
	if (provider.jsonOutputSchema) {
		capabilities.push({
			icon: FileJson2,
			label: "Structured JSON",
			color: "text-teal-500",
		});
	}
	if (model?.output?.includes("image")) {
		capabilities.push({
			icon: ImagePlus,
			label: "Image Generation",
			color: "text-pink-500",
		});
	}
	if (model?.output?.includes("video")) {
		capabilities.push({
			icon: Video,
			label: "Video Generation",
			color: "text-violet-500",
		});
	}
	if (model?.output?.includes("audio")) {
		capabilities.push({
			icon: Volume2,
			label: "Speech Generation",
			color: "text-rose-500",
		});
	}
	if (model?.output?.includes("transcription")) {
		capabilities.push({
			icon: Mic,
			label: "Transcription",
			color: "text-sky-500",
		});
	}
	if (provider.realtime || provider.realtimeTranscription) {
		capabilities.push({
			icon: Radio,
			label: "Realtime",
			color: "text-emerald-500",
		});
	}
	if (model?.output?.includes("ocr")) {
		capabilities.push({
			icon: ScanText,
			label: "OCR",
			color: "text-lime-600",
		});
	}
	if (model?.output?.includes("embedding")) {
		capabilities.push({
			icon: Boxes,
			label: "Embeddings",
			color: "text-indigo-500",
		});
	}
	if (model?.output?.includes("rerank")) {
		capabilities.push({
			icon: ListOrdered,
			label: "Rerank",
			color: "text-amber-500",
		});
	}
	if (model?.output?.includes("decision")) {
		capabilities.push({
			icon: SlidersHorizontal,
			label: "Decisions",
			color: "text-teal-500",
		});
	}
	if (model?.output?.includes("search")) {
		capabilities.push({
			icon: Search,
			label: "Search API",
			color: "text-sky-500",
		});
	}
	if (provider.webSearch) {
		capabilities.push({
			icon: Globe,
			label: "Web Search",
			color: "text-sky-500",
		});
	}
	if (hasBatchSupport(provider)) {
		capabilities.push({
			icon: Layers,
			label: "Batch API",
			color: "text-fuchsia-500",
		});
	}
	return capabilities;
}

// Maps capability filter toggle keys to the capability label they pin to the
// front of the features column, so the icon the user is filtering by is always
// visible.
const CAPABILITY_LABEL_BY_FILTER_KEY: Record<string, string> = {
	streaming: "Streaming",
	vision: "Vision",
	audioInput: "Audio Input",
	document: "Documents",
	realtime: "Realtime",
	ocr: "OCR",
	tools: "Tools",
	reasoning: "Reasoning",
	reasoningBudget: "Reasoning Budget",
	jsonOutput: "JSON Output",
	jsonOutputSchema: "Structured JSON",
	imageGeneration: "Image Generation",
	videoGeneration: "Video Generation",
	audioGeneration: "Speech Generation",
	transcription: "Transcription",
	embedding: "Embeddings",
	rerank: "Rerank",
	decisions: "Decisions",
	searchApi: "Search API",
	webSearch: "Web Search",
	batch: "Batch API",
};

function shouldShowStabilityWarning(
	stability?: StabilityLevel | null,
): boolean {
	return (
		stability !== null &&
		stability !== undefined &&
		["unstable", "experimental"].includes(stability)
	);
}

function formatPrice(
	price: string | null | undefined,
	discount?: string | null,
) {
	const priceNum = parseStrictPrice(price);
	if (priceNum === null) {
		return "—";
	}
	const discountNum = discountFraction(discount);
	const originalPrice = (priceNum * 1e6).toFixed(2);
	if (discountNum > 0) {
		const discountedPrice = (priceNum * 1e6 * (1 - discountNum)).toFixed(2);
		return (
			<div className="flex max-w-full flex-col items-end">
				<div className="flex flex-wrap items-center justify-end gap-x-1">
					<span className="line-through text-muted-foreground text-xs">
						${originalPrice}
					</span>
					<span className="text-green-600 font-semibold">
						${discountedPrice}
					</span>
				</div>
				<span className="text-[10px] text-green-600">
					-{Math.round(discountNum * 100)}% off
				</span>
			</div>
		);
	}
	return `$${originalPrice}`;
}

// Memoized table row component for performance
const ModelTableRow = React.memo(
	({
		row,
		isExpanded,
		copiedModel,
		onToggleExpand,
		onCopy,
		onNavigate,
		formatPrice,
		modelHref,
		pinnedCapabilityKeys,
		showLoungePlan,
	}: {
		row: FlattenedModelRow;
		isExpanded: boolean;
		copiedModel: string | null;
		onToggleExpand: (rowKey: string) => void;
		onCopy: (text: string, key: string, e: React.MouseEvent) => void;
		onNavigate: (row: FlattenedModelRow) => void;
		formatPrice: (
			price: string | null | undefined,
			discount?: string | null,
		) => React.ReactNode;
		modelHref: (path: string) => string;
		pinnedCapabilityKeys: string[];
		showLoungePlan: boolean;
	}) => {
		const { ProviderIcon } = row;
		const isCustom = row.model.source === "custom";
		const blockedReasons = row.provider.blockedReasons ?? [];
		const isBlocked = blockedReasons.length > 0;
		const showDeactivationNotice = shouldShowDeactivationNotice(row.provider);
		const mappingStatus = getMappingStatus(row.provider);
		const isScheduled = mappingStatus === "scheduled";
		const inputTokenPrice = effectiveTokenPrice(
			row.provider.inputPrice,
			row.provider.discount,
		);
		const outputTokenPrice = effectiveTokenPrice(
			row.provider.outputPrice,
			row.provider.discount,
		);
		const minPerSecond = getMinPerSecondPrice(row.provider);
		const maxPerSecond = getMaxPerSecondPrice(row.provider);
		const perThousandChars = getInputCharacterPricePer1K(row.provider);
		const hasCharacterPricing =
			(parseStrictPrice(row.provider.inputCharacterPrice) ?? 0) > 0;
		// OCR bills per page; its zero token prices would read as "free".
		const ocrPagePrice = parseStrictPrice(row.provider.ocrPagePrice) ?? 0;
		const ocrPerThousandPages =
			ocrPagePrice > 0 && !inputTokenPrice && !outputTokenPrice
				? ocrPagePrice * 1000 * (1 - discountFraction(row.provider.discount))
				: null;
		const perSecondPrices = row.provider.perSecondPrice;
		const perSecondLabel = perSecondPrices
			? (formatPerSecondPriceLabel(perSecondPrices, row.provider.discount)
					?.value ??
				(minPerSecond !== null ? formatPerUnitPrice(minPerSecond) : null))
			: null;
		const audioHourPrice = getInputAudioHourPrice(row.provider);

		return (
			<>
				<TableRow
					className={cn(
						"hover:bg-muted/50 transition-colors",
						isCustom ? "cursor-default" : "cursor-pointer",
						isBlocked && "opacity-60",
					)}
					onClick={() => onNavigate(row)}
				>
					{/* Provider Column */}
					<TableCell className="font-medium">
						<div className="flex items-center gap-2">
							{row.hasAdditionalPricing ? (
								<button
									onClick={(e) => {
										e.stopPropagation();
										onToggleExpand(row.rowKey);
									}}
									className="p-0.5 hover:bg-muted rounded"
									aria-label="Toggle additional pricing details"
									aria-expanded={isExpanded}
								>
									{isExpanded ? (
										<ChevronDown className="h-4 w-4 text-muted-foreground" />
									) : (
										<ChevronRight className="h-4 w-4 text-muted-foreground" />
									)}
								</button>
							) : (
								<div className="w-5 h-5" />
							)}
							{ProviderIcon ? (
								<ProviderIcon className="w-4 h-4" />
							) : (
								<div
									className="w-4 h-4 rounded-sm flex items-center justify-center text-xs font-medium text-white"
									style={{
										backgroundColor: row.providerInfo?.color ?? "#6b7280",
									}}
								>
									{(row.providerInfo?.name ?? row.provider.providerId)
										.charAt(0)
										.toUpperCase()}
								</div>
							)}
							{isCustom ? (
								<span className="text-sm">
									{row.providerInfo?.name ?? row.provider.providerId}
								</span>
							) : (
								<Link
									href={modelHref(
										`/models/${encodeURIComponent(row.model.id)}/${row.provider.providerId}`,
									)}
									onClick={(e) => e.stopPropagation()}
									className="text-sm hover:text-primary hover:underline"
								>
									{row.providerInfo?.name ?? row.provider.providerId}
									{row.provider.region && (
										<span className="text-muted-foreground text-xs ml-1">
											({row.provider.region})
										</span>
									)}
								</Link>
							)}
							{isEuMapping(row.provider) && (
								<InferenceLocationBadge location="eu" />
							)}
							{isCustom && (
								<Badge
									variant="outline"
									className="text-[10px] px-1.5 py-0 shrink-0"
								>
									Custom
								</Badge>
							)}
							{isBlocked && (
								<Tooltip>
									<TooltipTrigger asChild>
										<span className="shrink-0 cursor-help">
											<Ban className="h-3.5 w-3.5 text-red-500" />
										</span>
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
							{showDeactivationNotice && (
								<Tooltip>
									<TooltipTrigger asChild>
										<span className="shrink-0 cursor-help">
											{isScheduled ? (
												<Clock className="h-3.5 w-3.5 text-amber-500" />
											) : (
												<AlertCircle className="h-3.5 w-3.5 text-red-500" />
											)}
										</span>
									</TooltipTrigger>
									<TooltipContent>
										<p className="text-xs">
											{formatDeprecationDate(
												row.provider.deactivatedAt!,
												"deactivated",
											)}
										</p>
									</TooltipContent>
								</Tooltip>
							)}
							{!showDeactivationNotice && row.provider.deprecatedAt && (
								<Tooltip>
									<TooltipTrigger asChild>
										<span className="shrink-0 cursor-help">
											<AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
										</span>
									</TooltipTrigger>
									<TooltipContent>
										<p className="text-xs">
											{formatDeprecationDate(
												row.provider.deprecatedAt,
												"deprecated",
											)}
										</p>
									</TooltipContent>
								</Tooltip>
							)}
							{!isCustom && (
								<ExternalLink className="h-3 w-3 text-muted-foreground" />
							)}
						</div>
					</TableCell>

					{/* Model ID Column */}
					<TableCell>
						<div className="flex items-center gap-2">
							{isCustom ? (
								<span className="font-medium text-sm">{row.model.id}</span>
							) : (
								<Link
									href={modelHref(
										`/models/${encodeURIComponent(row.model.id)}`,
									)}
									onClick={(e) => e.stopPropagation()}
									className="font-medium text-sm hover:text-primary hover:underline"
								>
									{row.model.id}
								</Link>
							)}
							{row.model.virtualModelTarget && (
								<Tooltip>
									<TooltipTrigger asChild>
										<Badge
											variant="outline"
											className="shrink-0 text-[10px]"
											tabIndex={0}
										>
											Virtual
										</Badge>
									</TooltipTrigger>
									<TooltipContent>
										<p>
											Currently {row.model.virtualModelTarget}. The served
											version and pricing may change.
										</p>
									</TooltipContent>
								</Tooltip>
							)}
							{row.model.premium && (
								<Tooltip>
									<TooltipTrigger asChild>
										<span className="shrink-0 cursor-help">
											<Gem className="h-3.5 w-3.5 text-amber-500" />
										</span>
									</TooltipTrigger>
									<TooltipContent>
										<p className="text-xs">
											Premium tier / $5+/M input or $15+/M output after public
											discounts. Subject to the weekly fair-use allowance on
											DevPass plans.
										</p>
									</TooltipContent>
								</Tooltip>
							)}
							{showLoungePlan && row.model.loungePlan === "plus" && (
								<Tooltip>
									<TooltipTrigger asChild>
										<span
											tabIndex={0}
											className="shrink-0 cursor-help rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
										>
											<Badge
												variant="outline"
												className="px-1.5 py-0 text-[10px] font-medium text-amber-600 dark:text-amber-400"
											>
												Plus
											</Badge>
											<span className="sr-only">
												: needs a Lounge Plus or Pro membership
											</span>
										</span>
									</TooltipTrigger>
									<TooltipContent>
										<p className="text-xs">
											Frontier model. In Lounge it needs a Plus or Pro
											membership; Starter doesn&apos;t include it.
										</p>
									</TooltipContent>
								</Tooltip>
							)}
							<button
								onClick={(e) => {
									// Custom models are requested as `<name>/<model>`, which is
									// already the row's model id.
									const fullId = isCustom
										? row.model.id
										: row.provider.region
											? `${row.provider.providerId}/${row.model.id}:${row.provider.region}`
											: `${row.provider.providerId}/${row.model.id}`;
									onCopy(fullId, row.rowKey, e);
								}}
								className="p-1 hover:bg-muted rounded transition-colors"
								title={copiedModel === row.rowKey ? "Copied!" : "Copy model ID"}
							>
								{copiedModel === row.rowKey ? (
									<Check className="h-3 w-3 text-green-500" />
								) : (
									<Copy className="h-3 w-3 text-muted-foreground" />
								)}
							</button>
						</div>
					</TableCell>

					{/* Input Price Column */}
					<TableCell className="text-right font-mono text-sm">
						{minPerSecond !== null && !inputTokenPrice ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="text-violet-500 cursor-help">
										{formatPerUnitPrice(minPerSecond)}/sec
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">Video per-second pricing</p>
								</TooltipContent>
							</Tooltip>
						) : ocrPerThousandPages !== null ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="text-sky-500 cursor-help">
										${ocrPerThousandPages.toFixed(2)}/1K pages
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">
										Per-page OCR pricing (not per token)
									</p>
								</TooltipContent>
							</Tooltip>
						) : hasCharacterPricing &&
						  perThousandChars !== null &&
						  !inputTokenPrice ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="text-sky-500 cursor-help">
										{formatPerUnitPrice(perThousandChars)}/1K chars
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">
										Per-character pricing (not per token)
									</p>
								</TooltipContent>
							</Tooltip>
						) : (!row.provider.inputPrice ||
								parseFloat(row.provider.inputPrice) === 0) &&
						  row.provider.requestPrice &&
						  parseFloat(row.provider.requestPrice) > 0 ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="text-amber-500 cursor-help">
										${parseFloat(row.provider.requestPrice).toFixed(3)}/req
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">Per-request pricing (not per token)</p>
								</TooltipContent>
							</Tooltip>
						) : (!row.provider.inputPrice ||
								parseFloat(row.provider.inputPrice) === 0) &&
						  row.provider.perImagePrice &&
						  Object.keys(row.provider.perImagePrice).length > 0 ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="text-amber-500 cursor-help">
										{(() => {
											const range = formatPerImagePriceRange(
												row.provider.perImagePrice,
												row.provider.discount,
											);
											return range ? `${range}/image` : "—";
										})()}
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">
										Per-image pricing by output resolution (not per token)
									</p>
								</TooltipContent>
							</Tooltip>
						) : audioHourPrice !== null && !inputTokenPrice ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="text-sky-500 cursor-help">
										{formatPerUnitPrice(audioHourPrice)}/hour
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">
										Audio transcription per-hour pricing (not per token)
									</p>
								</TooltipContent>
							</Tooltip>
						) : (
							formatPrice(row.provider.inputPrice, row.provider.discount)
						)}
					</TableCell>

					{/* Output Price Column */}
					<TableCell className="text-right font-mono text-sm">
						{maxPerSecond !== null && !outputTokenPrice ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="text-violet-500 cursor-help">
										{formatPerUnitPrice(maxPerSecond)}/sec
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">Video per-second pricing</p>
								</TooltipContent>
							</Tooltip>
						) : ocrPerThousandPages !== null ||
						  ((!row.provider.outputPrice ||
								parseFloat(row.provider.outputPrice) === 0) &&
								((row.provider.requestPrice &&
									parseFloat(row.provider.requestPrice) > 0) ||
									(row.provider.perImagePrice &&
										Object.keys(row.provider.perImagePrice).length > 0) ||
									(row.provider.inputCharacterPrice &&
										parseFloat(row.provider.inputCharacterPrice) > 0) ||
									audioHourPrice !== null)) ? (
							<span className="text-muted-foreground">—</span>
						) : (
							formatPrice(row.provider.outputPrice, row.provider.discount)
						)}
					</TableCell>

					{/* Cache Read Price Column */}
					<TableCell className="text-right font-mono text-sm">
						{formatPrice(row.provider.cachedInputPrice, row.provider.discount)}
					</TableCell>

					{/* Features Column */}
					<TableCell className="text-center">
						{(() => {
							const pinnedLabels = pinnedCapabilityKeys
								.map((key) => CAPABILITY_LABEL_BY_FILTER_KEY[key])
								.filter((label): label is string => Boolean(label));
							const ordered = [
								...pinnedLabels
									.map((label) =>
										row.capabilities.find((c) => c.label === label),
									)
									.filter((c): c is (typeof row.capabilities)[number] =>
										Boolean(c),
									),
								...row.capabilities.filter(
									(c) => !pinnedLabels.includes(c.label),
								),
							];
							const visible = ordered.slice(0, 4);
							const overflow = ordered.slice(4);
							return (
								<div className="flex justify-center gap-1">
									{visible.map(({ icon: Icon, label, color }) => (
										<div key={label} className="p-0.5" title={label}>
											<Icon className={`h-4 w-4 ${color}`} />
										</div>
									))}
									{overflow.length > 0 && (
										<Tooltip>
											<TooltipTrigger asChild>
												<button
													className="p-0.5 text-xs font-medium text-muted-foreground"
													onClick={(e) => e.stopPropagation()}
												>
													+{overflow.length}
												</button>
											</TooltipTrigger>
											<TooltipContent>
												<div className="flex flex-col gap-1 text-xs">
													{overflow.map(({ icon: Icon, label }) => (
														<span
															className="flex items-center gap-1.5"
															key={label}
														>
															<Icon className="h-4 w-4 text-background" />
															{label}
														</span>
													))}
												</div>
											</TooltipContent>
										</Tooltip>
									)}
								</div>
							);
						})()}
					</TableCell>
				</TableRow>

				{/* Expanded row for additional pricing */}
				{isExpanded && row.hasAdditionalPricing && (
					<TableRow className="bg-muted/30">
						<TableCell colSpan={6} className="py-3">
							<div className="pl-8">
								<div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">
									Additional Pricing
								</div>
								<div className="flex gap-3">
									{row.provider.webSearch && (
										<Badge
											variant="outline"
											className="text-sm px-3 py-1.5 bg-background"
										>
											<Globe className="h-4 w-4 mr-2 text-purple-500" />
											Web Search
											{row.provider.webSearchPrice &&
												parseFloat(row.provider.webSearchPrice) > 0 &&
												` $${parseFloat(row.provider.webSearchPrice).toFixed(3)}/search`}
										</Badge>
									)}
									{row.provider.requestPrice &&
										parseFloat(row.provider.requestPrice) > 0 && (
											<Badge
												variant="outline"
												className="text-sm px-3 py-1.5 bg-background"
											>
												Per Request $
												{parseFloat(row.provider.requestPrice).toFixed(3)}
											</Badge>
										)}
									{perSecondLabel !== null && (
										<Badge
											variant="outline"
											className="text-sm px-3 py-1.5 bg-background"
										>
											<Video className="h-4 w-4 mr-2 text-violet-500" />
											Video {perSecondLabel}/sec
										</Badge>
									)}
									{row.provider.perImagePrice &&
										Object.keys(row.provider.perImagePrice).length > 0 && (
											<Badge
												variant="outline"
												className="text-sm px-3 py-1.5 bg-background"
											>
												Per Image{" "}
												{formatPerImagePriceRange(
													row.provider.perImagePrice!,
													row.provider.discount,
												) ?? ""}
											</Badge>
										)}
								</div>
							</div>
						</TableCell>
					</TableRow>
				)}
			</>
		);
	},
);

const GridModelCard = React.memo(
	({
		model,
		onNavigate,
		renderCta,
	}: {
		model: ModelWithProviders;
		onNavigate: (model: ModelWithProviders) => void;
		renderCta: AllModelsProps["renderCta"];
	}) => (
		<ModelCard
			shouldShowStabilityWarning={shouldShowStabilityWarning}
			getCapabilityIcons={computeCapabilities}
			model={model}
			goToModel={() => onNavigate(model)}
			formatPrice={formatPrice}
			renderCta={renderCta}
		/>
	),
);

// Distance from the top of the document to the list, which the window
// virtualizer needs to map the page scroll offset onto list items. It moves
// whenever content above the list changes height (filter panel, banners).
function useDocumentOffset<T extends HTMLElement>() {
	const ref = useRef<T>(null);
	const [offset, setOffset] = useState(0);
	useLayoutEffect(() => {
		const update = () => {
			if (ref.current) {
				setOffset(
					Math.round(ref.current.getBoundingClientRect().top + window.scrollY),
				);
			}
		};
		update();
		const observer = new ResizeObserver(update);
		observer.observe(document.body);
		window.addEventListener("resize", update);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", update);
		};
	}, []);
	return [ref, offset] as const;
}

// Each item renders into its own <tbody> so a row plus its expanded detail
// row is measured as one unit; spacer bodies stand in for off-screen rows.
function VirtualTableBodies<T>({
	items,
	getKey,
	colSpan,
	renderItem,
}: {
	items: T[];
	getKey: (item: T) => string;
	colSpan: number;
	renderItem: (item: T) => React.ReactNode;
}) {
	const [anchorRef, scrollMargin] =
		useDocumentOffset<HTMLTableSectionElement>();
	const virtualizer = useWindowVirtualizer({
		count: items.length,
		estimateSize: () => 57,
		overscan: 12,
		scrollMargin,
		getItemKey: (index) => getKey(items[index]),
	});
	const virtualItems = virtualizer.getVirtualItems();
	const first = virtualItems[0];
	const last = virtualItems[virtualItems.length - 1];
	const paddingTop = first ? first.start - scrollMargin : 0;
	const paddingBottom = last
		? virtualizer.getTotalSize() - (last.end - scrollMargin)
		: 0;

	return (
		<>
			<tbody ref={anchorRef} aria-hidden="true">
				{paddingTop > 0 && (
					<tr>
						<td colSpan={colSpan} style={{ height: paddingTop, padding: 0 }} />
					</tr>
				)}
			</tbody>
			{virtualItems.map((virtualItem) => (
				<tbody
					key={virtualItem.key}
					data-index={virtualItem.index}
					ref={virtualizer.measureElement}
				>
					{renderItem(items[virtualItem.index])}
				</tbody>
			))}
			{paddingBottom > 0 && (
				<tbody aria-hidden="true">
					<tr>
						<td
							colSpan={colSpan}
							style={{ height: paddingBottom, padding: 0 }}
						/>
					</tr>
				</tbody>
			)}
		</>
	);
}

const GRID_COLUMN_QUERIES = [
	{ query: "(min-width: 1024px)", columns: 3 },
	{ query: "(min-width: 768px)", columns: 2 },
];

// Mirrors the grid's md:grid-cols-2 lg:grid-cols-3 breakpoints.
function useGridColumns(): number {
	const [columns, setColumns] = useState(1);
	useEffect(() => {
		const lists = GRID_COLUMN_QUERIES.map(({ query }) =>
			window.matchMedia(query),
		);
		const update = () => {
			const match = GRID_COLUMN_QUERIES.find((_, i) => lists[i].matches);
			setColumns(match?.columns ?? 1);
		};
		update();
		for (const list of lists) {
			list.addEventListener("change", update);
		}
		return () => {
			for (const list of lists) {
				list.removeEventListener("change", update);
			}
		};
	}, []);
	return columns;
}

function VirtualGrid<T>({
	items,
	getKey,
	renderItem,
}: {
	items: T[];
	getKey: (item: T) => string;
	renderItem: (item: T) => React.ReactNode;
}) {
	const columns = useGridColumns();
	const [containerRef, scrollMargin] = useDocumentOffset<HTMLDivElement>();
	const rowCount = Math.ceil(items.length / columns);
	const virtualizer = useWindowVirtualizer({
		count: rowCount,
		estimateSize: () => 440,
		overscan: 3,
		scrollMargin,
	});

	useEffect(() => {
		virtualizer.measure();
	}, [columns, virtualizer]);

	return (
		<div
			ref={containerRef}
			className="relative"
			style={{ height: virtualizer.getTotalSize() }}
		>
			{virtualizer.getVirtualItems().map((virtualRow) => (
				<div
					key={virtualRow.key}
					data-index={virtualRow.index}
					ref={virtualizer.measureElement}
					className="absolute left-0 top-0 grid w-full gap-6 pb-6"
					style={{
						gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
						transform: `translateY(${virtualRow.start - scrollMargin}px)`,
					}}
				>
					{items
						.slice(virtualRow.index * columns, (virtualRow.index + 1) * columns)
						.map((item) => (
							<React.Fragment key={getKey(item)}>
								{renderItem(item)}
							</React.Fragment>
						))}
				</div>
			))}
		</div>
	);
}

const CAPABILITY_TOGGLE_KEYS = [
	"streaming",
	"vision",
	"audioInput",
	"document",
	"tools",
	"reasoning",
	"reasoningBudget",
	"jsonOutput",
	"jsonOutputSchema",
	"imageGeneration",
	"videoGeneration",
	"audioGeneration",
	"transcription",
	"realtime",
	"embedding",
	"rerank",
	"ocr",
	"decisions",
	"searchApi",
	"webSearch",
	"batch",
	"free",
	"discounted",
] as const;

type CapabilityToggles = Record<
	(typeof CAPABILITY_TOGGLE_KEYS)[number],
	boolean
>;

const SHOW_ALL_STORAGE_KEY = "llmgateway-models-show-all";

// Storage access throws when the browser blocks site data; the list mode then
// simply is not remembered.
// Docs and gateway error messages link to `?features=tools,webSearch`.
function parseFeaturesParam(value: string | null) {
	const requested = (value ?? "").split(",");
	return CAPABILITY_TOGGLE_KEYS.filter((key) => requested.includes(key));
}

function readShowAllPreference(): boolean {
	try {
		return window.localStorage.getItem(SHOW_ALL_STORAGE_KEY) === "1";
	} catch {
		return false;
	}
}

function writeShowAllPreference(showAll: boolean): boolean {
	try {
		window.localStorage.setItem(SHOW_ALL_STORAGE_KEY, showAll ? "1" : "0");
		return true;
	} catch {
		return false;
	}
}
const TABLE_ROWS_PER_PAGE = 50;
const GRID_MODELS_PER_PAGE = 12;

export function AllModels({
	children,
	models: catalogue,
	providers,
	title,
	description,
	categoryFilter,
	seoContent,
	footer,
	renderCta,
	modelHrefBase = "",
	showPricingTierFilter = false,
	showLoungePlanFilter = false,
	defaultCategory = "all",
	hideUseCaseFilter = false,
	hideHeader = false,
	allowShowAll = false,
}: AllModelsProps) {
	const models = useMemo(() => expandVirtualModels(catalogue), [catalogue]);
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const isMobile = useIsMobile();

	const modelHref = useCallback(
		(path: string) => `${modelHrefBase}${path}`,
		[modelHrefBase],
	);

	const [viewMode, setViewMode] = useState<"table" | "grid">(
		(searchParams.get("view") as "table" | "grid") === "grid"
			? "grid"
			: "table",
	);

	useEffect(() => {
		const viewParam = searchParams.get("view");
		if (!viewParam && isMobile && viewMode !== "grid") {
			setViewMode("grid");
		}
	}, [isMobile, searchParams, viewMode]);

	const [showAll, setShowAll] = useState(
		allowShowAll && searchParams.get("all") === "1",
	);
	const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
	const [copiedModel, setCopiedModel] = useState<string | null>(null);

	// Search and filter states
	const [searchQuery, setSearchQuery] = useState(searchParams.get("q") ?? "");
	const deferredSearchQuery = useDeferredValue(searchQuery);
	const [showFilters, setShowFilters] = useState(
		searchParams.get("filters") === "1",
	);

	// Sorting states
	const sortFieldParam = searchParams.get("sortField") as SortField | null;
	const sortDirParam = searchParams.get("sortDir");
	const discountedDefault =
		categoryFilter === "discounted" && !sortFieldParam && !sortDirParam;
	const [sortField, setSortField] = useState<SortField | null>(
		sortFieldParam || (discountedDefault ? "discount" : null),
	);
	const [sortDirection, setSortDirection] = useState<SortDirection>(
		sortDirParam === "desc" || sortDirParam === "asc"
			? sortDirParam
			: discountedDefault
				? "desc"
				: "asc",
	);
	const urlCategory = searchParams.get("category");

	// The status chips are single-select: `?status=` holds at most one value.
	// A legacy `?deactivated=true` link keeps its inclusive "show deactivated
	// too" view unless an explicit status chip is also set.
	function getStatusFilterFromUrl(
		searchParams: URLSearchParams,
	): ModelMappingStatus | null {
		const status = searchParams.get("status");
		if (status && isModelMappingStatus(status) && status !== "active") {
			return status;
		}
		return null;
	}

	const [filters, setFilters] = useState(() => {
		// With the selector hidden there is no way to see or change the
		// category, so ignore any URL override and pin the default. When the
		// selector is shown, only accept a known category from the URL so an
		// unsupported value falls back to the default instead of silently
		// matching every row.
		const category = hideUseCaseFilter
			? defaultCategory
			: isUseCaseCategory(urlCategory)
				? urlCategory
				: defaultCategory;
		const linkedFeatures = parseFeaturesParam(searchParams.get("features"));
		const capabilities = Object.fromEntries(
			CAPABILITY_TOGGLE_KEYS.map((key) => [
				key,
				searchParams.get(key) === "true" || linkedFeatures.includes(key),
			]),
		) as CapabilityToggles;
		// A deep link can pair the category with a capability it excludes; the
		// toggle renders disabled, so drop the filter rather than emptying the
		// directory through a control that cannot be cleared.
		for (const key of getExcludedCapabilityKeys(category)) {
			if (key in capabilities) {
				capabilities[key as keyof typeof capabilities] = false;
			}
		}
		return {
			category,
			tier: searchParams.get("tier") ?? "all",
			loungePlan: showLoungePlanFilter
				? (searchParams.get("lounge") ?? "all")
				: "all",
			capabilities,
			selectedProvider: searchParams.get("provider") ?? "all",
			status: getStatusFilterFromUrl(searchParams),
			showDeactivated:
				searchParams.get("deactivated") === "true" &&
				getStatusFilterFromUrl(searchParams) === null,
			source: searchParams.get("source") ?? "all",
			region: parseRegionFilter(searchParams.get("region")),
			eligibleOnly: searchParams.get("eligibility") === "eligible",
			inputPrice: {
				min: searchParams.get("inputPriceMin") ?? "",
				max: searchParams.get("inputPriceMax") ?? "",
			},
			outputPrice: {
				min: searchParams.get("outputPriceMin") ?? "",
				max: searchParams.get("outputPriceMax") ?? "",
			},
			contextSize: {
				min: searchParams.get("contextSizeMin") ?? "",
				max: searchParams.get("contextSizeMax") ?? "",
			},
			priceUnit: (() => {
				const v = searchParams.get("priceUnit");
				return isPriceUnitField(v) ? v : null;
			})(),
		};
	});

	// Same-page links (e.g. the Lounge plan lists on /models) change the query
	// without remounting, so follow the URL for the Lounge plan, region and
	// panel.
	const urlLoungePlan = showLoungePlanFilter
		? (searchParams.get("lounge") ?? "all")
		: "all";
	const urlShowFilters = searchParams.get("filters") === "1";
	useEffect(() => {
		setFilters((prev) =>
			prev.loungePlan === urlLoungePlan
				? prev
				: { ...prev, loungePlan: urlLoungePlan },
		);
	}, [urlLoungePlan]);
	const urlRegion = parseRegionFilter(searchParams.get("region"));
	useEffect(() => {
		setFilters((prev) =>
			prev.region === urlRegion ? prev : { ...prev, region: urlRegion },
		);
	}, [urlRegion]);
	useEffect(() => {
		if (urlShowFilters) {
			setShowFilters(true);
		}
	}, [urlShowFilters]);

	// Org-directory extensions: the Source and Eligibility filters only appear
	// when the surface actually mixes in custom models or compliance data.
	const hasCustomModels = useMemo(
		() => models.some((model) => model.source === "custom"),
		[models],
	);
	const hasBlockedMappings = useMemo(
		() =>
			models.some((model) =>
				model.mappings.some((mapping) => mapping.blockedReasons?.length),
			),
		[models],
	);
	// The per-unit toggles only appear when the current category has image,
	// video, speech or per-hour audio pricing; a unit left in the URL is
	// ignored until then.
	const hasPerUnitData = useMemo(() => {
		const inScope = (model: ApiModel) =>
			(!categoryFilter ||
				applyCategoryFilter(categoryFilter, model, model.mappings)) &&
			(!filters.category ||
				filters.category === "all" ||
				applyUseCaseFilter(filters.category, model, model.mappings));
		return models.some(
			(model) =>
				inScope(model) &&
				model.mappings.some((mapping) =>
					PRICE_UNIT_FIELDS.some(
						(unit) => minUnitPrice(mapping, unit) !== null,
					),
				),
		);
	}, [models, categoryFilter, filters.category]);
	const priceUnit = hasPerUnitData ? filters.priceUnit : null;
	const priceUnitOption = PRICE_UNIT_OPTIONS.find(
		(option) => option.field === priceUnit,
	);

	const updateUrlWithFilters = useCallback(
		(newParams: Record<string, string | undefined>) => {
			const url = new URL(window.location.href);
			const params = url.searchParams;
			Object.entries(newParams).forEach(([key, value]) => {
				if (value !== undefined && value !== "") {
					params.set(key, value);
				} else {
					params.delete(key);
				}
			});
			// Filtering is local; avoid refetching the catalogue on each keystroke.
			window.history.replaceState(null, "", url);
		},
		[],
	);

	// Paginated stays the server-rendered default; a returning visitor's
	// stored choice is applied after hydration.
	useEffect(() => {
		if (allowShowAll && readShowAllPreference()) {
			setShowAll(true);
			updateUrlWithFilters({ all: "1", page: undefined });
		}
	}, [allowShowAll, updateUrlWithFilters]);

	// Rewrite a `?features=` deep link into the per-capability params the
	// toggles maintain, so turning one off also removes it from the URL.
	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		if (params.has("features")) {
			updateUrlWithFilters({
				features: undefined,
				...Object.fromEntries(
					parseFeaturesParam(params.get("features")).map((key) => [
						key,
						"true",
					]),
				),
			});
		}
	}, [updateUrlWithFilters]);

	const changeShowAll = useCallback(
		(next: boolean) => {
			setShowAll(next);
			writeShowAllPreference(next);
			updateUrlWithFilters({ all: next ? "1" : undefined, page: undefined });
		},
		[updateUrlWithFilters],
	);

	const setStatusFilter = useCallback(
		(status: ModelMappingStatus | null) => {
			setFilters((prev) => ({ ...prev, status, showDeactivated: false }));
			updateUrlWithFilters({
				status: status ?? undefined,
				deactivated: undefined,
				page: undefined,
			});
		},
		[updateUrlWithFilters],
	);

	const { totalModelCount, visibleProviderIds } = useMemo(() => {
		const now = new Date();
		const ids = new Set<string>();
		let totalModelCount = 0;
		for (const model of models) {
			let visible = false;
			for (const mapping of model.mappings) {
				if (
					!isVisibleMapping(
						mapping,
						{
							status: filters.status,
							showDeactivated: filters.showDeactivated,
							eligibleOnly: filters.eligibleOnly,
						},
						now,
					)
				) {
					continue;
				}
				if (mapping.providerId !== "llmgateway") {
					visible = true;
				}
				if (
					(model.source === "custom" || mapping.status === "active") &&
					(mapping.providerId === "llmgateway" ||
						isPublicDirectoryProvider(mapping.providerId))
				) {
					ids.add(mapping.providerId);
				}
			}
			if (visible) {
				totalModelCount++;
			}
		}
		return { totalModelCount, visibleProviderIds: ids };
	}, [models, filters.status, filters.showDeactivated, filters.eligibleOnly]);
	const selectableProviders = useMemo(
		() =>
			providers.filter(
				(provider) =>
					provider.status === "active" && visibleProviderIds.has(provider.id),
			),
		[providers, visibleProviderIds],
	);
	const visibleProviders = useMemo(
		() =>
			selectableProviders.filter((provider) =>
				isPublicDirectoryProvider(provider.id),
			),
		[selectableProviders],
	);

	const modelsWithProviders: ModelWithProviders[] = useMemo(() => {
		const now = new Date();
		const providerById = new Map(providers.map((p) => [p.id, p]));

		const baseModels = models
			.filter((model) => {
				if (filters.source === "custom") {
					return model.source === "custom";
				}
				if (filters.source === "catalog") {
					return model.source !== "custom";
				}
				return true;
			})
			.map((model) => {
				// Filter out deprecated provider mappings, plus deactivated ones
				// unless the visitor opted into seeing them; with a status chip
				// active only mappings of exactly that status remain.
				// The region filter and the EU category keep only deployments in
				// that location, so a model stays listed, and a provider counted,
				// only through a mapping that runs there.
				const visibleMappings = model.mappings.filter(
					(mapping) =>
						providerRowPassesFilters(model, mapping, {
							providerFilter:
								filters.selectedProvider === "all"
									? null
									: filters.selectedProvider,
							capabilities: filters.capabilities,
							categoryFilter,
							category: filters.category,
						}) &&
						withinBounds(
							inputPriceInUnit(mapping, priceUnit),
							filters.inputPrice.min,
							filters.inputPrice.max,
						) &&
						withinBounds(
							outputPriceInUnit(mapping, priceUnit),
							filters.outputPrice.min,
							filters.outputPrice.max,
						) &&
						withinBounds(
							mapping.contextSize ?? null,
							filters.contextSize.min,
							filters.contextSize.max,
						) &&
						(!priceUnit || minUnitPrice(mapping, priceUnit) !== null) &&
						isVisibleMapping(
							mapping,
							{
								status: filters.status,
								showDeactivated: filters.showDeactivated,
								eligibleOnly: filters.eligibleOnly,
							},
							now,
						) &&
						(filters.region === "all" ||
							mappingInferenceLocation(mapping) === filters.region) &&
						(categoryFilter !== "eu" || isEuMapping(mapping)),
				);

				return {
					...model,
					providerDetails: visibleMappings.map((mapping) => ({
						provider: mapping,
						providerInfo: providerById.get(mapping.providerId)!,
					})),
				};
			})
			// Filter out models with no visible provider mappings
			.filter((model) => model.providerDetails.length > 0);

		// Apply category pre-filter if provided
		const preFilteredModels = categoryFilter
			? baseModels.filter((model) =>
					applyCategoryFilter(
						categoryFilter,
						model,
						model.providerDetails.map((p) => p.provider),
					),
				)
			: baseModels;

		// Fuzzy search: token-based, accent-insensitive for Latin letters, and
		// ignores punctuation (see normalizeSearchText).
		// The query only needs tokenizing once, not once per model.
		const normalize = normalizeSearchText;
		const queryTokens = deferredSearchQuery
			.trim()
			.toLowerCase()
			.split(/\s+/)
			.map(normalize)
			.filter(Boolean);
		const normalizedQuery = normalize(deferredSearchQuery);

		const filteredModels = preFilteredModels.filter((model) => {
			if (deferredSearchQuery) {
				const providerStrings = (model.providerDetails ?? []).flatMap((p) => [
					p.provider.providerId,
					p.providerInfo?.name ?? "",
				]);
				const haystackParts = [
					model.name ?? "",
					model.id,
					model.family,
					...(model.aliases ?? []),
					...providerStrings,
				];
				const haystack = normalize(haystackParts.join(" "));

				const containsAllTokens = queryTokens.every((t: string) =>
					haystack.includes(t),
				);
				const containsPhrase = normalizedQuery
					? haystack.includes(normalizedQuery)
					: false;

				// A query with nothing searchable in it (only spaces or punctuation)
				// filters nothing.
				if (normalizedQuery && !(containsAllTokens || containsPhrase)) {
					return false;
				}
			}

			// Use Case filter (chat/reasoning/creative/image/multimodal/code) —
			// a model qualifies via any one of its mappings.
			if (
				filters.category &&
				filters.category !== "all" &&
				!applyUseCaseFilter(
					filters.category,
					model,
					model.providerDetails.map((p) => p.provider),
				)
			) {
				return false;
			}

			// Pricing tier filter: premium is the fair-use category enforced by
			// the gateway ($5+/M input or $15+/M output), standard is the rest
			if (filters.tier === "premium" && !model.premium) {
				return false;
			}
			if (filters.tier === "standard" && model.premium) {
				return false;
			}

			// Lounge plan filter: "starter" lists what every membership includes,
			// "plus" the frontier models that need Plus or Pro
			if (
				(filters.loungePlan === "starter" || filters.loungePlan === "plus") &&
				model.loungePlan !== filters.loungePlan
			) {
				return false;
			}

			// Capability filters
			for (const [toggleKey, capability] of [
				["streaming", "streaming"],
				["vision", "vision"],
				["tools", "tools"],
				["audioInput", "audioInput"],
				["document", "document"],
				["realtime", "realtime"],
				["reasoning", "reasoning"],
				["reasoningBudget", "reasoningMaxTokens"],
				["jsonOutput", "jsonOutput"],
				["jsonOutputSchema", "jsonOutputSchema"],
				["webSearch", "webSearch"],
				["batch", "batch"],
				["discounted", "discounted"],
			] as const) {
				if (
					filters.capabilities[toggleKey] &&
					!model.providerDetails.some((p) =>
						matchesCapability(capability, p.provider),
					)
				) {
					return false;
				}
			}
			if (!matchesOutputCapabilities(filters.capabilities, model.output)) {
				return false;
			}
			if (filters.capabilities.free) {
				// A model is only considered free if it has the free flag AND no
				// provider bills per request, per generated image, or per second
				// (mirrors the gateway's isModelTrulyFree definition).
				const hasNonTokenPrice = model.providerDetails.some(
					(p) =>
						(p.provider.requestPrice &&
							parseFloat(p.provider.requestPrice) > 0) ||
						(p.provider.perImagePrice &&
							Object.keys(p.provider.perImagePrice).length > 0) ||
						(p.provider.perSecondPrice &&
							Object.keys(p.provider.perSecondPrice).length > 0),
				);
				if (!model.free || hasNonTokenPrice) {
					return false;
				}
			}

			// Provider filter
			if (filters.selectedProvider && filters.selectedProvider !== "all") {
				const hasSelectedProvider = model.providerDetails.some(
					(p) => p.provider.providerId === filters.selectedProvider,
				);
				if (!hasSelectedProvider) {
					return false;
				}
			}

			// Price bounds apply to the selected per-unit price, else $/M tokens
			const hasInputPrice = (min: string, max: string) =>
				model.providerDetails.some((p) =>
					withinBounds(inputPriceInUnit(p.provider, priceUnit), min, max),
				);

			const hasOutputPrice = (min: string, max: string) =>
				model.providerDetails.some((p) =>
					withinBounds(outputPriceInUnit(p.provider, priceUnit), min, max),
				);

			const hasContextSize = (min: string, max: string) => {
				return model.providerDetails.some((p) => {
					if (
						p.provider.contextSize === null ||
						p.provider.contextSize === undefined
					) {
						return !min && !max;
					}
					const size = p.provider.contextSize;
					const minSize = min ? parseInt(min, 10) : 0;
					const maxSize = max ? parseInt(max, 10) : Infinity;
					return size >= minSize && size <= maxSize;
				});
			};

			if (
				(filters.inputPrice.min || filters.inputPrice.max) &&
				!hasInputPrice(filters.inputPrice.min, filters.inputPrice.max)
			) {
				return false;
			}
			if (
				(filters.outputPrice.min || filters.outputPrice.max) &&
				!hasOutputPrice(filters.outputPrice.min, filters.outputPrice.max)
			) {
				return false;
			}
			if (
				(filters.contextSize.min || filters.contextSize.max) &&
				!hasContextSize(filters.contextSize.min, filters.contextSize.max)
			) {
				return false;
			}
			if (
				priceUnit &&
				!model.providerDetails.some(
					(p) => minUnitPrice(p.provider, priceUnit) !== null,
				)
			) {
				return false;
			}

			return true;
		});

		// Default to createdAt (falls back to releasedAt) descending (newest first)
		if (!sortField) {
			return [...filteredModels].sort(compareNewestFirst);
		}

		const sortKey = (model: ModelWithProviders): string | number | null => {
			switch (sortField) {
				case "provider":
					return (
						model.providerDetails[0]?.providerInfo?.name ??
						model.providerDetails[0]?.provider.providerId ??
						""
					).toLowerCase();
				case "name":
					return (model.name ?? model.id).toLowerCase();
				case "inputPrice":
					return minAcross(model.providerDetails, (p) =>
						inputPriceInUnit(p.provider, priceUnit),
					);
				case "outputPrice":
					return minAcross(model.providerDetails, (p) =>
						outputPriceInUnit(p.provider, priceUnit),
					);
				case "cachedInputPrice":
					return minAcross(model.providerDetails, (p) =>
						effectiveTokenPrice(
							p.provider.cachedInputPrice,
							p.provider.discount,
						),
					);
				case "discount":
					return Math.max(
						0,
						...model.providerDetails.map((p) =>
							discountFraction(p.provider.discount),
						),
					);
				default:
					return null;
			}
		};

		return filteredModels
			.map((model) => ({ model, key: sortKey(model) }))
			.sort((a, b) => compareSortValues(a.key, b.key, sortDirection))
			.map(({ model }) => model);
	}, [
		deferredSearchQuery,
		filters,
		priceUnit,
		sortField,
		sortDirection,
		models,
		providers,
		categoryFilter,
	]);

	const filteredProviderCount = useMemo(() => {
		const ids = new Set(
			modelsWithProviders.flatMap((model) =>
				model.providerDetails.map(({ provider }) => provider.providerId),
			),
		);
		return visibleProviders.filter((provider) => ids.has(provider.id)).length;
	}, [modelsWithProviders, visibleProviders]);

	// Stat card counts in one pass instead of three filters per render.
	const statCounts = useMemo(() => {
		let vision = 0;
		let tools = 0;
		let free = 0;
		let routes = 0;
		for (const model of modelsWithProviders) {
			if (
				model.providerDetails.every(
					({ provider }) => provider.providerId === "llmgateway",
				)
			) {
				routes++;
				continue;
			}
			if (model.providerDetails.some((p) => p.provider.vision)) {
				vision += 1;
			}
			if (model.providerDetails.some((p) => p.provider.tools)) {
				tools += 1;
			}
			if (model.free) {
				free += 1;
			}
		}
		return {
			vision,
			tools,
			free,
			routes,
			modelCount: modelsWithProviders.length - routes,
		};
	}, [modelsWithProviders]);

	// Flattened rows for table view (one row per provider-model combination)
	// Pre-compute capabilities and provider icons for performance
	const flattenedRows: FlattenedModelRow[] = useMemo(() => {
		const rows: FlattenedModelRow[] = [];
		const providerFilter =
			filters.selectedProvider && filters.selectedProvider !== "all"
				? filters.selectedProvider
				: null;

		for (const model of modelsWithProviders) {
			for (const { provider, providerInfo } of model.providerDetails) {
				// Single source of truth for which rows belong in the filtered
				// table: provider, capability, category, and use-case filters
				// are all re-checked per row here (the same code the tests
				// exercise), so a mapping that qualifies a model at the model
				// level but fails an active filter is kept out of the table.
				if (
					!providerRowPassesFilters(model, provider, {
						providerFilter,
						capabilities: filters.capabilities,
						categoryFilter,
						category: filters.category,
					})
				) {
					continue;
				}
				if (priceUnit && minUnitPrice(provider, priceUnit) === null) {
					continue;
				}

				const hasAdditionalPricing =
					provider.webSearch === true ||
					(parseStrictPrice(provider.requestPrice) ?? 0) > 0 ||
					hasPaidTier(provider.perSecondPrice) ||
					hasPaidTier(provider.perImagePrice);

				rows.push({
					model,
					provider,
					providerInfo,
					hasAdditionalPricing,
					rowKey: `${provider.providerId}-${model.id}-${provider.region ?? ""}`,
					capabilities: computeCapabilities(provider, model),
					ProviderIcon: getProviderIcon(provider.providerId),
				});
			}
		}

		// Default: sort by createdAt (falls back to releasedAt) descending (newest first)
		if (!sortField) {
			return rows.sort(
				(a, b) =>
					compareNewestFirst(a.model, b.model) ||
					a.rowKey.localeCompare(b.rowKey),
			);
		}

		const sortKey = (row: FlattenedModelRow): string | number | null => {
			switch (sortField) {
				case "provider":
					return (
						row.providerInfo?.name ?? row.provider.providerId
					).toLowerCase();
				case "name":
					return (row.model.name ?? row.model.id).toLowerCase();
				case "inputPrice":
					return inputPriceInUnit(row.provider, priceUnit);
				case "outputPrice":
					return outputPriceInUnit(row.provider, priceUnit);
				case "cachedInputPrice":
					return effectiveTokenPrice(
						row.provider.cachedInputPrice,
						row.provider.discount,
					);
				case "discount":
					return discountFraction(row.provider.discount);
				default:
					return null;
			}
		};

		return rows
			.map((row) => ({ row, key: sortKey(row) }))
			.sort((a, b) => compareSortValues(a.key, b.key, sortDirection))
			.map(({ row }) => row);
	}, [
		modelsWithProviders,
		sortField,
		sortDirection,
		filters.selectedProvider,
		priceUnit,
	]);

	const hasActiveFilters =
		categoryFilter ||
		searchQuery ||
		(filters.category && filters.category !== defaultCategory) ||
		(filters.tier && filters.tier !== "all") ||
		filters.loungePlan !== "all" ||
		Object.values(filters.capabilities).some(Boolean) ||
		(filters.selectedProvider && filters.selectedProvider !== "all") ||
		filters.status !== null ||
		filters.showDeactivated ||
		(filters.source && filters.source !== "all") ||
		filters.region !== "all" ||
		filters.eligibleOnly ||
		filters.inputPrice.min ||
		filters.inputPrice.max ||
		filters.outputPrice.min ||
		filters.outputPrice.max ||
		filters.contextSize.min ||
		filters.contextSize.max ||
		priceUnit !== null;

	// Pagination
	const currentPage = Math.max(
		1,
		Math.floor(Number(searchParams.get("page")) || 1),
	);
	const totalTablePages = Math.ceil(flattenedRows.length / TABLE_ROWS_PER_PAGE);
	const totalGridPages = Math.ceil(
		modelsWithProviders.length / GRID_MODELS_PER_PAGE,
	);
	const totalPages = showAll
		? 1
		: viewMode === "table"
			? totalTablePages
			: totalGridPages;
	const safePage = Math.min(currentPage, Math.max(1, totalPages));

	useEffect(() => {
		if (currentPage !== safePage) {
			updateUrlWithFilters({
				page: safePage > 1 ? String(safePage) : undefined,
			});
		}
	}, [currentPage, safePage, updateUrlWithFilters]);

	const renderTableRow = (row: FlattenedModelRow) => (
		<ModelTableRow
			key={row.rowKey}
			row={row}
			isExpanded={expandedRows.has(row.rowKey)}
			copiedModel={copiedModel}
			onToggleExpand={toggleRowExpanded}
			onCopy={copyToClipboard}
			onNavigate={navigateToRow}
			formatPrice={formatPrice}
			modelHref={modelHref}
			pinnedCapabilityKeys={pinnedCapabilityKeys}
			showLoungePlan={showLoungePlanFilter}
		/>
	);

	const paginatedFlattenedRows = flattenedRows.slice(
		(safePage - 1) * TABLE_ROWS_PER_PAGE,
		safePage * TABLE_ROWS_PER_PAGE,
	);

	const paginatedModels = modelsWithProviders.slice(
		(safePage - 1) * GRID_MODELS_PER_PAGE,
		safePage * GRID_MODELS_PER_PAGE,
	);

	const goToPage = useCallback(
		(page: number) => {
			updateUrlWithFilters({
				page: page > 1 ? String(page) : undefined,
			});
			window.scrollTo({ top: 0, behavior: "smooth" });
		},
		[updateUrlWithFilters],
	);

	const buildPageUrl = useCallback(
		(page: number) => {
			const params = new URLSearchParams(searchParams.toString());
			if (page > 1) {
				params.set("page", String(page));
			} else {
				params.delete("page");
			}
			const qs = params.toString();
			return `${pathname}${qs ? `?${qs}` : ""}`;
		},
		[pathname, searchParams],
	);

	// Toggle expanded row
	const toggleRowExpanded = useCallback((rowKey: string) => {
		setExpandedRows((prev) => {
			const next = new Set(prev);
			if (next.has(rowKey)) {
				next.delete(rowKey);
			} else {
				next.add(rowKey);
			}
			return next;
		});
	}, []);

	const copyToClipboard = useCallback(
		async (text: string, key: string, e: React.MouseEvent) => {
			e.stopPropagation();
			try {
				await navigator.clipboard.writeText(text);
				setCopiedModel(key);
				setTimeout(() => setCopiedModel(null), 2000);
			} catch (err) {
				console.error("Failed to copy text:", err);
			}
		},
		[],
	);

	const openModelPage = useCallback(
		(model: ApiModel, path: string) => {
			// Custom models have no public model page to navigate to.
			if (model.source === "custom") {
				return;
			}
			const url = modelHref(path);
			if (modelHrefBase) {
				window.open(url, "_blank");
			} else {
				router.push(url);
			}
		},
		[modelHref, modelHrefBase, router],
	);

	const navigateToRow = useCallback(
		(row: FlattenedModelRow) =>
			openModelPage(
				row.model,
				`/models/${encodeURIComponent(row.model.id)}/${row.provider.providerId}`,
			),
		[openModelPage],
	);

	const navigateToModel = useCallback(
		(model: ModelWithProviders) =>
			openModelPage(model, `/models/${encodeURIComponent(model.id)}`),
		[openModelPage],
	);

	const handleSort = (field: SortField) => {
		if (sortField === field) {
			const newDir: SortDirection = sortDirection === "asc" ? "desc" : "asc";
			setSortDirection(newDir);
			updateUrlWithFilters({ sortDir: newDir, page: undefined });
		} else {
			setSortField(field);
			setSortDirection("asc");
			updateUrlWithFilters({
				sortField: field,
				sortDir: "asc",
				page: undefined,
			});
		}
	};

	const getSortIcon = (field: SortField) => {
		if (sortField !== field) {
			return <ArrowUpDown className="ml-2 h-4 w-4 opacity-50" />;
		}
		return sortDirection === "asc" ? (
			<ArrowUp className="ml-2 h-4 w-4 text-primary" />
		) : (
			<ArrowDown className="ml-2 h-4 w-4 text-primary" />
		);
	};

	const clearFilters = () => {
		setSearchQuery("");
		setFilters({
			category: defaultCategory,
			tier: "all",
			loungePlan: "all",
			capabilities: Object.fromEntries(
				CAPABILITY_TOGGLE_KEYS.map((key) => [key, false]),
			) as CapabilityToggles,
			selectedProvider: "all",
			status: null,
			showDeactivated: false,
			source: "all",
			region: "all",
			eligibleOnly: false,
			inputPrice: { min: "", max: "" },
			outputPrice: { min: "", max: "" },
			contextSize: { min: "", max: "" },
			priceUnit: null,
		});
		setSortField(null);
		setSortDirection("asc");

		updateUrlWithFilters({
			q: undefined,
			category: undefined,
			tier: undefined,
			lounge: undefined,
			...Object.fromEntries(
				CAPABILITY_TOGGLE_KEYS.map((key) => [key, undefined]),
			),
			page: undefined,
			provider: undefined,
			status: undefined,
			deactivated: undefined,
			source: undefined,
			region: undefined,
			eligibility: undefined,
			inputPriceMin: undefined,
			inputPriceMax: undefined,
			outputPriceMin: undefined,
			outputPriceMax: undefined,
			contextSizeMin: undefined,
			contextSizeMax: undefined,
			priceUnit: undefined,
			sortField: undefined,
			sortDir: undefined,
		});
	};

	const renderFilters = () => (
		<Card
			className={`transition-all duration-200 ${showFilters ? "opacity-100" : "opacity-0 hidden"}`}
		>
			<CardContent className="pt-6">
				<div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
					{/* Categories */}
					<div className="space-y-3">
						{!hideUseCaseFilter && (
							<>
								<div className="font-medium text-sm">Use Case</div>
								<Select
									value={filters.category}
									onValueChange={(value) => {
										// Clear capability filters the outgoing or incoming
										// category implies or excludes: implied ones are
										// absorbed by the category, and leaving any of them
										// pressed would silently re-apply after the next
										// category switch, with no enabled toggle to clear it.
										const staleKeys = Array.from(
											new Set([
												...getImpliedCapabilityKeys(filters.category),
												...getExcludedCapabilityKeys(filters.category),
												...getImpliedCapabilityKeys(value),
												...getExcludedCapabilityKeys(value),
											]),
										);
										setFilters((prev) => {
											const capabilities = { ...prev.capabilities };
											for (const key of staleKeys) {
												if (key in capabilities) {
													capabilities[key as keyof typeof capabilities] =
														false;
												}
											}
											return { ...prev, category: value, capabilities };
										});
										const urlUpdates: Record<string, string | undefined> = {
											category: value !== defaultCategory ? value : undefined,
											page: undefined,
										};
										for (const key of staleKeys) {
											urlUpdates[key] = undefined;
										}
										updateUrlWithFilters(urlUpdates);
									}}
								>
									<SelectTrigger className="w-full">
										<SelectValue placeholder="All Use Cases" />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="all">
											<div className="flex items-center gap-2">
												<List className="h-4 w-4 text-muted-foreground" />
												All Use Cases
											</div>
										</SelectItem>
										<SelectItem value="code">
											<div className="flex items-center gap-2">
												<Code className="h-4 w-4 text-indigo-500" />
												Code Generation
											</div>
										</SelectItem>
										<SelectItem value="chat">
											<div className="flex items-center gap-2">
												<Bot className="h-4 w-4 text-blue-500" />
												Chat & Assistants
											</div>
										</SelectItem>
										<SelectItem value="reasoning">
											<div className="flex items-center gap-2">
												<Brain className="h-4 w-4 text-orange-500" />
												Reasoning & Analysis
											</div>
										</SelectItem>
										<SelectItem value="creative">
											<div className="flex items-center gap-2">
												<PenTool className="h-4 w-4 text-purple-500" />
												Creative & Writing
											</div>
										</SelectItem>
										<SelectItem value="image">
											<div className="flex items-center gap-2">
												<ImagePlus className="h-4 w-4 text-pink-500" />
												Image Generation
											</div>
										</SelectItem>
										<SelectItem value="multimodal">
											<div className="flex items-center gap-2">
												<Sparkles className="h-4 w-4 text-amber-500" />
												Multimodal (Vision)
											</div>
										</SelectItem>
										<SelectItem value="decisions">
											<div className="flex items-center gap-2">
												<SlidersHorizontal className="h-4 w-4 text-teal-500" />
												Decisions
											</div>
										</SelectItem>
									</SelectContent>
								</Select>
							</>
						)}

						{showPricingTierFilter ? (
							<>
								{/* Pricing tier / stacked under Use Case (or standing in
								    for it when that select is hidden) to keep the filter
								    grid on a single row */}
								<div className="font-medium text-sm">
									Pricing Tier (DevPass)
								</div>
								<Select
									value={filters.tier}
									onValueChange={(value) => {
										setFilters((prev) => ({ ...prev, tier: value }));
										updateUrlWithFilters({
											tier: value !== "all" ? value : undefined,
											page: undefined,
										});
									}}
								>
									<SelectTrigger className="w-full">
										<SelectValue placeholder="All Tiers" />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="all">
											<div className="flex items-center gap-2">
												<List className="h-4 w-4 text-muted-foreground" />
												All Tiers
											</div>
										</SelectItem>
										<SelectItem value="premium">
											<div className="flex items-center gap-2">
												<Gem className="h-4 w-4 text-amber-500" />
												Premium
											</div>
										</SelectItem>
										<SelectItem value="standard">
											<div className="flex items-center gap-2">
												<Zap className="h-4 w-4 text-emerald-500" />
												Standard
											</div>
										</SelectItem>
									</SelectContent>
								</Select>
							</>
						) : null}

						{showLoungePlanFilter ? (
							<>
								<div className="font-medium text-sm">Lounge Plan</div>
								<Select
									value={filters.loungePlan}
									onValueChange={(value) => {
										setFilters((prev) => ({ ...prev, loungePlan: value }));
										updateUrlWithFilters({
											lounge: value !== "all" ? value : undefined,
											page: undefined,
										});
									}}
								>
									<SelectTrigger className="w-full">
										<SelectValue placeholder="All Plans" />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="all">
											<div className="flex items-center gap-2">
												<List className="h-4 w-4 text-muted-foreground" />
												All Plans
											</div>
										</SelectItem>
										<SelectItem value="starter">
											<div className="flex items-center gap-2">
												<MessageSquare className="h-4 w-4 text-emerald-500" />
												Included on Starter
											</div>
										</SelectItem>
										<SelectItem value="plus">
											<div className="flex items-center gap-2">
												<Sparkles className="h-4 w-4 text-amber-500" />
												Plus &amp; Pro only
											</div>
										</SelectItem>
									</SelectContent>
								</Select>
							</>
						) : null}
					</div>

					{/* Capabilities */}
					<div className="space-y-3">
						<div className="font-medium text-sm">Capabilities</div>
						<div className="flex flex-wrap gap-2">
							{[
								{
									key: "streaming",
									label: "Streaming",
									icon: Zap,
									color: "text-blue-500",
								},
								{
									key: "vision",
									label: "Vision",
									icon: Eye,
									color: "text-green-500",
								},
								{
									key: "audioInput",
									label: "Audio Input",
									icon: AudioLines,
									color: "text-rose-500",
								},
								{
									key: "document",
									label: "Documents",
									icon: FileText,
									color: "text-slate-500",
								},
								{
									key: "tools",
									label: "Tools",
									icon: Wrench,
									color: "text-purple-500",
								},
								{
									key: "reasoning",
									label: "Reasoning",
									icon: MessageSquare,
									color: "text-orange-500",
								},
								{
									key: "reasoningBudget",
									label: "Reasoning Budget",
									icon: Sliders,
									color: "text-amber-500",
								},
								{
									key: "jsonOutput",
									label: "JSON",
									icon: Braces,
									color: "text-cyan-500",
								},
								{
									key: "jsonOutputSchema",
									label: "Structured JSON",
									icon: FileJson2,
									color: "text-teal-500",
								},
								{
									key: "imageGeneration",
									label: "Image Gen",
									icon: ImagePlus,
									color: "text-pink-500",
								},
								{
									key: "videoGeneration",
									label: "Video Gen",
									icon: Video,
									color: "text-violet-500",
								},
								{
									key: "audioGeneration",
									label: "Speech Gen",
									icon: Volume2,
									color: "text-rose-500",
								},
								{
									key: "transcription",
									label: "Transcription",
									icon: Mic,
									color: "text-sky-500",
								},
								{
									key: "realtime",
									label: "Realtime",
									icon: Radio,
									color: "text-emerald-500",
								},
								{
									key: "ocr",
									label: "OCR",
									icon: ScanText,
									color: "text-lime-600",
								},
								{
									key: "embedding",
									label: "Embeddings",
									icon: Boxes,
									color: "text-indigo-500",
								},
								{
									key: "rerank",
									label: "Rerank",
									icon: ListOrdered,
									color: "text-amber-500",
								},
								{
									key: "decisions",
									label: "Decisions",
									icon: SlidersHorizontal,
									color: "text-teal-500",
								},
								{
									key: "searchApi",
									label: "Search API",
									icon: Search,
									color: "text-sky-500",
								},
								{
									key: "webSearch",
									label: "Web Search",
									icon: Globe,
									color: "text-sky-500",
								},
								{
									key: "batch",
									label: "Batch API",
									icon: Layers,
									color: "text-fuchsia-500",
								},
								{
									key: "free",
									label: "Free",
									icon: Gift,
									color: "text-emerald-500",
								},
								{
									key: "discounted",
									label: "Discounted",
									icon: Percent,
									color: "text-red-500",
								},
							].map(({ key, label, icon: Icon, color }) => {
								const isImplied = impliedCapabilityKeys.includes(key);
								const isExcluded = excludedCapabilityKeys.includes(key);
								const toggle = (
									<Toggle
										key={`${key}-${label}`}
										variant="outline"
										size="sm"
										disabled={isImplied || isExcluded}
										pressed={
											!isExcluded &&
											(isImplied ||
												filters.capabilities[
													key as keyof typeof filters.capabilities
												])
										}
										onPressedChange={(pressed) => {
											setFilters((prev) => ({
												...prev,
												capabilities: {
													...prev.capabilities,
													[key]: pressed,
												},
											}));
											if (key === "discounted") {
												if (pressed) {
													setSortField("discount");
													setSortDirection("desc");
													updateUrlWithFilters({
														[key]: "true",
														sortField: "discount",
														sortDir: "desc",
														page: undefined,
													});
												} else {
													setSortField(null);
													setSortDirection("desc");
													updateUrlWithFilters({
														[key]: undefined,
														sortField: undefined,
														sortDir: undefined,
														page: undefined,
													});
												}
											} else {
												updateUrlWithFilters({
													[key]: pressed ? "true" : undefined,
													page: undefined,
												});
											}
										}}
										className="gap-1.5"
									>
										<Icon className={`h-3.5 w-3.5 ${color}`} />
										<span className="text-xs">{label}</span>
									</Toggle>
								);
								return isImplied || isExcluded ? (
									<Tooltip key={`${key}-${label}`}>
										<TooltipTrigger asChild>
											{/* The disabled toggle is unfocusable, so the wrapper
											    takes the tab stop to keep the tooltip reachable
											    by keyboard and assistive tech. */}
											<span tabIndex={0}>{toggle}</span>
										</TooltipTrigger>
										<TooltipContent>
											<p className="text-xs">
												{isImplied
													? "Already included in the selected category"
													: "No models in the selected category can match this"}
											</p>
										</TooltipContent>
									</Tooltip>
								) : (
									toggle
								);
							})}
						</div>
					</div>

					<div className="space-y-3">
						<div className="font-medium text-sm">Provider</div>
						<Select
							value={filters.selectedProvider}
							onValueChange={(value) => {
								setFilters((prev) => ({
									...prev,
									selectedProvider: value,
								}));
								updateUrlWithFilters({
									provider: value === "all" ? undefined : value,
									page: undefined,
								});
							}}
						>
							<SelectTrigger className="w-full">
								<SelectValue placeholder="All providers" />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All providers</SelectItem>
								{selectableProviders.map((provider) => {
									const ProviderIcon = getProviderIcon(provider.id);
									return (
										<SelectItem
											key={`${provider.id}-${provider.name}`}
											value={provider.id}
										>
											<div className="flex items-center gap-2">
												{ProviderIcon && <ProviderIcon className="h-4 w-4" />}
												<span>{provider.name}</span>
											</div>
										</SelectItem>
									);
								})}
							</SelectContent>
						</Select>

						<div className="font-medium text-sm">Region</div>
						<Select
							value={filters.region}
							onValueChange={(value) => {
								const region = parseRegionFilter(value);
								setFilters((prev) => ({ ...prev, region }));
								updateUrlWithFilters({
									region: region === "all" ? undefined : region,
									page: undefined,
								});
							}}
						>
							<SelectTrigger className="w-full" aria-label="Region">
								<SelectValue placeholder="All regions" />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">
									<div className="flex items-center gap-2">
										<Globe className="h-4 w-4 text-muted-foreground" />
										All regions
									</div>
								</SelectItem>
								{REGION_FILTERS.map((region) => (
									<SelectItem key={region} value={region}>
										{REGION_FILTER_LABELS[region]}
									</SelectItem>
								))}
							</SelectContent>
						</Select>

						{hasCustomModels && (
							<>
								<div className="font-medium text-sm">Source</div>
								<Select
									value={filters.source}
									onValueChange={(value) => {
										setFilters((prev) => ({ ...prev, source: value }));
										updateUrlWithFilters({
											source: value === "all" ? undefined : value,
											page: undefined,
										});
									}}
								>
									<SelectTrigger className="w-full">
										<SelectValue placeholder="All models" />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="all">
											<div className="flex items-center gap-2">
												<List className="h-4 w-4 text-muted-foreground" />
												Catalog & custom
											</div>
										</SelectItem>
										<SelectItem value="catalog">
											<div className="flex items-center gap-2">
												<Boxes className="h-4 w-4 text-indigo-500" />
												Catalog models
											</div>
										</SelectItem>
										<SelectItem value="custom">
											<div className="flex items-center gap-2">
												<Wrench className="h-4 w-4 text-emerald-500" />
												Custom models
											</div>
										</SelectItem>
									</SelectContent>
								</Select>
							</>
						)}

						<div className="font-medium text-sm">Status</div>
						<div className="flex flex-col items-start gap-1.5">
							<Tooltip>
								<TooltipTrigger asChild>
									<span>
										<Toggle
											variant="outline"
											size="sm"
											pressed={filters.status === "deactivated"}
											onPressedChange={(pressed) => {
												setStatusFilter(pressed ? "deactivated" : null);
											}}
											className="gap-1.5 w-fit"
										>
											<AlertCircle className="h-3.5 w-3.5 text-red-500" />
											<span className="text-xs">Deactivated</span>
										</Toggle>
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">
										Dead / requests return errors and no longer route
									</p>
								</TooltipContent>
							</Tooltip>
							<Tooltip>
								<TooltipTrigger asChild>
									<span>
										<Toggle
											variant="outline"
											size="sm"
											pressed={filters.status === "scheduled"}
											onPressedChange={(pressed) => {
												setStatusFilter(pressed ? "scheduled" : null);
											}}
											className="gap-1.5 w-fit"
										>
											<Clock className="h-3.5 w-3.5 text-amber-500" />
											<span className="text-xs">Scheduled</span>
										</Toggle>
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">
										Still works / deactivation scheduled within 90 days, plan to
										migrate
									</p>
								</TooltipContent>
							</Tooltip>
							<Tooltip>
								<TooltipTrigger asChild>
									<span>
										<Toggle
											variant="outline"
											size="sm"
											pressed={filters.status === "deprecated"}
											onPressedChange={(pressed) => {
												setStatusFilter(pressed ? "deprecated" : null);
											}}
											className="gap-1.5 w-fit"
										>
											<AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
											<span className="text-xs">Deprecated</span>
										</Toggle>
									</span>
								</TooltipTrigger>
								<TooltipContent>
									<p className="text-xs">
										Still works / provider announced sunset, migrate soon
									</p>
								</TooltipContent>
							</Tooltip>
							{hasBlockedMappings && (
								<Toggle
									variant="outline"
									size="sm"
									pressed={filters.eligibleOnly}
									onPressedChange={(pressed) => {
										setFilters((prev) => ({ ...prev, eligibleOnly: pressed }));
										updateUrlWithFilters({
											eligibility: pressed ? "eligible" : undefined,
											page: undefined,
										});
									}}
									className="gap-1.5"
								>
									<Check className="h-3.5 w-3.5 text-emerald-500" />
									<span className="text-xs">Eligible only</span>
								</Toggle>
							)}
						</div>
					</div>

					<div className="space-y-3">
						<div className="font-medium text-sm">
							Input Price ({priceUnitOption?.unit ?? "$/M tokens"})
						</div>
						<div className="space-y-2">
							<Input
								placeholder="Min price"
								type="number"
								value={filters.inputPrice.min}
								onChange={(e) => {
									const value = e.target.value;
									setFilters((prev) => ({
										...prev,
										inputPrice: { ...prev.inputPrice, min: value },
									}));
									updateUrlWithFilters({
										inputPriceMin: value ?? undefined,
										page: undefined,
									});
								}}
								className="h-8"
							/>
							<Input
								placeholder="Max price"
								type="number"
								value={filters.inputPrice.max}
								onChange={(e) => {
									const value = e.target.value;
									setFilters((prev) => ({
										...prev,
										inputPrice: { ...prev.inputPrice, max: value },
									}));
									updateUrlWithFilters({
										inputPriceMax: value ?? undefined,
										page: undefined,
									});
								}}
								className="h-8"
							/>
						</div>
						{hasPerUnitData && (
							<div className="space-y-2">
								<div className="font-medium text-sm">Price per unit</div>
								<div className="flex w-fit flex-col gap-1.5">
									{PRICE_UNIT_OPTIONS.map(
										({ field, Icon, iconClass, name, unit }) => (
											<Toggle
												key={field}
												variant="outline"
												size="sm"
												pressed={priceUnit === field}
												onPressedChange={(pressed) => {
													// Bounds typed in the previous unit no longer apply
													const next = pressed ? field : null;
													setFilters((prev) => ({
														...prev,
														priceUnit: next,
														inputPrice: { min: "", max: "" },
														outputPrice: { min: "", max: "" },
													}));
													updateUrlWithFilters({
														priceUnit: next ?? undefined,
														inputPriceMin: undefined,
														inputPriceMax: undefined,
														outputPriceMin: undefined,
														outputPriceMax: undefined,
														page: undefined,
													});
												}}
												className="gap-1.5 w-fit justify-start"
											>
												<Icon className={`h-3.5 w-3.5 ${iconClass}`} />
												<span className="text-xs">
													{name} {unit}
												</span>
											</Toggle>
										),
									)}
								</div>
							</div>
						)}
					</div>

					<div className="space-y-3">
						<div className="font-medium text-sm">
							Output Price ({priceUnitOption?.unit ?? "$/M tokens"})
						</div>
						<div className="space-y-2">
							<Input
								placeholder="Min price"
								type="number"
								value={filters.outputPrice.min}
								onChange={(e) => {
									const value = e.target.value;
									setFilters((prev) => ({
										...prev,
										outputPrice: { ...prev.outputPrice, min: value },
									}));
									updateUrlWithFilters({
										outputPriceMin: value ?? undefined,
										page: undefined,
									});
								}}
								className="h-8"
							/>
							<Input
								placeholder="Max price"
								type="number"
								value={filters.outputPrice.max}
								onChange={(e) => {
									const value = e.target.value;
									setFilters((prev) => ({
										...prev,
										outputPrice: { ...prev.outputPrice, max: value },
									}));
									updateUrlWithFilters({
										outputPriceMax: value ?? undefined,
										page: undefined,
									});
								}}
								className="h-8"
							/>
						</div>
					</div>

					<div className="space-y-3">
						<div className="font-medium text-sm">Context Size (tokens)</div>
						<div className="space-y-2">
							<Input
								placeholder="Min size (e.g., 128000)"
								type="number"
								value={filters.contextSize.min}
								onChange={(e) => {
									const value = e.target.value;
									setFilters((prev) => ({
										...prev,
										contextSize: { ...prev.contextSize, min: value },
									}));
									updateUrlWithFilters({
										contextSizeMin: value ?? undefined,
										page: undefined,
									});
								}}
								className="h-8"
							/>
							<Input
								placeholder="Max size (e.g., 200000)"
								type="number"
								value={filters.contextSize.max}
								onChange={(e) => {
									const value = e.target.value;
									setFilters((prev) => ({
										...prev,
										contextSize: { ...prev.contextSize, max: value },
									}));
									updateUrlWithFilters({
										contextSizeMax: value ?? undefined,
										page: undefined,
									});
								}}
								className="h-8"
							/>
						</div>
					</div>
				</div>
			</CardContent>
		</Card>
	);

	// Capability toggles the active category disables: implied ones are
	// satisfied by every matching model, excluded ones can never match.
	const impliedCapabilityKeys = useMemo(
		() => getImpliedCapabilityKeys(filters.category, categoryFilter),
		[filters.category, categoryFilter],
	);
	const excludedCapabilityKeys = useMemo(
		() => getExcludedCapabilityKeys(filters.category),
		[filters.category],
	);

	// Capability keys pinned to the front of the features column in the table
	// view: explicitly pressed filters first, then keys the active category
	// implies (which every row necessarily has).
	const pinnedCapabilityKeys = useMemo(() => {
		const explicitKeys = (
			Object.entries(filters.capabilities) as Array<
				[keyof typeof filters.capabilities, boolean]
			>
		)
			.filter(([, pressed]) => pressed)
			.map(([key]) => key)
			.filter((key) => CAPABILITY_LABEL_BY_FILTER_KEY[key]);

		return Array.from(new Set([...explicitKeys, ...impliedCapabilityKeys]));
	}, [filters.capabilities, impliedCapabilityKeys]);

	const renderTableView = () => {
		return (
			<div className="rounded-md border">
				<div className="relative w-full overflow-x-auto">
					{/* Virtualized rows come and go while scrolling, so the column
					    widths are fixed instead of following the rendered rows. */}
					<Table className={cn(showAll && "min-w-[1100px] table-fixed")}>
						<TableHeader className="top-0 z-10 bg-background/95 backdrop-blur">
							<TableRow>
								<TableHead
									className={cn(
										"bg-background/95 backdrop-blur-sm border-b",
										showAll ? "w-[290px]" : "w-[180px]",
									)}
								>
									<Button
										variant="ghost"
										onClick={() => handleSort("provider")}
										className="h-auto p-0 font-semibold hover:bg-transparent justify-start uppercase text-xs tracking-wider"
									>
										Provider
										{getSortIcon("provider")}
									</Button>
								</TableHead>
								<TableHead
									className={cn(
										"bg-background/95 backdrop-blur-sm border-b",
										showAll ? "w-[340px]" : "w-[280px]",
									)}
								>
									<Button
										variant="ghost"
										onClick={() => handleSort("name")}
										className="h-auto p-0 font-semibold hover:bg-transparent justify-start uppercase text-xs tracking-wider"
									>
										Model ID
										{getSortIcon("name")}
									</Button>
								</TableHead>
								<TableHead className="text-right bg-background/95 backdrop-blur-sm border-b">
									<Button
										variant="ghost"
										onClick={() => handleSort("inputPrice")}
										className="h-auto p-0 font-semibold hover:bg-transparent uppercase text-xs tracking-wider"
									>
										Input {priceUnitOption?.unit ?? "$/M"}
										{getSortIcon("inputPrice")}
									</Button>
								</TableHead>
								<TableHead className="text-right bg-background/95 backdrop-blur-sm border-b">
									<Button
										variant="ghost"
										onClick={() => handleSort("outputPrice")}
										className="h-auto p-0 font-semibold hover:bg-transparent uppercase text-xs tracking-wider"
									>
										Output {priceUnitOption?.unit ?? "$/M"}
										{getSortIcon("outputPrice")}
									</Button>
								</TableHead>
								<TableHead className="text-right bg-background/95 backdrop-blur-sm border-b">
									<Button
										variant="ghost"
										onClick={() => handleSort("cachedInputPrice")}
										className="h-auto p-0 font-semibold hover:bg-transparent uppercase text-xs tracking-wider"
									>
										Cache Read $/M
										{getSortIcon("cachedInputPrice")}
									</Button>
								</TableHead>
								<TableHead className="text-center bg-background/95 backdrop-blur-sm border-b uppercase text-xs tracking-wider font-semibold">
									Features
								</TableHead>
							</TableRow>
						</TableHeader>
						{showAll ? (
							<VirtualTableBodies
								items={flattenedRows}
								getKey={(row) => row.rowKey}
								colSpan={6}
								renderItem={renderTableRow}
							/>
						) : (
							<TableBody>
								{paginatedFlattenedRows.map(renderTableRow)}
							</TableBody>
						)}
					</Table>
				</div>
			</div>
		);
	};

	const gridModelKey = (model: ModelWithProviders) =>
		`${model.id}-${model.providerDetails[0].provider.providerId}-${model.providerDetails[0].provider.region ?? ""}`;
	const renderGridCard = (model: ModelWithProviders) => (
		<GridModelCard
			key={gridModelKey(model)}
			model={model}
			onNavigate={navigateToModel}
			renderCta={renderCta}
		/>
	);
	const renderGridView = () =>
		showAll ? (
			<VirtualGrid
				items={modelsWithProviders}
				getKey={gridModelKey}
				renderItem={renderGridCard}
			/>
		) : (
			<div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
				{paginatedModels.map(renderGridCard)}
			</div>
		);

	return (
		<div className="min-h-screen text-foreground bg-background">
			{totalPages > 1 && (
				<>
					{safePage > 1 && (
						<link rel="prev" href={buildPageUrl(safePage - 1)} />
					)}
					{safePage < totalPages && (
						<link rel="next" href={buildPageUrl(safePage + 1)} />
					)}
				</>
			)}
			<main>
				{children}
				<div
					className={cn("container mx-auto px-4 pb-8 space-y-6", {
						"pt-40": children,
						"px-0 sm:px-4": hideHeader,
					})}
				>
					<TooltipProvider delayDuration={300} skipDelayDuration={100}>
						<div
							className={cn("container mx-auto py-8 space-y-6", {
								"py-4 sm:py-8": hideHeader,
							})}
						>
							{!hideHeader && (
								<div className="flex items-start md:items-center justify-between flex-col md:flex-row gap-4">
									<div>
										<h1 className="text-3xl font-bold">{title ?? "Models"}</h1>
										<p className="text-muted-foreground mt-2">
											{description ??
												"Comprehensive list of all supported models and their providers"}
										</p>
									</div>

									<div className="flex items-center gap-2">
										<Link
											href="https://docs.llmgateway.io/v1_models"
											target="_blank"
											rel="noopener noreferrer"
										>
											<Button variant="outline" size="sm">
												<ExternalLink className="h-4 w-4 mr-1" />
												API Docs
											</Button>
										</Link>

										<Button size="sm" asChild>
											<Link href={modelHref("/models/compare")}>
												<Scale className="h-4 w-4 mr-1" />
												Compare
											</Link>
										</Button>
									</div>
								</div>
							)}

							<div className="flex flex-col gap-4">
								<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
									<div className="relative min-w-48 flex-1 max-w-sm">
										<Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
										<Input
											placeholder="Search models..."
											value={searchQuery}
											onChange={(e) => {
												const value = e.target.value;
												setSearchQuery(value);
												updateUrlWithFilters({ q: value, page: undefined });
											}}
											className="pl-8"
										/>
									</div>
									<Button
										variant="outline"
										size="sm"
										onClick={() => {
											const next = !showFilters;
											setShowFilters(next);
											updateUrlWithFilters({ filters: next ? "1" : undefined });
										}}
										className={
											hasActiveFilters ? "border-primary text-primary" : ""
										}
									>
										<Filter className="h-4 w-4 mr-1" />
										Filters
										{hasActiveFilters && (
											<Badge
												variant="secondary"
												className="ml-2 px-1 py-0 text-xs"
											>
												{[
													categoryFilter ? 1 : 0,
													searchQuery ? 1 : 0,
													filters.category &&
													filters.category !== defaultCategory
														? 1
														: 0,
													filters.tier && filters.tier !== "all" ? 1 : 0,
													filters.loungePlan !== "all" ? 1 : 0,
													filters.selectedProvider &&
													filters.selectedProvider !== "all"
														? 1
														: 0,
													Object.values(filters.capabilities).filter(Boolean)
														.length,
													filters.status ? 1 : 0,
													filters.showDeactivated ? 1 : 0,
													filters.source && filters.source !== "all" ? 1 : 0,
													filters.region !== "all" ? 1 : 0,
													filters.eligibleOnly ? 1 : 0,
													[
														filters.inputPrice.min,
														filters.inputPrice.max,
													].filter(Boolean).length,
													[
														filters.outputPrice.min,
														filters.outputPrice.max,
													].filter(Boolean).length,
													[
														filters.contextSize.min,
														filters.contextSize.max,
													].filter(Boolean).length,
													priceUnit ? 1 : 0,
												].reduce((a, b) => a + b, 0)}
											</Badge>
										)}
									</Button>
									{allowShowAll && (
										<div
											role="group"
											aria-label="List length"
											className="flex h-8 shrink-0 items-center gap-0.5 rounded-md border bg-muted/30 p-0.5"
										>
											{[
												{ all: false, label: "Pages", Icon: ListOrdered },
												{ all: true, label: "All", Icon: Rows3 },
											].map(({ all, label, Icon }) => (
												<button
													key={label}
													type="button"
													aria-pressed={showAll === all}
													title={
														all
															? "Show every result on one page"
															: "Split results into pages"
													}
													onClick={() => changeShowAll(all)}
													className={cn(
														"inline-flex h-6.5 items-center gap-1 rounded-sm px-2 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
														showAll === all
															? "border bg-background text-foreground shadow-sm"
															: "text-muted-foreground hover:text-foreground",
													)}
												>
													<Icon className="h-3.5 w-3.5" />
													{label}
												</button>
											))}
										</div>
									)}
									{hasActiveFilters && (
										<Button variant="ghost" size="sm" onClick={clearFilters}>
											<X className="h-4 w-4 mr-1" />
											Clear
										</Button>
									)}
								</div>

								{renderFilters()}
							</div>

							<div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
								<Card>
									<CardContent>
										<div className="text-2xl font-bold">
											{hasActiveFilters
												? `${statCounts.modelCount}/${totalModelCount}`
												: statCounts.modelCount}
										</div>
										<div className="text-sm text-muted-foreground">
											Models
											{statCounts.routes > 0 &&
												` (+${statCounts.routes} routing ${statCounts.routes === 1 ? "ID" : "IDs"})`}
										</div>
									</CardContent>
								</Card>
								<Card>
									<CardContent>
										<div className="text-2xl font-bold">
											{hasActiveFilters
												? `${filteredProviderCount}/${visibleProviders.length}`
												: filteredProviderCount}
										</div>
										<div className="text-sm text-muted-foreground">
											Providers
										</div>
									</CardContent>
								</Card>
								<Card>
									<CardContent>
										<div className="text-2xl font-bold">
											{statCounts.vision}
										</div>
										<div className="text-sm text-muted-foreground">
											Vision Models{hasActiveFilters ? " (filtered)" : ""}
										</div>
									</CardContent>
								</Card>
								<Card>
									<CardContent>
										<div className="text-2xl font-bold">{statCounts.tools}</div>
										<div className="text-sm text-muted-foreground">
											Tool-enabled{hasActiveFilters ? " (filtered)" : ""}
										</div>
									</CardContent>
								</Card>
								<Card>
									<CardContent>
										<div className="text-2xl font-bold">{statCounts.free}</div>
										<div className="text-sm text-muted-foreground">
											Free Models{hasActiveFilters ? " (filtered)" : ""}
										</div>
									</CardContent>
								</Card>
							</div>
							<div className="flex items-center gap-2">
								<Button
									variant={viewMode === "table" ? "default" : "outline"}
									size="sm"
									onClick={() => {
										setViewMode("table");
										updateUrlWithFilters({ view: "table" });
									}}
								>
									<List className="h-4 w-4 mr-1" />
									Table
								</Button>
								<Button
									variant={viewMode === "grid" ? "default" : "outline"}
									size="sm"
									onClick={() => {
										setViewMode("grid");
										updateUrlWithFilters({ view: "grid" });
									}}
								>
									<Grid className="h-4 w-4 mr-1" />
									Grid
								</Button>
								<span className="ml-auto text-sm text-muted-foreground tabular-nums">
									{viewMode === "table"
										? `${flattenedRows.length} provider offers`
										: `${modelsWithProviders.length} models`}
									{totalPages > 1 && ` · page ${safePage} of ${totalPages}`}
								</span>
							</div>

							{viewMode === "table" ? renderTableView() : renderGridView()}

							{totalPages > 1 && (
								<nav
									aria-label="Pagination"
									className="flex items-center justify-center gap-2 pt-4"
								>
									<Button
										variant="outline"
										size="sm"
										disabled={safePage <= 1}
										onClick={() => goToPage(safePage - 1)}
									>
										<ChevronLeft className="h-4 w-4 mr-1" />
										Previous
									</Button>
									<span className="text-sm text-muted-foreground px-2">
										Page {safePage} of {totalPages}
									</span>
									<Button
										variant="outline"
										size="sm"
										disabled={safePage >= totalPages}
										onClick={() => goToPage(safePage + 1)}
									>
										Next
										<ChevronRight className="h-4 w-4 ml-1" />
									</Button>
								</nav>
							)}
						</div>
					</TooltipProvider>
				</div>
				{seoContent}
			</main>
			{footer}
		</div>
	);
}
