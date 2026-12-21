"use client";

import {
	AlertTriangle,
	Braces,
	Check,
	ChevronsUpDown,
	Eye,
	ExternalLink,
	Filter,
	Gift,
	Globe,
	ImagePlus,
	Info,
	MessageSquare,
	Sparkles,
	Star,
	Wrench,
	Zap,
	FileText,
	Search,
} from "lucide-react";
import * as React from "react";
import { List, type RowComponentProps, useListRef } from "react-window";

import { ModelDiscountBadge } from "@/components/model-discount-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { useIsMobile } from "@/hooks/use-mobile";
import { useFavoriteModels } from "@/hooks/useFavoriteModels";
import { getModelAudioConfig } from "@/lib/audio-gen";
import { useApi } from "@/lib/fetch-client";
import { isGroupChatModel } from "@/lib/model-studio";
import {
	formatPrice,
	formatContextSize,
	getProviderForModel,
} from "@/lib/model-utils";
import {
	estimateImageCost,
	formatImageCost,
	getMinImageCostEstimate,
} from "@/lib/studio-rate";
import { cn } from "@/lib/utils";

import {
	effectiveUnitPrice,
	formatPerImagePriceRange,
	formatPerSecondPriceLabel,
	formatPerUnitPrice,
	getMaxPerSecondPrice,
	getMinPerSecondPrice,
	getProviderIcon,
	providerLogoUrls,
} from "@llmgateway/shared/components";

import type {
	ApiModel,
	ApiModelProviderMapping,
	ApiProvider,
} from "@/lib/fetch-models";
import type { ProviderId } from "@llmgateway/models";
import type { LucideProps } from "lucide-react";

interface ModelSelectorProps {
	models: ApiModel[];
	providers: ApiProvider[];
	value?: string;
	onValueChange?: (value: string) => void;
	placeholder?: string;
	// "realtime" only affects presentation; capability filtering is the
	// caller's responsibility (pass a pre-restricted models array).
	mode?: "chat" | "video" | "image" | "audio" | "realtime" | "decisions";
	isOptionDisabled?: (value: string) => boolean;
	getOptionDisabledReason?: (value: string) => string | undefined;
	/**
	 * When true, regional provider mappings are listed as separate selectable
	 * entries (each labeled with its region) instead of being collapsed into a
	 * single base entry with a region dropdown. Used by group chat.
	 */
	showRegionalVariants?: boolean;
}

interface FilterState {
	providers: string[];
	capabilities: string[];
	priceRange: "free" | "low" | "medium" | "high" | "all";
	hideUnstable: boolean;
	showOnlyCanonical: boolean;
	includeMedia: boolean;
	showFavoritesOnly: boolean;
	showOnlyWithKeys: boolean;
}

// helper to extract simple capability labels from a mapping
function getMappingCapabilities(
	mapping?: ApiModelProviderMapping,
	model?: ApiModel,
): string[] {
	const labels: string[] = [];

	if (mapping) {
		if (mapping.streaming) {
			labels.push("Streaming");
		}
		if (mapping.vision) {
			labels.push("Vision");
		}
		if (mapping.document) {
			labels.push("Documents / PDF");
		}
		if (mapping.tools) {
			labels.push("Tools");
		}
		if (mapping.reasoning) {
			labels.push("Reasoning");
		}
		if (mapping.webSearch) {
			labels.push("Web Search");
		}
	}

	// Image Generation capability if model outputs include images
	if (model?.output?.includes("image")) {
		labels.push("Image Generation");
	}
	return labels;
}

function getCapabilityIconConfig(capability: string): {
	Icon: React.ForwardRefExoticComponent<
		Omit<LucideProps, "ref"> & React.RefAttributes<SVGSVGElement>
	> | null;
	color: string;
} {
	switch (capability) {
		case "Streaming":
			return { Icon: Zap, color: "text-blue-500" };
		case "Vision":
			return { Icon: Eye, color: "text-green-500" };
		case "Documents / PDF":
			return { Icon: FileText, color: "text-indigo-500" };
		case "Tools":
			return { Icon: Wrench, color: "text-purple-500" };
		case "Reasoning":
			return { Icon: MessageSquare, color: "text-orange-500" };
		case "JSON Output":
			return { Icon: Braces, color: "text-cyan-500" };
		case "Image Generation":
			return { Icon: ImagePlus, color: "text-pink-500" };
		case "Web Search":
			return { Icon: Globe, color: "text-teal-500" };
		default:
			return { Icon: null, color: "" };
	}
}

// helper to check if a model is unstable or experimental
function isModelUnstable(
	mapping: ApiModelProviderMapping,
	model: ApiModel,
): boolean {
	return [mapping.stability, model.stability].some(
		(stability) => stability === "unstable" || stability === "experimental",
	);
}

type PriceField =
	| "input"
	| "output"
	| "cachedInput"
	| "request"
	| "imageInput"
	| "imageOutput"
	| "inputAudio"
	| "outputAudio";

interface MappingPriceInfo {
	label: string;
	original?: string;
	discounted?: string;
}

// Helper to format prices using any provider discount while reusing shared formatPrice logic.
function getMappingPriceInfo(
	mapping: ApiModelProviderMapping | undefined,
	field: PriceField,
): MappingPriceInfo {
	if (!mapping) {
		return { label: "Unknown" };
	}

	let basePriceStr: string | null | undefined;
	if (field === "input") {
		basePriceStr = mapping.inputPrice;
	} else if (field === "output") {
		basePriceStr = mapping.outputPrice;
	} else if (field === "cachedInput") {
		basePriceStr = mapping.cachedInputPrice;
	} else if (field === "request") {
		basePriceStr = mapping.requestPrice;
	} else if (field === "imageInput") {
		basePriceStr = mapping.imageInputPrice;
	} else if (field === "inputAudio") {
		basePriceStr = mapping.inputAudioPrice;
	} else if (field === "outputAudio") {
		basePriceStr = mapping.outputAudioPrice;
	}

	if (basePriceStr === null || basePriceStr === undefined) {
		return { label: "Unknown" };
	}

	const basePrice = parseFloat(basePriceStr);

	// Free models
	if (basePrice === 0) {
		return { label: "Free", original: "Free" };
	}

	const discountNum = mapping.discount ? parseFloat(mapping.discount) : 0;

	// Request price is a flat per-request fee, not per-token
	if (field === "request") {
		const original = `$${basePrice.toFixed(3)}/req`;
		if (discountNum > 0) {
			const discountedPrice = basePrice * (1 - discountNum);
			const discounted = `$${discountedPrice.toFixed(3)}/req`;
			return { label: discounted, original, discounted };
		}
		return { label: original, original };
	}

	const original = formatPrice(basePrice);

	// Apply discount if present
	if (discountNum > 0) {
		const discounted = formatPrice(basePrice * (1 - discountNum));
		return {
			label: discounted,
			original,
			discounted,
		};
	}

	return { label: original, original };
}

function PriceValue({
	mapping,
	field,
}: {
	mapping: ApiModelProviderMapping | undefined;
	field: PriceField;
}) {
	const price = getMappingPriceInfo(mapping, field);
	if (
		price.original &&
		price.discounted &&
		price.original !== price.discounted
	) {
		return (
			<>
				<span className="line-through text-muted-foreground">
					{price.original}
				</span>{" "}
				<span className="text-green-500">{price.discounted}</span>
			</>
		);
	}
	return <>{price.label}</>;
}

function MappingPriceCell({
	label,
	mapping,
	field,
}: {
	label: string;
	mapping: ApiModelProviderMapping | undefined;
	field: PriceField;
}) {
	return (
		<div className="space-y-1">
			<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
				{label}
			</span>
			<p className="text-xs font-mono">
				<PriceValue mapping={mapping} field={field} />
			</p>
		</div>
	);
}

function hasMappingImagePricing(mapping?: ApiModelProviderMapping): boolean {
	return Boolean(
		(mapping?.requestPrice && parseFloat(mapping.requestPrice) > 0) ||
		(mapping?.perImagePrice && Object.keys(mapping.perImagePrice).length > 0) ||
		(mapping?.imageInputPrice ?? null) !== null,
	);
}

interface CanonicalAggregateInfo {
	minInputPrice?: number;
	minOutputPrice?: number;
	minCachedInputPrice?: number;
	minRequestPrice?: number;
	minImageInputPrice?: number;
	minImageOutputPrice?: number;
	minPerImagePrice?: number;
	maxContextSize?: number;
	maxOutput?: number;
	capabilities: string[];
}

