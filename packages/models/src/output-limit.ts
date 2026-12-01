import { models, type ProviderModelMapping } from "./models.js";
import { expandAllProviderRegions } from "./region-helpers.js";

type OutputLimitedMapping = Pick<
	ProviderModelMapping,
	"maxOutput" | "contextSize" | "deactivatedAt"
>;

type ModelLevelMapping = OutputLimitedMapping &
	Partial<Pick<ProviderModelMapping, "regions">>;

function isActive(mapping: OutputLimitedMapping, now: Date): boolean {
	return !mapping.deactivatedAt || new Date(mapping.deactivatedAt) > now;
}

/**
 * The most a mapping can generate: its declared output cap, never more than
 * its own context window (the prompt shares that window).
 */
export function getEffectiveMaxOutput(
	mapping: Pick<ProviderModelMapping, "maxOutput" | "contextSize">,
): number | undefined {
	if (mapping.maxOutput === undefined) {
		return undefined;
	}
	return mapping.contextSize === undefined
		? mapping.maxOutput
		: Math.min(mapping.maxOutput, mapping.contextSize);
}

function largestMaxOutput(
	mappings: readonly OutputLimitedMapping[],
	now: Date,
): number | undefined {
	let largest: number | undefined;
	for (const mapping of mappings) {
		const limit = isActive(mapping, now)
			? getEffectiveMaxOutput(mapping)
			: undefined;
		if (limit !== undefined && limit > (largest ?? 0)) {
			largest = limit;
		}
	}
	return largest;
}

/**
 * The model's reference output cap: the largest among its active catalogue
 * deployments, or undefined for models outside the catalogue or without any
 * declared cap. Airside listings are self-reported, so they never raise it.
 */
export function getReferenceMaxOutput(
	modelId: string,
	now: Date = new Date(),
): number | undefined {
	const catalogueModel = models.find(
		(model) =>
			model.id === modelId ||
			("aliases" in model &&
				(model.aliases as readonly string[] | undefined)?.includes(modelId)),
	);
	if (!catalogueModel) {
		return undefined;
	}
	return largestMaxOutput(
		expandAllProviderRegions(
			catalogueModel.providers as ProviderModelMapping[],
		),
		now,
	);
}

/**
 * The output cap a self-reported listing is routed and advertised with. A
 * listing cannot generate more than its own window, nor more than the model
 * generates on any catalogue deployment: a cap equal to the whole window
 * invites clients to send `max_tokens = window - prompt estimate`, which
 * overflows the window whenever the estimate is low. A listing that declares
 * no cap gets the reference one, so `max_tokens` above it is not routed there.
 */
export function boundListedMaxOutput(
	modelId: string,
	listing: Pick<ProviderModelMapping, "maxOutput" | "contextSize">,
	now: Date = new Date(),
): number | undefined {
	const reference = getReferenceMaxOutput(modelId, now);
	const declared = listing.maxOutput ?? reference;
	if (declared === undefined) {
		return undefined;
	}
	return getEffectiveMaxOutput({
		maxOutput:
			reference === undefined ? declared : Math.min(declared, reference),
		contextSize: listing.contextSize,
	});
}

/**
 * Model-level limits advertised by `/v1/models`: the largest context window
 * and the largest output cap any still-servable mapping offers. Routing only
 * sends a request to mappings whose `maxOutput` covers its `max_tokens`, so a
 * client asking for the advertised maximum is served by the mapping that
 * offers it; the per-provider entries show which mappings are smaller.
 */
export function getModelLevelLimits(
	mappings: readonly ModelLevelMapping[],
	now: Date = new Date(),
): { contextLength: number | undefined; maxOutput: number | undefined } {
	// Regions can override a mapping's window or cap, so every regional
	// deployment counts on its own.
	const expanded = expandAllProviderRegions(mappings as ProviderModelMapping[]);
	const active = expanded.filter((mapping) => isActive(mapping, now));
	// A fully deactivated model listed with include_deactivated keeps the
	// window it was served with; it has no servable output cap.
	const windows = (active.length > 0 ? active : expanded)
		.map((mapping) => mapping.contextSize)
		.filter((size): size is number => size !== undefined && size > 0);
	return {
		contextLength: windows.length > 0 ? Math.max(...windows) : undefined,
		maxOutput: largestMaxOutput(active, now),
	};
}
