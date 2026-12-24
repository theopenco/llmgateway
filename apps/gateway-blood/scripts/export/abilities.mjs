/**
 * What `src/refuse.blood` has to know about a mapping to refuse what it cannot do, beyond the flags the
 * catalogue carries anyway. TypeScript is asked about a model with this mapping alone.
 */
const { validateModelCapabilities } = await import(
	new URL(
		"../../../gateway/dist/chat/tools/validate-model-capabilities.js",
		import.meta.url,
	).href
);

/** `ReasoningMode`, a type and therefore not in the compiled packages. */
const REASONING_MODES = ["standard", "pro"];

/** Fails for a model that writes neither text nor images, which chat completions refuse as a whole. */
function takes(model, mapping, asked) {
	try {
		validateModelCapabilities(
			{ ...model, providers: [mapping] },
			model.id,
			mapping.providerId,
			asked,
		);
		return true;
	} catch {
		return false;
	}
}

export function describe(model, mapping) {
	return {
		verbosity: takes(model, mapping, { verbosity: "low" }),
		reasoningBudget: takes(model, mapping, { reasoning_max_tokens: 1024 }),
		reasoningModes: REASONING_MODES.filter((mode) =>
			takes(model, mapping, { reasoning_mode: mode }),
		),
		// chat.ts looks this up itself, once it has chosen the mapping.
		effort: mapping.supportedParameters?.includes("effort") ?? false,
	};
}