function getCanonicalAggregateInfo(model: ApiModel): CanonicalAggregateInfo {
	const now = new Date();

	let minInputPrice: number | undefined;
	let minOutputPrice: number | undefined;
	let minCachedInputPrice: number | undefined;
	let minRequestPrice: number | undefined;
	let minImageInputPrice: number | undefined;
	let minImageOutputPrice: number | undefined;
	let minPerImagePrice: number | undefined;
	let maxContextSize: number | undefined;
	let maxOutput: number | undefined;
	const capabilitySet = new Set<string>();

	const applyDiscount = (
		priceStr: string | null | undefined,
		discountStr?: string | null,
	) => {
		if (priceStr === null || priceStr === undefined) {
			return undefined;
		}
		const price = parseFloat(priceStr);
		if (price === 0) {
			return 0;
		}
		const discount = discountStr ? parseFloat(discountStr) : 0;
		if (!discount || discount <= 0) {
			return price;
		}
		return price * (1 - discount);
	};

	for (const mapping of model.mappings) {
		// Skip deactivated providers when computing "best" supported values
		const isDeactivated =
			mapping.deactivatedAt && new Date(mapping.deactivatedAt) <= now;
		if (isDeactivated) {
			continue;
		}

		const effectiveInput = applyDiscount(mapping.inputPrice, mapping.discount);
		if (
			effectiveInput !== undefined &&
			(minInputPrice === undefined || effectiveInput < minInputPrice)
		) {
			minInputPrice = effectiveInput;
		}

		const effectiveOutput = applyDiscount(
			mapping.outputPrice,
			mapping.discount,
		);
		if (
			effectiveOutput !== undefined &&
			(minOutputPrice === undefined || effectiveOutput < minOutputPrice)
		) {
			minOutputPrice = effectiveOutput;
		}

		const effectiveCached = applyDiscount(
			mapping.cachedInputPrice,
			mapping.discount,
		);
		if (
			effectiveCached !== undefined &&
			(minCachedInputPrice === undefined ||
				effectiveCached < minCachedInputPrice)
		) {
			minCachedInputPrice = effectiveCached;
		}

		// Track image generation pricing
		const effectiveRequest = applyDiscount(
			mapping.requestPrice,
			mapping.discount,
		);
		if (
			effectiveRequest !== undefined &&
			(minRequestPrice === undefined || effectiveRequest < minRequestPrice)
		) {
			minRequestPrice = effectiveRequest;
		}

		const effectiveImageInput = applyDiscount(
			mapping.imageInputPrice,
			mapping.discount,
		);
		if (
			effectiveImageInput !== undefined &&
			(minImageInputPrice === undefined ||
				effectiveImageInput < minImageInputPrice)
		) {
			minImageInputPrice = effectiveImageInput;
		}

		const effectiveImageOutput = applyDiscount(
			mapping.imageOutputPrice,
			mapping.discount,
		);
		if (
			effectiveImageOutput !== undefined &&
			(minImageOutputPrice === undefined ||
				effectiveImageOutput < minImageOutputPrice)
		) {
			minImageOutputPrice = effectiveImageOutput;
		}

		if (mapping.perImagePrice) {
			for (const tier of Object.values(mapping.perImagePrice)) {
				const effectiveTier = applyDiscount(tier, mapping.discount);
				if (
					effectiveTier !== undefined &&
					effectiveTier > 0 &&
					(minPerImagePrice === undefined || effectiveTier < minPerImagePrice)
				) {
					minPerImagePrice = effectiveTier;
				}
			}
		}

		if (
			mapping.contextSize !== null &&
			mapping.contextSize !== undefined &&
			(maxContextSize === undefined || mapping.contextSize > maxContextSize)
		) {
			maxContextSize = mapping.contextSize;
		}

		if (
			mapping.maxOutput !== null &&
			mapping.maxOutput !== undefined &&
			(maxOutput === undefined || mapping.maxOutput > maxOutput)
		) {
			maxOutput = mapping.maxOutput;
		}

		getMappingCapabilities(mapping, model).forEach((capability) =>
			capabilitySet.add(capability),
		);
	}

	// Ensure image generation capability is included if any provider supports image output
	if (model.output?.includes("image")) {
		capabilitySet.add("Image Generation");
	}

	return {
		minInputPrice,
		minOutputPrice,
		minCachedInputPrice,
		minRequestPrice,
		minImageInputPrice,
		minImageOutputPrice,
		minPerImagePrice,
		maxContextSize,
		maxOutput,
		capabilities: Array.from(capabilitySet),
	};
}

// Removed old ModelItem; we render entries per provider below

function formatPerSecondPrice(
	perSecondPrice: Record<string, string>,
	discount?: string | null,
): string {
	const label = formatPerSecondPriceLabel(perSecondPrice, discount);
	if (label) {
		return `${label.value}/sec`;
	}
	const first = effectiveUnitPrice(Object.values(perSecondPrice)[0], discount);
	return first !== null ? `${formatPerUnitPrice(first)}/sec` : "Unknown";
}

function ImageEstimateCard({
	estimate,
	labelClassName,
	valueClassName,
	captionClassName,
}: {
	estimate: { base: number; discounted: number };
	labelClassName?: string;
	valueClassName?: string;
	captionClassName?: string;
}) {
	return (
		<div className="rounded-md border border-primary/30 bg-primary/5 p-2.5">
			<span
				className={
					labelClassName ??
					"text-[11px] font-medium text-muted-foreground uppercase tracking-wide"
				}
			>
				Est. per Image
			</span>
			<p
				className={
					valueClassName ?? "text-sm font-mono font-semibold text-primary"
				}
			>
				~{formatImageCost(estimate.discounted)}
			</p>
			<p className={captionClassName ?? "text-[10px] text-muted-foreground"}>
				Typical 1024×1024 output
			</p>
		</div>
	);
}

const routingDescription =
	"Lounge chooses a provider based on availability, speed and price. Turn off “One row per model” in Filters to compare providers.";
function modelEntryValue({ model, mapping }: ModelEntry) {
	return mapping
		? `${mapping.providerId}/${model.id}${mapping.region ? `:${mapping.region}` : ""}`
		: model.id;
}
const defaultFilters: FilterState = {
	providers: [],
	capabilities: [],
	priceRange: "all",
	hideUnstable: true,
	showOnlyCanonical: true,
	includeMedia: false,
	showFavoritesOnly: false,
	showOnlyWithKeys: false,
};

function perSecondPriceLabel(
	mappings: ApiModelProviderMapping[],
	pick: (mapping: ApiModelProviderMapping) => number | null,
	reduce: (...values: number[]) => number,
): string | null {
	const values = mappings.map(pick).filter((v): v is number => v !== null);
	return values.length > 0
		? `${formatPerUnitPrice(reduce(...values))}/sec`
		: null;
}

interface ModelEntry {
	model: ApiModel;
	mapping?: ApiModelProviderMapping;
	provider?: ApiProvider;
	isCanonical?: boolean;
	searchText: string;
	capabilities: string[];
}

const ROW_HEIGHT = 56;

interface ModelEntryRowProps {
	entries: ModelEntry[];
	focusedIndex: number;
	setFocusedIndex: (index: number) => void;
	selectedEntryKey: string;

	onSelect: (value: string) => void;
	listId: string;

	isOptionDisabled?: (value: string) => boolean;
	getOptionDisabledReason?: (value: string) => string | undefined;
}

function ModelEntryRowComponent({
	ariaAttributes,
	index,
	style,
	entries,
	focusedIndex,
	setFocusedIndex,
	selectedEntryKey,

	onSelect,
	listId,

	isOptionDisabled,
	getOptionDisabledReason,
}: RowComponentProps<ModelEntryRowProps>) {
	const entry = entries[index];
	if (!entry) {
		return null;
	}

	const { model, mapping, provider } = entry;
	const value = modelEntryValue(entry);
	const disabled = isOptionDisabled?.(value) ?? false;
	const reason = getOptionDisabledReason?.(value);
	const selected = selectedEntryKey === value;
	const Icon = provider ? getProviderIcon(provider.id) : Sparkles;
	const caution =
		mapping &&
		(isModelUnstable(mapping, model) ||
			(mapping.deprecatedAt && new Date(mapping.deprecatedAt) <= new Date()));
	const name = model.name ?? model.id;
	const price = mapping
		? getMappingPriceInfo(mapping, "input").label
		: formatPrice(getCanonicalAggregateInfo(model).minInputPrice);
	const label =
		provider?.name ??
		(model.id === "auto" ? "Choose a model for me" : "Automatic provider");
	return (
		<div role="presentation" style={style} className="px-1 py-0.5">
			<div
				className={cn(
					"flex h-full items-center rounded-sm hover:bg-accent",
					index === focusedIndex && "bg-accent text-accent-foreground",
				)}
			>
				<button
					type="button"
					{...ariaAttributes}
					role="option"
					id={`${listId}-${index}`}
					data-model={value}
					aria-selected={selected}
					disabled={disabled}
					title={reason ?? name}
					tabIndex={-1}
					onPointerMove={(event) => {
						if (
							event.pointerType === "mouse" &&
							(event.movementX || event.movementY)
						) {
							setFocusedIndex(index);
						}
					}}
					onClick={() => onSelect(value)}
					className="flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-50"
				>
					<Check className={cn("size-4 shrink-0", !selected && "opacity-0")} />
					{Icon && <Icon className="size-6 shrink-0 dark:text-white" />}
					<span className="min-w-0 flex-1">
						<span className="flex items-center gap-1">
							<span className="truncate font-medium">{name}</span>
							{model.free && <Gift className="size-3.5 text-emerald-500" />}
							{caution && (
								<AlertTriangle className="size-3.5 text-yellow-600" />
							)}
						</span>
						<span className="block truncate text-xs text-muted-foreground">
							{reason ?? label}
							{mapping?.region && ` (${mapping.region})`}
							{!reason &&
								model.id !== "auto" &&
								price !== "Unknown" &&
								price !== "Free" &&
								` · ${mapping ? "" : "from "}${price} in`}
						</span>
					</span>
				</button>
			</div>
		</div>
	);
}

