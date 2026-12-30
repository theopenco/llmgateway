/**
 * What `smart` and dynamic routes know besides the models: the classifier that rates a request, the questions it is
 * asked, and how the prompt caches of providers behave. For `src/smart.blood`, `src/smart_ask.blood`.
 */
import { readFileSync } from "node:fs";

const root = new URL("../../../../", import.meta.url);
const load = async (path) => await import(new URL(path, root).href);

const { models } = await load("packages/models/dist/index.js");
const { RESERVED_CUSTOM_PROVIDER_NAMES } = await load(
	"packages/shared/dist/custom-providers.js",
);
const { DYNAMIC_ROUTE_MAX_HOPS } = await load(
	"packages/shared/dist/dynamic-route.js",
);
const { buildClassifierQuestions, JEV_CLASSIFIER_RUBRIC_VERSION } = await load(
	"apps/gateway/dist/chat/tools/jev-request-classifier.js",
);
const { pickAutoReasoningEffort } = await load(
	"apps/gateway/dist/chat/tools/pick-auto-reasoning-effort.js",
);

const PROVIDER = "typesafe";
const MARK = "~";

/** A constant the compiled gateway keeps to itself. */
function constant(path, name) {
	const source = readFileSync(new URL(path, root), "utf8");
	const found = new RegExp(`const ${name} = (?:"(.+)"|([\\d_]+));`).exec(
		source,
	);
	if (!found) {
		throw new Error(`${path} has no ${name}`);
	}
	return found[1] ?? Number(found[2].replaceAll("_", ""));
}

const CLASSIFIER = "apps/gateway/dist/chat/tools/jev-request-classifier.js";
const CHAT = "apps/gateway/dist/chat/chat.js";
const model = constant(CLASSIFIER, "JEV_CLASSIFIER_MODEL");
const mapping = models
	.find(({ id }) => id === model)
	?.providers.find(({ providerId }) => providerId === PROVIDER);

const candidate = { id: MARK, name: MARK, description: MARK, band: MARK };
const { best_model: bestModel, effort } = buildClassifierQuestions([candidate]);
const { work_change: workChange } = buildClassifierQuestions([], {
	previous: { difficulty: MARK },
});
if (bestModel.criteria[MARK] !== `${MARK} — ${MARK} — ${MARK} price band.`) {
	throw new Error("smart_ask.blood describes candidates in another way");
}
const [before, after] = workChange.instructions.split(`${MARK} difficulty`);

export const smart = {
	provider: PROVIDER,
	model,
	path: constant(CLASSIFIER, "JEV_SYSTEMONE_PATH"),
	timeoutMs: constant(CLASSIFIER, "JEV_CLASSIFIER_TIMEOUT_MS"),
	rubricVersion: JEV_CLASSIFIER_RUBRIC_VERSION,
	inputPrice: mapping?.inputPrice ?? "0",
	requestPrice: mapping?.requestPrice ?? "0",
	mediumEffortMinMaxTokens: constant(
		CHAT,
		"SMART_ROUTING_MEDIUM_EFFORT_MIN_MAX_TOKENS",
	),
	highEffortMinMaxTokens: constant(
		CHAT,
		"SMART_ROUTING_HIGH_EFFORT_MIN_MAX_TOKENS",
	),
	mostHops: DYNAMIC_ROUTE_MAX_HOPS,
	// Names an organization's own provider cannot have.
	reservedNames: RESERVED_CUSTOM_PROVIDER_NAMES,
	questions: {
		always: buildClassifierQuestions([]),
		bestModel: { ...bestModel, criteria: undefined },
		effort,
		workChange: { before, after, criteria: workChange.criteria },
	},
};

/** How long a provider keeps a prompt it has read, and whether another effort loses it. */
export function describeCache(provider) {
	return {
		cacheIdleSeconds: provider.promptCacheMaxIdleSeconds,
		cacheExtendedIdleSeconds: provider.promptCacheExtendedMaxIdleSeconds,
		keepsCacheOnEffortChange:
			provider.reasoningEffortChangePreservesCache || undefined,
	};
}

/** The efforts routing asks a mapping for besides the usual low one. */
export const effortsOf = (modelId, { reasoningEfforts }) => ({
	medium: pickAutoReasoningEffort(modelId, reasoningEfforts, "medium"),
	high: pickAutoReasoningEffort(modelId, reasoningEfforts, "high"),
});
