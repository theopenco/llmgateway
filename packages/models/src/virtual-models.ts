import { modelIdProblem } from "./model-id.js";
import { models, type ModelDefinition } from "./models.js";

/** Every catalogue alias of `modelId`, virtual or not. */
export function getModelAliases(modelId: string): string[] {
	return [
		...((models as ModelDefinition[]).find((model) => model.id === modelId)
			?.aliases ?? []),
	];
}

/**
 * Every ref a deny list must match for `modelId`: the id, its aliases, and,
 * when `modelId` is itself an alias (e.g. an Airside listing named after
 * one), the catalogue model it names and that model's aliases.
 */
export function getModelDenyRefs(modelId: string): string[] {
	const catalogue = models as ModelDefinition[];
	const canonical =
		catalogue.find((model) => model.id === modelId) ??
		catalogue.find((model) => model.aliases?.includes(modelId));
	return Array.from(
		new Set([
			modelId,
			...(canonical ? [canonical.id, ...(canonical.aliases ?? [])] : []),
		]),
	);
}

/**
 * The alias `modelInput` (bare, `provider/alias` or `provider/alias:region`)
 * named, when it resolved to catalogue model `modelId`.
 */
export function getRequestedModelAlias(
	modelInput: string | undefined,
	modelId: string,
): string | undefined {
	if (!modelInput) {
		return undefined;
	}
	const slash = modelInput.indexOf("/");
	let name = slash === -1 ? modelInput : modelInput.slice(slash + 1);
	const colon = name.lastIndexOf(":");
	if (slash !== -1 && colon !== -1) {
		name = name.slice(0, colon);
	}
	return name !== modelId && getModelAliases(modelId).includes(name)
		? name
		: undefined;
}

/**
 * Human-readable name for virtual alias `alias`: the name of the longest
 * catalogue model id it extends plus the remaining parts title-cased
 * ("deepseek-v4.1-flash-latest" → "DeepSeek V4.1 Flash Latest"), else the
 * whole alias title-cased ("jev-preview" → "Jev Preview").
 */
export function getVirtualAliasName(alias: string): string {
	const parts = alias.split("-").filter(Boolean);
	const titleCase = (words: string[]) =>
		words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
	for (let length = parts.length - 1; length > 0; length--) {
		const prefix = parts.slice(0, length).join("-");
		const base = (models as ModelDefinition[]).find(
			(model) => model.id === prefix,
		);
		if (base?.name) {
			return `${base.name} ${titleCase(parts.slice(length))}`;
		}
	}
	return titleCase(parts);
}

export function getVirtualModelTarget(id: string): ModelDefinition | undefined {
	return (models as ModelDefinition[]).find(
		(model) => model.aliasesAreVirtual && model.aliases?.includes(id),
	);
}

/**
 * Why `id` cannot name an Airside listing: not a catalogue-style id, or a
 * virtual alias, which only the catalogue may point at a model.
 */
export function listingModelIdProblem(id: string): string | null {
	const target = getVirtualModelTarget(id);
	if (target) {
		return `"${id}" is a virtual alias and cannot be listed. Did you mean "${target.id}"?`;
	}
	return modelIdProblem(id);
}

/**
 * Presentation rows inherit the current cut; routing and billing keep its ID.
 * `nameAlias` names the alias rows (default: the alias itself).
 */
export function expandVirtualModels<
	T extends { id: string; name?: string | null; source?: "catalog" | "custom" },
>(
	catalogue: T[],
	nameAlias: (alias: string) => string = (alias) => alias,
): (T & { virtualModelTarget?: string })[] {
	const ids = new Set(catalogue.map((model) => model.id));
	return catalogue.flatMap((model) => {
		const definition = (models as ModelDefinition[]).find(
			(cut) => cut.id === model.id,
		);
		if (model.source === "custom" || !definition?.aliasesAreVirtual) {
			return [model];
		}
		return [
			model,
			...(definition.aliases ?? [])
				.filter((alias) => !ids.has(alias))
				.map((alias) => {
					ids.add(alias);
					return {
						...model,
						id: alias,
						name: nameAlias(alias),
						aliases: [],
						virtualModelTarget: model.id,
					};
				}),
		];
	});
}