export function ModelSelector({
	models,
	providers,
	value,
	onValueChange,
	placeholder = "Select model...",
	mode = "chat",
	isOptionDisabled,
	getOptionDisabledReason,
	showRegionalVariants = false,
}: ModelSelectorProps) {
	const { isFavorite, toggleFavorite } = useFavoriteModels();
	const isMobile = useIsMobile();
	const api = useApi();
	const { data: providerKeysData } = api.useQuery(
		"get",
		"/keys/provider/active",
	);
	const providersWithKeys = React.useMemo(() => {
		const keys = providerKeysData?.providerKeys ?? [];
		return new Set(
			keys
				.filter((k) => k.status === "active")
				.map((k) => k.provider as string),
		);
	}, [providerKeysData]);
	const [open, setOpen] = React.useState(false);
	const [filterOpen, setFilterOpen] = React.useState(false);
	const [searchQuery, setSearchQuery] = React.useState("");
	const [focusedIndex, setFocusedIndex] = React.useState(-1);
	const listId = React.useId();
	const listRef = useListRef(null);
	const [detailsOpen, setDetailsOpen] = React.useState(false);
	const [selectedDetails, setSelectedDetails] = React.useState<{
		model: ApiModel;
		mapping?: ApiModelProviderMapping;
		provider?: ApiProvider;
	} | null>(null);

	const [filters, setFilters] = React.useState<FilterState>(defaultFilters);
	const [previewExpandTokens, setPreviewExpandTokens] = React.useState(false);
	const [selectedExpandTokens, setSelectedExpandTokens] = React.useState(false);

	const isImageGenModel = (model?: ApiModel | null) =>
		!!model?.output && model.output.includes("image");

	const selectedIsImageGen = isImageGenModel(selectedDetails?.model);

	React.useEffect(() => {
		setSelectedExpandTokens(false);
	}, [selectedDetails?.model]);

	// Parse value as provider/model-id (preferred). Fallback to model id only.
	// Supports region suffix: "alibaba/deepseek-v3.2:cn-beijing" or
	// "aws-bedrock/claude-haiku-4-5:global". The region is the substring after
	// the last ":" (model.id never contains ":"; upstream modelNames may).
	const raw = value ?? "";
	const [selectedProviderId, selectedModelIdRaw] = raw.includes("/")
		? (raw.split("/") as [string, string])
		: ["", raw];
	// model.id never contains ":", so split on ":" is safe for the URL form
	// (provider/model.id[:region]). Look up by canonical (root) id only.
	const lastColonIdx = selectedModelIdRaw.lastIndexOf(":");
	const selectedRegion =
		lastColonIdx > -1 ? selectedModelIdRaw.slice(lastColonIdx + 1) : undefined;
	const selectedModelId =
		lastColonIdx > -1
			? selectedModelIdRaw.slice(0, lastColonIdx)
			: selectedModelIdRaw;
	const selectedModel = models.find((m) => m.id === selectedModelId);
	const selectedProviderDef = providers.find(
		(p) => p.id === selectedProviderId,
	);
	// Strict (providerId, region) match — no loose fallbacks that would pick
	// the first regional variant when no region was requested.
	const selectedMapping = selectedRegion
		? selectedModel?.mappings.find(
				(p) =>
					p.providerId === selectedProviderId && p.region === selectedRegion,
			)
		: selectedModel?.mappings.find(
				(p) => p.providerId === selectedProviderId && !p.region,
			);
	const selectedEntryKey = selectedMapping ? raw : (selectedModel?.id ?? "");

	// Simple normalizer for search matching
	const normalize = (s: string) => s.toLowerCase().replace(/[-_\s]+/g, "");

	// Build entries of model per provider mapping (include all, filter later)
	const allEntries = React.useMemo(() => {
		const out: ModelEntry[] = [];
		const now = new Date();
		const providerById = new Map(providers.map((p) => [p.id, p]));

		// Sort by public release date first so newly released models surface
		// before older models that were added to LLM Gateway more recently.
		const sortedModels = [...models].sort((a, b) => {
			const dateA = a.releasedAt
				? new Date(a.releasedAt).getTime()
				: a.createdAt
					? new Date(a.createdAt).getTime()
					: 0;
			const dateB = b.releasedAt
				? new Date(b.releasedAt).getTime()
				: b.createdAt
					? new Date(b.createdAt).getTime()
					: 0;
			return dateB - dateA;
		});

		// Always place the "auto" model at the very top
		const autoModel = sortedModels.find((m) => m.id === "auto");
		if (autoModel) {
			out.push({
				model: autoModel,
				isCanonical: true,
				capabilities: getCanonicalAggregateInfo(autoModel).capabilities,
				searchText: normalize(
					[
						autoModel.name ?? "",
						autoModel.family ?? "",
						autoModel.id,
						autoModel.aliases?.join(" ") ?? "",
					].join(" "),
				),
			});
		}

		for (const m of sortedModels) {
			if (m.id === "custom" || m.id === "auto") {
				continue;
			}

			// Hide fully deactivated models: if every provider mapping is
			// deactivated there's nothing left to route to, so skip the model
			// (including its root "auto-select" entry) entirely.
			const hasActiveMapping = m.mappings.some(
				(mp) =>
					mp.status === "active" &&
					!(mp.deactivatedAt && new Date(mp.deactivatedAt) <= now),
			);
			if (!hasActiveMapping) {
				continue;
			}

			// Add canonical model entry (auto-routing)
			const aliasText = [
				m.aliases?.join(" "),
				mode === "audio" && getModelAudioConfig(m.id).music
					? "music instrumental"
					: "",
			].join(" ");
			const canonicalSearchText = normalize(
				[m.name ?? "", m.family ?? "", m.id, aliasText].join(" "),
			);
			out.push({
				model: m,
				isCanonical: true,
				searchText: canonicalSearchText,
				capabilities: getCanonicalAggregateInfo(m).capabilities,
			});

			for (const mp of m.mappings) {
				if (mp.region && !showRegionalVariants) {
					continue;
				}
				const isDeactivated =
					mp.deactivatedAt && new Date(mp.deactivatedAt) <= now;
				if (!isDeactivated && mp.status === "active") {
					const provider = providerById.get(mp.providerId);
					const searchText = normalize(
						[
							m.name ?? "",
							m.family ?? "",
							m.id,
							provider?.name ?? "",
							aliasText,
						].join(" "),
					);
					out.push({
						model: m,
						mapping: mp,
						provider,
						isCanonical: false,
						searchText,
						capabilities: getMappingCapabilities(mp, m),
					});
				}
			}
		}
		return out;
	}, [models, providers, showRegionalVariants, mode]);

	// Pages that pre-filter the catalogue server-side (group chat, escape)
	// pass no media models, so the "Include media models" switch would be a
	// no-op there: show it only when toggling it could reveal something.
	const hasMediaModels = React.useMemo(
		() => models.some((model) => !isGroupChatModel(model)),
		[models],
	);

	// Get unique providers and capabilities for filtering
	const availableProviders = React.useMemo(() => {
		const ids = new Set<string>(
			allEntries.filter((e) => e.mapping).map((e) => e.mapping!.providerId),
		);
		return providers.filter((p) => ids.has(p.id));
	}, [allEntries, providers]);

	const availableCapabilities = React.useMemo(() => {
		const set = new Set<string>();
		allEntries.forEach((e) => e.capabilities.forEach((c) => set.add(c)));
		return Array.from(set).sort();
	}, [allEntries]);

	const filteredEntries = React.useMemo(() => {
		let list = allEntries;
		const tokens = searchQuery
			? searchQuery
					.toLowerCase()
					.split(/[-_\s]+/)
					.filter(Boolean)
			: [];

		if (mode === "chat" && !filters.includeMedia) {
			list = list.filter(({ model }) => isGroupChatModel(model));
		}
		if (filters.showOnlyCanonical && !filters.showFavoritesOnly) {
			list = list.filter((e) => e.isCanonical);
		}

		if (filters.hideUnstable) {
			list = list.filter((e) => {
				// Canonical models are considered stable unless model itself is unstable
				if (e.isCanonical) {
					return (
						e.model.stability !== "unstable" &&
						e.model.stability !== "experimental"
					);
				}
				return (
					e.mapping?.stability !== "unstable" &&
					e.mapping?.stability !== "experimental" &&
					e.model.stability !== "unstable" &&
					e.model.stability !== "experimental"
				);
			});
		}
		if (tokens.length > 0) {
			list = list.filter((entry) =>
				tokens.every((t) => entry.searchText.includes(t)),
			);
		}
		if (filters.providers.length > 0) {
			list = list.filter(
				(e) => e.mapping && filters.providers.includes(e.mapping.providerId),
			);
		}
		if (filters.capabilities.length > 0) {
			list = list.filter((e) =>
				filters.capabilities.every((c) => e.capabilities.includes(c)),
			);
		}
		if (filters.priceRange !== "all") {
			list = list.filter((e) => {
				const price = e.mapping
					? Number(e.mapping.inputPrice)
					: (getCanonicalAggregateInfo(e.model).minInputPrice ?? 0);
				switch (filters.priceRange) {
					case "free":
						return e.model.free === true && price === 0;
					case "low":
						return price > 0 && price <= 0.000001;
					case "medium":
						return price > 0.000001 && price <= 0.00001;
					case "high":
						return price > 0.00001;
					default:
						return true;
				}
			});
		}
		if (filters.showFavoritesOnly) {
			list = list.filter((e) => {
				if (e.isCanonical) {
					return isFavorite(e.model.id);
				}
				const mappingId = e.mapping
					? `${e.mapping.providerId}/${e.model.id}${e.mapping.region ? `:${e.mapping.region}` : ""}`
					: null;
				return mappingId !== null && isFavorite(mappingId);
			});
		}
		if (filters.showOnlyWithKeys) {
			const now = new Date();
			list = list.filter((e) => {
				if (e.isCanonical) {
					return e.model.mappings?.some(
						(m) =>
							providersWithKeys.has(m.providerId) &&
							!(m.deactivatedAt && new Date(m.deactivatedAt) <= now),
					);
				}
				return e.mapping ? providersWithKeys.has(e.mapping.providerId) : false;
			});
		}
		if (tokens.length > 0) {
			const query = normalize(searchQuery);
			const rank = (entry: ModelEntry) => {
				const exact =
					normalize(entry.model.name ?? "") === query ||
					normalize(entry.model.id) === query;
				return (exact ? 0 : 2) + (entry.isCanonical ? 0 : 1);
			};
			list.sort((a, b) => rank(a) - rank(b));
		}
		return list;
	}, [allEntries, searchQuery, filters, isFavorite, providersWithKeys, mode]);

	const updateFilter = <K extends keyof FilterState>(
		key: K,
		value: FilterState[K],
	) => {
		setFilters((prev) => ({
			...prev,
			[key]: value,
			...(key === "showOnlyCanonical" && value ? { providers: [] } : {}),
		}));
	};

	const toggleProviderFilter = (providerId: string) => {
		setFilters((prev) => ({
			...prev,
			providers: prev.providers.includes(providerId)
				? prev.providers.filter((id) => id !== providerId)
				: [...prev.providers, providerId],
			// If selecting providers, we probably don't want to show canonical models only
			showOnlyCanonical: false,
		}));
	};

	const toggleCapabilityFilter = (capability: string) => {
		setFilters((prev) => ({
			...prev,
			capabilities: prev.capabilities.includes(capability)
				? prev.capabilities.filter((cap) => cap !== capability)
				: [...prev.capabilities, capability],
		}));
	};

	const clearFilters = () => {
		setFilters(defaultFilters);
	};

	const hasActiveFilters =
		filters.providers.length > 0 ||
		filters.capabilities.length > 0 ||
		filters.priceRange !== "all" ||
		!filters.hideUnstable ||
		!filters.showOnlyCanonical ||
		filters.includeMedia ||
		filters.showFavoritesOnly ||
		filters.showOnlyWithKeys;

	const getProviderLogo = (providerId: ProviderId) => {
		const LogoComponent = providerLogoUrls[providerId];

		if (LogoComponent) {
			return <LogoComponent className="h-10 w-10 object-contain" />;
		}

		const IconComponent = getProviderIcon(providerId);
		return IconComponent ? (
			<IconComponent className="h-10 w-10" />
		) : (
			<div className="h-10 w-10 bg-gray-200 rounded" />
		);
	};

	const activeIndex = filteredEntries[focusedIndex]
		? focusedIndex
		: searchQuery.trim() && filteredEntries.length
			? 0
			: -1;
	const previewEntry =
		filteredEntries[activeIndex] ??
		filteredEntries.find(
			(entry) => modelEntryValue(entry) === selectedEntryKey,
		) ??
		filteredEntries[0];
	const previewValue = previewEntry ? modelEntryValue(previewEntry) : "";
	const previewIsImageGen = isImageGenModel(previewEntry?.model);
	React.useEffect(() => {
		setPreviewExpandTokens(false);
	}, [previewEntry?.model]);
	React.useEffect(() => {
		setFocusedIndex(-1);
		if (open) {
			listRef.current?.element?.scrollTo({ top: 0 });
		} else {
			setSearchQuery("");
		}
	}, [open, filters, listRef]);

	const handleInputKeyDown = React.useCallback(
		(e: React.KeyboardEvent<HTMLInputElement>) => {
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault();
				e.stopPropagation();
				const next = Math.max(
					0,
					Math.min(
						activeIndex + (e.key === "ArrowDown" ? 1 : -1),
						filteredEntries.length - 1,
					),
				);
				if (filteredEntries[next]) {
					setFocusedIndex(next);
					listRef.current?.scrollToRow({ index: next, align: "auto" });
				}
			} else if (e.key === "Enter") {
				// Enter that confirms an IME composition is not a selection.
				if (e.nativeEvent.isComposing || e.keyCode === 229) {
					return;
				}
				e.preventDefault();
				e.stopPropagation();
				const entry = filteredEntries[activeIndex];
				if (!entry) {
					return;
				}
				const value = modelEntryValue(entry);
				const disabled = isOptionDisabled?.(value);
				if (disabled) {
					return;
				}
				onValueChange?.(value);
				setOpen(false);
			}
		},
		[activeIndex, filteredEntries, listRef, isOptionDisabled, onValueChange],
	);

	const rowProps = React.useMemo(
		() => ({
			entries: filteredEntries,
			focusedIndex: activeIndex,
			setFocusedIndex,
			listId,
			selectedEntryKey,

			onSelect: (value: string) => {
				onValueChange?.(value);
				setOpen(false);
			},

			isOptionDisabled,
			getOptionDisabledReason,
		}),

		[
			filteredEntries,
			activeIndex,
			listId,
			selectedEntryKey,

			onValueChange,
			isOptionDisabled,
			getOptionDisabledReason,
		],
	);

	return (
		<>
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger asChild>
					<Button
						variant="outline"
						role="combobox"
						aria-label={`Select model: ${selectedModel?.name ?? placeholder}`}
						aria-expanded={open}
						aria-haspopup="dialog"
						className="w-full justify-between h-12 px-3 sm:px-4 bg-transparent"
					>
						{selectedModel ? (
							<div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
								{(() => {
									if (
										selectedModelId === selectedModel.id &&
										!selectedProviderDef
									) {
										return (
											<Sparkles className="h-5 w-5 shrink-0 text-primary" />
										);
									}
									return getProviderLogo(
										(selectedProviderId ||
											selectedModel.mappings[0].providerId) as ProviderId,
									);
								})()}
								<div className="flex flex-col items-start min-w-0 flex-1">
									<div className="flex items-center gap-1 max-w-full">
										<span className="font-medium truncate">
											{selectedModel.name}
										</span>
										{(() => {
											const mappingForWarning = selectedModel.mappings.find(
												(p) => p.providerId === selectedProviderId,
											);
											const isUnstable =
												mappingForWarning &&
												isModelUnstable(mappingForWarning, selectedModel);
											const isDeprecated =
												mappingForWarning?.deprecatedAt &&
												new Date(mappingForWarning.deprecatedAt) <= new Date();
											return isUnstable || isDeprecated ? (
												<AlertTriangle className="h-3.5 w-3.5 shrink-0 text-yellow-600 dark:text-yellow-500" />
											) : null;
										})()}
									</div>
									<span className="text-xs text-muted-foreground truncate max-w-full">
										{selectedModelId === selectedModel.id &&
										!selectedProviderDef
											? selectedModel.id === "auto"
												? "Chooses a model for your prompt"
												: "Automatic provider"
											: (
													selectedProviderDef ??
													getProviderForModel(selectedModel, providers)
												)?.name}
										{selectedMapping?.region && (
											<span className="ml-1">({selectedMapping.region})</span>
										)}
									</span>
								</div>
							</div>
						) : (
							<span className="truncate">{placeholder}</span>
						)}
						<ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
					</Button>
				</PopoverTrigger>
				<PopoverContent
					aria-label="Choose a model"
					className="w-[min(300px,calc(100vw-2rem))] md:w-[720px] p-0 z-99999"
					sideOffset={4}
					align="start"
				>
					<div className="flex w-full">
						{/* Main content - model list & filters */}
						<div className="min-w-0 flex-1 md:w-[340px]">
							<div className="overflow-hidden rounded-md">
								<div className="flex items-center border-b px-3">
									<Search className="size-4 shrink-0 text-muted-foreground" />
									<input
										placeholder="Search models..."
										aria-label="Search models"
										role="combobox"
										aria-autocomplete="list"
										aria-expanded={true}
										aria-controls={listId}
										aria-activedescendant={
											activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined
										}
										value={searchQuery}
										onChange={(e) => {
											setFocusedIndex(-1);
											setSearchQuery(e.target.value);
											listRef.current?.element?.scrollTo({ top: 0 });
										}}
										onKeyDown={handleInputKeyDown}
										className="h-12 min-w-0 flex-1 rounded px-2 text-sm focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring"
									/>
									<Popover open={filterOpen} onOpenChange={setFilterOpen}>
										<PopoverTrigger asChild>
											<Button
												aria-label="Filter models"
												title="Filter models"
												variant="ghost"
												size="sm"
												className={cn(
													"ml-2 h-8 w-8 p-0",
													hasActiveFilters && "text-primary",
												)}
											>
												<Filter className="h-4 w-4" />
											</Button>
										</PopoverTrigger>
										<PopoverContent
											aria-label="Filter models"
											className="w-[calc(100vw-2rem)] sm:w-80 max-h-[min(400px,70vh)] overflow-y-auto"
											style={{ zIndex: 100000 }}
											side={isMobile ? "bottom" : "right"}
											align={isMobile ? "end" : "start"}
										>
											<div className="space-y-3">
												<div className="flex items-center justify-between">
													<h4 className="font-medium">Filters</h4>
													{hasActiveFilters && (
														<Button
															variant="ghost"
															size="sm"
															onClick={clearFilters}
														>
															Clear all
														</Button>
													)}
												</div>

												{/* Toggle filters group */}
												<div className="space-y-2">
													<div className="flex items-center justify-between">
														<Label
															htmlFor="show-root"
															className="text-sm cursor-pointer font-medium"
														>
															One row per model
														</Label>
														<Switch
															id="show-root"
															checked={filters.showOnlyCanonical}
															onCheckedChange={(checked) =>
																updateFilter("showOnlyCanonical", checked)
															}
														/>
													</div>
													{mode === "chat" && hasMediaModels && (
														<Label className="flex w-full justify-between">
															Include media models
															<Switch
																checked={filters.includeMedia}
																onCheckedChange={(checked) =>
																	updateFilter("includeMedia", checked)
																}
															/>
														</Label>
													)}
													<div className="flex items-center justify-between">
														<Label
															htmlFor="show-favorites"
															className="text-sm cursor-pointer font-medium"
														>
															Show favorites only
														</Label>
														<Switch
															id="show-favorites"
															checked={filters.showFavoritesOnly}
															onCheckedChange={(checked) =>
																updateFilter("showFavoritesOnly", checked)
															}
														/>
													</div>
													{providersWithKeys.size > 0 && (
														<div className="flex items-center justify-between">
															<Label
																htmlFor="show-with-keys"
																className="text-sm cursor-pointer font-medium"
															>
																Show only providers with keys
															</Label>
															<Switch
																id="show-with-keys"
																checked={filters.showOnlyWithKeys}
																onCheckedChange={(checked) =>
																	updateFilter("showOnlyWithKeys", checked)
																}
															/>
														</div>
													)}
												</div>

												<Separator />

												{/* Provider filter */}
												<div className="space-y-1.5">
													<Label className="text-sm font-medium">
														Providers
													</Label>
													<div className="space-y-1.5 max-h-28 overflow-y-auto">
														{availableProviders.map((provider) => {
															const ProviderIcon = getProviderIcon(provider.id);
															return (
																<div
																	key={provider.id}
																	className="flex items-center space-x-2"
																>
																	<Checkbox
																		id={`provider-${provider.id}`}
																		checked={filters.providers.includes(
																			provider.id,
																		)}
																		onCheckedChange={() =>
																			toggleProviderFilter(provider.id)
																		}
																	/>
																	<Label
																		htmlFor={`provider-${provider.id}`}
																		className="flex items-center gap-2 text-sm cursor-pointer"
																	>
																		{ProviderIcon && (
																			<ProviderIcon
																				className="h-3 w-3"
																				style={{
																					color: provider.color ?? undefined,
																				}}
																			/>
																		)}
																		{provider.name}
																	</Label>
																</div>
															);
														})}
													</div>
												</div>

												<Separator />

												{/* Capabilities filter */}
												<div className="space-y-1.5">
													<Label className="text-sm font-medium">
														Capabilities
													</Label>
													<div className="space-y-1.5 max-h-28 overflow-y-auto">
														{availableCapabilities.map((capability) => (
															<div
																key={capability}
																className="flex items-center space-x-2"
															>
																<Checkbox
																	id={`${listId}-capability-${normalize(capability)}`}
																	checked={filters.capabilities.includes(
																		capability,
																	)}
																	onCheckedChange={() =>
																		toggleCapabilityFilter(capability)
																	}
																/>
																<Label
																	htmlFor={`${listId}-capability-${normalize(capability)}`}
																	className="text-sm cursor-pointer"
																>
																	{capability}
																</Label>
															</div>
														))}
													</div>
												</div>

												<Separator />

												{/* Price range filter */}
												<div className="space-y-1.5">
													<Label className="text-sm font-medium">
														Input price per 1M tokens
													</Label>
													<div className="space-y-1.5">
														{[
															{ value: "all", label: "All models" },
															{ value: "free", label: "Free models" },
															{ value: "low", label: "Low (up to $1)" },
															{
																value: "medium",
																label: "Medium (over $1 to $10)",
															},
															{
																value: "high",
																label: "High (over $10)",
															},
														].map((option) => (
															<div
																key={option.value}
																className="flex items-center space-x-2"
															>
																<Checkbox
																	id={`price-${option.value}`}
																	checked={filters.priceRange === option.value}
																	onCheckedChange={() =>
																		updateFilter(
																			"priceRange",
																			option.value as FilterState["priceRange"],
																		)
																	}
																/>
																<Label
																	htmlFor={`price-${option.value}`}
																	className="text-sm cursor-pointer"
																>
																	{option.label}
																</Label>
															</div>
														))}
													</div>
												</div>

												<Separator />

												{/* Stability filter */}
												<div className="flex items-center justify-between">
													<Label
														htmlFor="hide-unstable"
														className="text-sm cursor-pointer font-medium"
													>
														Hide unstable/experimental
													</Label>
													<Switch
														id="hide-unstable"
														checked={filters.hideUnstable}
														onCheckedChange={(checked) =>
															updateFilter("hideUnstable", checked)
														}
													/>
												</div>
											</div>
										</PopoverContent>
									</Popover>
								</div>
								<div>
									<div className="flex items-center justify-between gap-1 px-3 py-1 text-xs text-muted-foreground">
										<span role="status">
											{filteredEntries.length}{" "}
											{filteredEntries.length === 1 ? "match" : "matches"}
										</span>
										{previewEntry && (
											<div className="flex min-w-0 items-center">
												<Button
													variant="ghost"
													size="sm"
													aria-label={`${isFavorite(previewValue) ? "Remove from" : "Add to"} favorites: ${previewValue}`}
													aria-pressed={isFavorite(previewValue)}
													className="h-7 px-2 text-xs"
													onClick={() => toggleFavorite(previewValue)}
												>
													<Star
														className={cn(
															"size-4",
															isFavorite(previewValue) &&
																"fill-yellow-400 text-yellow-400",
														)}
													/>
													Favorite
												</Button>
												<Button
													variant="ghost"
													size="sm"
													aria-label={`Model details: ${previewValue}`}
													className="h-7 px-2 text-xs md:hidden"
													onClick={() => {
														setSelectedDetails(previewEntry);
														setDetailsOpen(true);
													}}
												>
													<Info className="size-4" />
													Details
												</Button>
											</div>
										)}
									</div>
									{filteredEntries.length === 0 ? (
										<div className="py-6 text-center text-sm">
											<div id={listId} role="listbox" aria-label="Models" />
											No models found.
											{hasActiveFilters && (
												<Button
													variant="link"
													size="sm"
													onClick={clearFilters}
													className="mt-2 block mx-auto"
												>
													Clear filters to see all models
												</Button>
											)}
										</div>
									) : (
										<div className="h-[300px] sm:h-[400px]">
											<List
												listRef={listRef}
												role="listbox"
												id={listId}
												aria-label="Models"
												style={{ height: "100%", width: "100%" }}
												rowComponent={ModelEntryRowComponent}
												rowCount={filteredEntries.length}
												rowHeight={ROW_HEIGHT}
												rowProps={rowProps}
												overscanCount={8}
											/>
										</div>
									)}
								</div>
							</div>
						</div>
						{/* Desktop preview panel */}
						<div className="hidden md:block w-[360px] border-l border-border bg-muted/40">
							<div className="p-4 space-y-3 h-full overflow-y-auto">
								{previewEntry ? (
									<>
										<div className="flex items-center gap-3">
											{(() => {
												if (!previewEntry.provider) {
													return (
														<div className="p-2 rounded-lg bg-primary/10">
															<Sparkles className="h-5 w-5 text-primary" />
														</div>
													);
												}
												const ProviderIcon = getProviderIcon(
													previewEntry.provider.id,
												);
												return ProviderIcon ? (
													<div
														className="p-2 rounded-lg"
														style={{
															backgroundColor: `${previewEntry.provider?.color}15`,
														}}
													>
														<ProviderIcon className="h-5 w-5 dark:text-white" />
													</div>
												) : null;
											})()}
											<div className="flex-1 min-w-0">
												<div className="font-semibold text-sm truncate">
													{previewEntry.model.name}
												</div>
												<div className="text-xs text-muted-foreground truncate">
													{previewEntry.provider?.name ??
														"Auto-select provider"}
													{previewEntry.mapping?.region && (
														<span className="ml-1">
															({previewEntry.mapping.region})
														</span>
													)}
												</div>
												<div className="text-xs text-muted-foreground truncate">
													{previewEntry.model.releasedAt &&
														`Released ${previewEntry.model.releasedAt.slice(0, 10)}`}
												</div>
											</div>
										</div>

										<ModelDiscountBadge
											mappings={
												previewEntry.mapping
													? [previewEntry.mapping]
													: previewEntry.model.mappings
											}
											exact={!!previewEntry.mapping}
										/>
										{!previewEntry.provider ? (
											<>
												<p className="text-xs text-muted-foreground leading-relaxed">
													{routingDescription}
												</p>

												{(() => {
													const aggregate = getCanonicalAggregateInfo(
														previewEntry.model,
													);

													const isVideo =
														mode === "video" ||
														!!previewEntry.model.output?.includes("video");
													const minPerSec = isVideo
														? perSecondPriceLabel(
																previewEntry.model.mappings,
																getMinPerSecondPrice,
																Math.min,
															)
														: null;
													const maxPerSec = isVideo
														? perSecondPriceLabel(
																previewEntry.model.mappings,
																getMaxPerSecondPrice,
																Math.max,
															)
														: null;

													const hasPricingOrLimits = isVideo
														? minPerSec !== null
														: aggregate.minInputPrice !== undefined ||
															aggregate.minOutputPrice !== undefined ||
															aggregate.maxContextSize !== undefined ||
															aggregate.maxOutput !== undefined;

													const hasImagePricing =
														!isVideo &&
														((aggregate.minRequestPrice !== undefined &&
															aggregate.minRequestPrice > 0) ||
															aggregate.minImageInputPrice !== undefined ||
															aggregate.minImageOutputPrice !== undefined ||
															aggregate.minPerImagePrice !== undefined);

													const imageEstimate =
														mode === "image"
															? getMinImageCostEstimate(
																	previewEntry.model.mappings,
																)
															: null;

													const hasCapabilities =
														aggregate.capabilities.length > 0;

													if (
														!hasPricingOrLimits &&
														!hasImagePricing &&
														!hasCapabilities &&
														!imageEstimate
													) {
														return null;
													}

													return (
														<div className="space-y-3 pt-3 border-t border-dashed">
															{imageEstimate && (
																<ImageEstimateCard estimate={imageEstimate} />
															)}
															{hasPricingOrLimits &&
																(isVideo ? (
																	<div className="space-y-2">
																		<h5 className="font-medium text-xs">
																			Video Pricing{" "}
																			<span className="text-[11px] font-normal text-muted-foreground">
																				(per second)
																			</span>
																		</h5>
																		<div className="grid grid-cols-2 gap-3">
																			<div className="space-y-1">
																				<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																					From
																				</span>
																				<p className="text-xs font-mono">
																					{minPerSec ?? "Unknown"}
																				</p>
																			</div>
																			<div className="space-y-1">
																				<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																					Up to
																				</span>
																				<p className="text-xs font-mono">
																					{maxPerSec ?? "Unknown"}
																				</p>
																			</div>
																		</div>
																		{mode === "chat" && (
																			<div className="flex items-start gap-1.5 rounded-md bg-muted/50 px-2.5 py-2 text-xs text-muted-foreground">
																				<Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
																				<span>
																					Selecting this model will open Video
																					Studio.
																				</span>
																			</div>
																		)}
																	</div>
																) : (
																	<div className="space-y-2">
																		<h5 className="font-medium text-xs">
																			Pricing &amp; Limits{" "}
																			<span className="text-[11px] font-normal text-muted-foreground">
																				(starts at)
																			</span>
																		</h5>
																		<div className="grid grid-cols-2 gap-3">
																			{(!previewIsImageGen ||
																				previewExpandTokens) && (
																				<>
																					<div className="space-y-1">
																						<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																							Input
																						</span>
																						<p className="text-xs font-mono">
																							{aggregate.minInputPrice !==
																							undefined
																								? formatPrice(
																										aggregate.minInputPrice,
																									)
																								: "Unknown"}
																						</p>
																					</div>
																					<div className="space-y-1">
																						<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																							Output
																						</span>
																						<p className="text-xs font-mono">
																							{aggregate.minOutputPrice !==
																							undefined
																								? formatPrice(
																										aggregate.minOutputPrice,
																									)
																								: "Unknown"}
																						</p>
																					</div>
																				</>
																			)}
																			<div className="space-y-1">
																				<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																					Context
																				</span>
																				<p className="text-xs font-mono">
																					{formatContextSize(
																						aggregate.maxContextSize,
																					)}
																				</p>
																			</div>
																			<div className="space-y-1">
																				<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																					Max Output
																				</span>
																				<p className="text-xs font-mono">
																					{formatContextSize(
																						aggregate.maxOutput,
																					)}
																				</p>
																			</div>
																		</div>
																		{previewIsImageGen && (
																			<button
																				type="button"
																				className="text-[11px] text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
																				onClick={() =>
																					setPreviewExpandTokens((v) => !v)
																				}
																			>
																				{previewExpandTokens
																					? "Hide token pricing"
																					: "Expand details"}
																			</button>
																		)}
																	</div>
																))}

															{hasImagePricing && (
																<div className="pt-2">
																	<div className="grid grid-cols-2 gap-3">
																		{aggregate.minPerImagePrice !==
																			undefined && (
																			<div className="space-y-1">
																				<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																					Per Image
																				</span>
																				<p className="text-xs font-mono">
																					$
																					{parseFloat(
																						aggregate.minPerImagePrice.toFixed(
																							4,
																						),
																					)}
																					/image
																				</p>
																			</div>
																		)}
																		{aggregate.minRequestPrice !== undefined &&
																			aggregate.minRequestPrice > 0 && (
																				<div className="space-y-1">
																					<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																						Per Request
																					</span>
																					<p className="text-xs font-mono">
																						$
																						{aggregate.minRequestPrice.toFixed(
																							3,
																						)}
																						/req
																					</p>
																				</div>
																			)}
																		{aggregate.minImageInputPrice !==
																			undefined && (
																			<div className="space-y-1">
																				<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																					Image Input
																				</span>
																				<p className="text-xs font-mono">
																					{formatPrice(
																						aggregate.minImageInputPrice,
																					)}
																				</p>
																			</div>
																		)}
																		{aggregate.minImageOutputPrice !==
																			undefined && (
																			<div className="space-y-1">
																				<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																					Image Output
																				</span>
																				<p className="text-xs font-mono">
																					{formatPrice(
																						aggregate.minImageOutputPrice,
																					)}
																				</p>
																			</div>
																		)}
																	</div>
																</div>
															)}

															{hasCapabilities &&
																previewEntry.model.id !== "auto" && (
																	<div className="space-y-1">
																		<h5 className="font-medium text-xs">
																			Capabilities
																		</h5>
																		<div className="flex flex-wrap gap-1">
																			{aggregate.capabilities.map(
																				(capability) => {
																					const { Icon } =
																						getCapabilityIconConfig(capability);
																					return (
																						<Badge
																							key={capability}
																							variant="secondary"
																							className="text-[10px] px-1.5 py-0.5 flex items-center gap-1"
																						>
																							{Icon && <Icon size={12} />}
																							{capability}
																						</Badge>
																					);
																				},
																			)}
																		</div>
																	</div>
																)}
														</div>
													);
												})()}
											</>
										) : (
											<>
												{previewEntry.provider?.description && (
													<p className="text-xs text-muted-foreground leading-relaxed">
														{previewEntry.provider.description}
													</p>
												)}

												<div className="space-y-2">
													<h5 className="font-medium text-xs">
														{mode === "video" ||
														previewEntry.model.output?.includes("video")
															? "Video Pricing"
															: "Pricing & Limits"}
													</h5>
													{mode === "video" ||
													previewEntry.model.output?.includes("video") ? (
														<>
															<div className="grid grid-cols-1 gap-3">
																<div className="space-y-1">
																	<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																		Per Second
																	</span>
																	<p className="text-xs font-mono">
																		{previewEntry.mapping?.perSecondPrice
																			? formatPerSecondPrice(
																					previewEntry.mapping.perSecondPrice,
																					previewEntry.mapping.discount,
																				)
																			: "Unknown"}
																	</p>
																</div>
															</div>
															{mode === "chat" && (
																<div className="flex items-start gap-1.5 rounded-md bg-muted/50 px-2.5 py-2 text-xs text-muted-foreground">
																	<Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
																	<span>
																		Selecting this model will open Video Studio.
																	</span>
																</div>
															)}
														</>
													) : (
														<>
															<div className="grid grid-cols-2 gap-3">
																{(!previewIsImageGen ||
																	previewExpandTokens) && (
																	<>
																		<div className="space-y-1">
																			<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																				{mode === "realtime"
																					? "Text In"
																					: "Input"}
																			</span>
																			<p className="text-xs font-mono">
																				<PriceValue
																					mapping={previewEntry.mapping}
																					field="input"
																				/>
																			</p>
																		</div>
																		<div className="space-y-1">
																			<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																				Output
																			</span>
																			<p className="text-xs font-mono">
																				<PriceValue
																					mapping={previewEntry.mapping}
																					field="output"
																				/>
																			</p>
																		</div>
																	</>
																)}
																{mode === "realtime" && (
																	<>
																		<MappingPriceCell
																			label="Audio In"
																			mapping={previewEntry.mapping}
																			field="inputAudio"
																		/>
																		<MappingPriceCell
																			label="Audio Out"
																			mapping={previewEntry.mapping}
																			field="outputAudio"
																		/>
																	</>
																)}
																{mode === "decisions" && (
																	<div className="col-span-2 flex items-start gap-1.5 rounded-md bg-muted/50 px-2.5 py-2 text-xs text-muted-foreground">
																		<Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
																		<span>
																			Billed on input tokens only: the input
																			plus every question. No output charge.
																		</span>
																	</div>
																)}
																<div className="space-y-1">
																	<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																		Context
																	</span>
																	<p className="text-xs font-mono">
																		{formatContextSize(
																			previewEntry.mapping?.contextSize,
																		)}
																	</p>
																</div>
																<div className="space-y-1">
																	<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																		Max Output
																	</span>
																	<p className="text-xs font-mono">
																		{formatContextSize(
																			previewEntry.mapping?.maxOutput,
																		)}
																	</p>
																</div>
															</div>
															{previewIsImageGen && (
																<button
																	type="button"
																	className="text-[11px] text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
																	onClick={() =>
																		setPreviewExpandTokens((v) => !v)
																	}
																>
																	{previewExpandTokens
																		? "Hide token pricing"
																		: "Expand details"}
																</button>
															)}
														</>
													)}
													{previewEntry.mapping?.cachedInputPrice &&
														(!previewIsImageGen || previewExpandTokens) && (
															<div className="pt-2 border-t border-dashed">
																<div className="space-y-1">
																	<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																		Cached Input
																	</span>
																	<p className="text-xs font-mono text-green-600 dark:text-green-400">
																		<PriceValue
																			mapping={previewEntry.mapping}
																			field="cachedInput"
																		/>
																	</p>
																</div>
															</div>
														)}
													{mode === "image" &&
														(() => {
															const est = estimateImageCost(
																previewEntry.mapping,
															);
															if (!est) {
																return null;
															}
															return (
																<div className="pt-2 mt-2 rounded-md border border-primary/30 bg-primary/5 p-2.5">
																	<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																		Est. per Image
																	</span>
																	<p className="text-sm font-mono font-semibold text-primary">
																		~{formatImageCost(est.discounted)}
																	</p>
																	<p className="text-[10px] text-muted-foreground">
																		Typical 1024×1024 output
																	</p>
																</div>
															);
														})()}
													{/* Image Generation Pricing */}
													{hasMappingImagePricing(previewEntry.mapping) && (
														<div className="pt-2">
															<div className="grid grid-cols-2 gap-3">
																{previewEntry.mapping?.perImagePrice &&
																	Object.keys(
																		previewEntry.mapping.perImagePrice,
																	).length > 0 && (
																		<div className="space-y-1">
																			<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																				Per Image
																			</span>
																			<p className="text-xs font-mono">
																				{(() => {
																					const range =
																						formatPerImagePriceRange(
																							previewEntry.mapping
																								.perImagePrice,
																							previewEntry.mapping.discount,
																						);
																					return range
																						? `${range}/image`
																						: "Unknown";
																				})()}
																			</p>
																		</div>
																	)}
																{previewEntry.mapping?.requestPrice &&
																	parseFloat(
																		previewEntry.mapping.requestPrice,
																	) > 0 && (
																		<div className="space-y-1">
																			<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																				Per Request
																			</span>
																			<p className="text-xs font-mono">
																				<PriceValue
																					mapping={previewEntry.mapping}
																					field="request"
																				/>
																			</p>
																		</div>
																	)}
																{(previewEntry.mapping?.imageInputPrice ??
																	null) !== null && (
																	<div className="space-y-1">
																		<span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
																			Image Input
																		</span>
																		<p className="text-xs font-mono">
																			<PriceValue
																				mapping={previewEntry.mapping}
																				field="imageInput"
																			/>
																		</p>
																	</div>
																)}
															</div>
														</div>
													)}
												</div>

												{(() => {
													const caps = getMappingCapabilities(
														previewEntry.mapping,
														previewEntry.model,
													);
													return caps.length > 0 ? (
														<div className="space-y-1">
															<h5 className="font-medium text-xs">
																Capabilities
															</h5>
															<div className="flex flex-wrap gap-1">
																{caps.map((capability) => {
																	const { Icon } =
																		getCapabilityIconConfig(capability);
																	return (
																		<Badge
																			key={capability}
																			variant="secondary"
																			className="text-[10px] px-1.5 py-0.5 flex items-center gap-1"
																		>
																			{Icon && <Icon size={12} />}
																			{capability}
																		</Badge>
																	);
																})}
															</div>
														</div>
													) : null;
												})()}
												{(() => {
													if (!previewEntry.mapping) {
														return null;
													}
													const regions = previewEntry.model.mappings
														.filter(
															(m) =>
																m.providerId ===
																	previewEntry.mapping!.providerId && m.region,
														)
														.map((m) => m.region as string);
													return regions.length > 0 ? (
														<div className="space-y-1">
															<h5 className="font-medium text-xs">
																Available Regions
															</h5>
															<div className="flex flex-wrap gap-1">
																{regions.map((r) => (
																	<Badge
																		key={r}
																		variant="secondary"
																		className="text-[10px] px-1.5 py-0.5"
																	>
																		{r}
																	</Badge>
																))}
															</div>
														</div>
													) : null;
												})()}
											</>
										)}
									</>
								) : (
									<p className="text-xs text-muted-foreground">
										Hover a model to see details.
									</p>
								)}
							</div>
						</div>
					</div>
				</PopoverContent>
			</Popover>

			{/* Model Details Dialog */}
			<Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
				<DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
					{selectedDetails && (
						<>
							<DialogHeader>
								<DialogTitle className="flex items-center gap-3">
									{(() => {
										if (!selectedDetails.provider) {
											return (
												<div className="p-2 rounded-lg bg-primary/10">
													<Sparkles className="h-6 w-6 text-primary" />
												</div>
											);
										}
										const ProviderIcon = getProviderIcon(
											selectedDetails.provider.id,
										);
										return ProviderIcon ? (
											<div
												className="p-2 rounded-lg"
												style={{
													backgroundColor: `${selectedDetails.provider?.color}15`,
												}}
											>
												<ProviderIcon className="h-6 w-6 dark:text-white" />
											</div>
										) : null;
									})()}
									<div className="flex-1">
										<div className="font-semibold text-base">
											{selectedDetails.model.name}
										</div>
										<div className="text-sm text-muted-foreground font-normal">
											{selectedDetails.provider?.name ?? "Auto-select provider"}
											{selectedDetails.mapping?.region && (
												<span className="ml-1">
													({selectedDetails.mapping.region})
												</span>
											)}
										</div>
										<div className="text-xs text-muted-foreground font-normal capitalize">
											{selectedDetails.model.family} family
										</div>
									</div>
									{selectedDetails.provider?.website && (
										<Button variant="ghost" size="sm" asChild>
											<a
												href={selectedDetails.provider.website}
												target="_blank"
												rel="noopener noreferrer"
												className="h-8 w-8 p-0"
											>
												<ExternalLink className="h-3 w-3" />
											</a>
										</Button>
									)}
								</DialogTitle>
							</DialogHeader>

							<ModelDiscountBadge
								mappings={
									selectedDetails.mapping
										? [selectedDetails.mapping]
										: selectedDetails.model.mappings
								}
								exact={!!selectedDetails.mapping}
							/>
							<div className="space-y-4">
								{!selectedDetails.provider ? (
									<div className="space-y-4">
										<p className="text-sm text-muted-foreground leading-relaxed">
											{routingDescription}
										</p>

										{(() => {
											const aggregate = getCanonicalAggregateInfo(
												selectedDetails.model,
											);

											const imageEstimate = getMinImageCostEstimate(
												selectedDetails.model.mappings,
											);

											const hasPricingOrLimits =
												aggregate.minInputPrice !== undefined ||
												aggregate.minOutputPrice !== undefined ||
												aggregate.maxContextSize !== undefined ||
												aggregate.maxOutput !== undefined;

											const hasImagePricing =
												(aggregate.minRequestPrice !== undefined &&
													aggregate.minRequestPrice > 0) ||
												aggregate.minImageInputPrice !== undefined ||
												aggregate.minImageOutputPrice !== undefined ||
												aggregate.minPerImagePrice !== undefined;

											const hasCapabilities = aggregate.capabilities.length > 0;

											if (
												!hasPricingOrLimits &&
												!hasImagePricing &&
												!hasCapabilities &&
												!imageEstimate
											) {
												return null;
											}

											return (
												<div className="space-y-4">
													{imageEstimate && (
														<ImageEstimateCard estimate={imageEstimate} />
													)}
													{hasPricingOrLimits && (
														<div className="space-y-3">
															<h5 className="font-medium text-sm">
																Pricing &amp; Limits{" "}
																<span className="text-xs font-normal text-muted-foreground">
																	(starts at)
																</span>
															</h5>
															<div className="grid grid-cols-2 gap-3">
																{(!selectedIsImageGen ||
																	selectedExpandTokens) && (
																	<>
																		<div className="space-y-1">
																			<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																				Input
																			</span>
																			<p className="text-sm font-mono">
																				{aggregate.minInputPrice !== undefined
																					? formatPrice(aggregate.minInputPrice)
																					: "Unknown"}
																			</p>
																		</div>
																		<div className="space-y-1">
																			<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																				Output
																			</span>
																			<p className="text-sm font-mono">
																				{aggregate.minOutputPrice !== undefined
																					? formatPrice(
																							aggregate.minOutputPrice,
																						)
																					: "Unknown"}
																			</p>
																		</div>
																	</>
																)}
																<div className="space-y-1">
																	<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																		Context
																	</span>
																	<p className="text-sm font-mono">
																		{formatContextSize(
																			aggregate.maxContextSize,
																		)}
																	</p>
																</div>
																<div className="space-y-1">
																	<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																		Max Output
																	</span>
																	<p className="text-sm font-mono">
																		{formatContextSize(aggregate.maxOutput)}
																	</p>
																</div>
															</div>
															{selectedIsImageGen && (
																<button
																	type="button"
																	className="text-xs text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
																	onClick={() =>
																		setSelectedExpandTokens((v) => !v)
																	}
																>
																	{selectedExpandTokens
																		? "Hide token pricing"
																		: "Expand details"}
																</button>
															)}
														</div>
													)}

													{hasImagePricing && (
														<div className="pt-2">
															<div className="grid grid-cols-2 gap-3">
																{aggregate.minPerImagePrice !== undefined && (
																	<div className="space-y-1">
																		<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																			Per Image
																		</span>
																		<p className="text-sm font-mono">
																			$
																			{parseFloat(
																				aggregate.minPerImagePrice.toFixed(4),
																			)}
																			/image
																		</p>
																	</div>
																)}
																{aggregate.minRequestPrice !== undefined &&
																	aggregate.minRequestPrice > 0 && (
																		<div className="space-y-1">
																			<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																				Per Request
																			</span>
																			<p className="text-sm font-mono">
																				${aggregate.minRequestPrice.toFixed(3)}
																				/req
																			</p>
																		</div>
																	)}
																{aggregate.minImageInputPrice !== undefined && (
																	<div className="space-y-1">
																		<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																			Image Input
																		</span>
																		<p className="text-sm font-mono">
																			{formatPrice(
																				aggregate.minImageInputPrice,
																			)}
																		</p>
																	</div>
																)}
																{aggregate.minImageOutputPrice !==
																	undefined && (
																	<div className="space-y-1">
																		<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																			Image Output
																		</span>
																		<p className="text-sm font-mono">
																			{formatPrice(
																				aggregate.minImageOutputPrice,
																			)}
																		</p>
																	</div>
																)}
															</div>
														</div>
													)}

													{hasCapabilities && (
														<div className="space-y-2">
															<h5 className="font-medium text-sm">
																Capabilities
															</h5>
															<div className="flex flex-wrap gap-1.5">
																{aggregate.capabilities.map((capability) => (
																	<Badge
																		key={capability}
																		variant="secondary"
																		className="text-xs px-2 py-1"
																	>
																		{capability}
																	</Badge>
																))}
															</div>
														</div>
													)}
												</div>
											);
										})()}
									</div>
								) : (
									<>
										{selectedDetails.provider?.description && (
											<>
												<p className="text-sm text-muted-foreground leading-relaxed">
													{selectedDetails.provider.description}
												</p>
												<Separator />
											</>
										)}

										{(() => {
											const imageEstimate = selectedDetails.mapping
												? estimateImageCost(selectedDetails.mapping)
												: null;
											return imageEstimate ? (
												<ImageEstimateCard estimate={imageEstimate} />
											) : null;
										})()}

										<div className="space-y-3">
											<h5 className="font-medium text-sm">Pricing & Limits</h5>
											<div className="grid grid-cols-2 gap-3">
												{(!selectedIsImageGen || selectedExpandTokens) && (
													<>
														<div className="space-y-1">
															<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																Input
															</span>
															<p className="text-sm font-mono">
																<PriceValue
																	mapping={selectedDetails.mapping}
																	field="input"
																/>
															</p>
														</div>
														<div className="space-y-1">
															<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																Output
															</span>
															<p className="text-sm font-mono">
																<PriceValue
																	mapping={selectedDetails.mapping}
																	field="output"
																/>
															</p>
														</div>
													</>
												)}
												<div className="space-y-1">
													<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
														Context
													</span>
													<p className="text-sm font-mono">
														{formatContextSize(
															selectedDetails.mapping?.contextSize,
														)}
													</p>
												</div>
												<div className="space-y-1">
													<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
														Max Output
													</span>
													<p className="text-sm font-mono">
														{formatContextSize(
															selectedDetails.mapping?.maxOutput,
														)}
													</p>
												</div>
											</div>
											{selectedIsImageGen && (
												<button
													type="button"
													className="text-xs text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
													onClick={() => setSelectedExpandTokens((v) => !v)}
												>
													{selectedExpandTokens
														? "Hide token pricing"
														: "Expand details"}
												</button>
											)}
											{selectedDetails.mapping?.cachedInputPrice &&
												(!selectedIsImageGen || selectedExpandTokens) && (
													<div className="pt-2 border-t border-dashed">
														<div className="space-y-1">
															<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																Cached Input
															</span>
															<p className="text-sm font-mono text-green-600 dark:text-green-400">
																<PriceValue
																	mapping={selectedDetails.mapping}
																	field="cachedInput"
																/>
															</p>
														</div>
													</div>
												)}
											{/* Image Generation Pricing */}
											{hasMappingImagePricing(selectedDetails.mapping) && (
												<div className="pt-2 border-t border-dashed">
													<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide block mb-2">
														Image Pricing
													</span>
													<div className="grid grid-cols-2 gap-3">
														{selectedDetails.mapping?.perImagePrice &&
															Object.keys(selectedDetails.mapping.perImagePrice)
																.length > 0 && (
																<div className="space-y-1">
																	<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																		Per Image
																	</span>
																	<p className="text-sm font-mono">
																		{(() => {
																			const range = formatPerImagePriceRange(
																				selectedDetails.mapping.perImagePrice,
																				selectedDetails.mapping.discount,
																			);
																			return range
																				? `${range}/image`
																				: "Unknown";
																		})()}
																	</p>
																</div>
															)}
														{selectedDetails.mapping?.requestPrice &&
															parseFloat(selectedDetails.mapping.requestPrice) >
																0 && (
																<div className="space-y-1">
																	<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																		Per Request
																	</span>
																	<p className="text-sm font-mono">
																		<PriceValue
																			mapping={selectedDetails.mapping}
																			field="request"
																		/>
																	</p>
																</div>
															)}
														{(selectedDetails.mapping?.imageInputPrice ??
															null) !== null && (
															<div className="space-y-1">
																<span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
																	Image Input
																</span>
																<p className="text-sm font-mono">
																	<PriceValue
																		mapping={selectedDetails.mapping}
																		field="imageInput"
																	/>
																</p>
															</div>
														)}
													</div>
												</div>
											)}
										</div>

										<Separator />

										{(() => {
											const caps = getMappingCapabilities(
												selectedDetails.mapping,
												selectedDetails.model,
											);
											return caps.length > 0 ? (
												<div className="space-y-2">
													<h5 className="font-medium text-sm">Capabilities</h5>
													<div className="flex flex-wrap gap-1.5">
														{caps.map((capability) => {
															const { Icon } =
																getCapabilityIconConfig(capability);
															return (
																<Badge
																	key={capability}
																	variant="secondary"
																	className="text-xs px-2 py-1 flex items-center gap-1.5"
																>
																	{Icon && <Icon size={14} />}
																	{capability}
																</Badge>
															);
														})}
													</div>
												</div>
											) : null;
										})()}
										{(() => {
											if (!selectedDetails.mapping) {
												return null;
											}
											const regions = selectedDetails.model.mappings
												.filter(
													(m) =>
														m.providerId ===
															selectedDetails.mapping!.providerId && m.region,
												)
												.map((m) => m.region as string);
											return regions.length > 0 ? (
												<div className="space-y-2">
													<h5 className="font-medium text-sm">
														Available Regions
													</h5>
													<div className="flex flex-wrap gap-1.5">
														{regions.map((r) => (
															<Badge
																key={r}
																variant="secondary"
																className="text-xs px-2 py-1"
															>
																{r}
															</Badge>
														))}
													</div>
												</div>
											) : null;
										})()}
									</>
								)}
							</div>
						</>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}
