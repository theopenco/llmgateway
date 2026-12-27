/** What the content filter asks the classifiers outside the gateway (`src/safety_openai.blood`, `src/safety_jev.blood`). */
const tool = async (name) =>
	await import(
		new URL(`../../../gateway/dist/chat/tools/${name}.js`, import.meta.url).href
	);
const { checkOpenAIContentFilter } = await tool("openai-content-filter");
const { buildJevModerationQuestions, checkJevContentFilter } =
	await tool("jev-content-filter");

// With nothing to read they ask nobody and only name the model they would have asked.
const nobody = {
	requestId: "",
	organizationId: "",
	projectId: "",
	apiKeyId: "",
};
const { model: openAiModel } = await checkOpenAIContentFilter([], nobody);
const { model: jevModel } = await checkJevContentFilter([], nobody);

export const moderation = {
	openAiModel,
	jevModel,
	jevQuestions: buildJevModerationQuestions(),
};
