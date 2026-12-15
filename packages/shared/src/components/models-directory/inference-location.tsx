import { MapPin, Globe } from "lucide-react";

import { cn } from "@/lib/utils";

import {
	getInferenceLocation,
	getRegionLabel,
	isEuInferenceLocation,
	type InferenceLocation,
} from "@llmgateway/models";

import type { ApiModelProviderMapping } from "./api-types";

/** Region filter values on the models directory (`?region=`). */
export const REGION_FILTERS = ["eu", "us", "apac", "global"] as const;

export type RegionFilter = (typeof REGION_FILTERS)[number];

export const REGION_FILTER_LABELS: Record<RegionFilter, string> = {
	eu: "EU",
	us: "US",
	apac: "APAC",
	global: "Global (no fixed region)",
};

const LOCATION_LABELS: Record<InferenceLocation, string> = {
	eu: "EU",
	uk: "UK",
	ch: "CH",
	us: "US",
	apac: "APAC",
	cn: "CN",
	global: "Global",
};

export function isRegionFilter(value: string | null): value is RegionFilter {
	return REGION_FILTERS.includes(value as RegionFilter);
}

type LocatedMapping = Pick<ApiModelProviderMapping, "providerId" | "region"> &
	Partial<Pick<ApiModelProviderMapping, "inferenceLocation" | "regionLabel">>;

/**
 * Where a mapping runs inference. Surfaces built from the static catalogue
 * carry no API-derived fields, so they fall back to the same lookup the API
 * uses.
 */
export function mappingInferenceLocation(
	mapping: LocatedMapping,
): InferenceLocation {
	return (
		mapping.inferenceLocation ??
		getInferenceLocation(mapping.providerId, mapping.region)
	);
}

export function isEuMapping(mapping: LocatedMapping): boolean {
	return isEuInferenceLocation(mappingInferenceLocation(mapping));
}

export function mappingRegionLabel(
	mapping: LocatedMapping,
): string | undefined {
	return (
		mapping.regionLabel ??
		getRegionLabel(mapping.providerId, mapping.region) ??
		mapping.region ??
		undefined
	);
}

export function inferenceLocationLabel(location: InferenceLocation): string {
	return LOCATION_LABELS[location];
}

/**
 * Small location tag for a deployment. "global" carries no geographic
 * guarantee, so it renders nothing unless `showGlobal` asks for an explicit
 * "Global" tag (for lists that name every region).
 */
export function InferenceLocationBadge({
	location,
	showGlobal = false,
	className,
}: {
	location: InferenceLocation;
	showGlobal?: boolean;
	className?: string;
}) {
	const isGlobal = location === "global";
	if (isGlobal && !showGlobal) {
		return null;
	}
	const Icon = isGlobal ? Globe : MapPin;
	return (
		<span
			className={cn(
				"inline-flex h-4 shrink-0 items-center gap-0.5 rounded border px-1 text-[10px] font-semibold leading-none",
				location === "eu"
					? "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300"
					: "border-border bg-muted/60 text-muted-foreground",
				className,
			)}
			title={
				isGlobal
					? "No fixed location: the provider may run requests in any of its regions"
					: `Runs in ${LOCATION_LABELS[location]}`
			}
		>
			<Icon className="h-2.5 w-2.5" aria-hidden="true" />
			{LOCATION_LABELS[location]}
		</span>
	);
}
/** Reads `?region=`; unknown values fall back to no filter. */
export function parseRegionFilter(value: string | null): RegionFilter | "all" {
	return isRegionFilter(value) ? value : "all";
}
