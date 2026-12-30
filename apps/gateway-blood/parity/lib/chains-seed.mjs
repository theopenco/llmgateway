// Tenants for chains of models and for managed prompts.

const say = (content, role = "user") => ({ role, content });

/** Each version is numbered from one; `labels` point at them. */
const PROMPTS = [
	{
		name: "greeting",
		versions: [
			{
				model: "gpt-4o-mini",
				messages: [
					say("You greet {{name}}, politely.", "system"),
					say("Greet {{ name }} {{n}} times."),
				],
				parameters: { temperature: 0.2, max_tokens: 100 },
			},
			{ messages: [say("Draft about {{topic}}.")] },
			{ model: "gpt-4o", messages: [say("Say hi.")] },
		],
		labels: { production: 1, staging: 2 },
	},
	{
		name: "plain",
		versions: [
			{
				model: "openai/gpt-4o-mini",
				messages: [say("Be brief.", "system")],
				parameters: { presence_penalty: 0.1, top_p: 0.5 },
			},
		],
		labels: { production: 1 },
	},
	{
		name: "thinking",
		versions: [
			{
				messages: [say("Think.")],
				parameters: { reasoning_effort: "low" },
			},
		],
		labels: { production: 1 },
	},
	{
		name: "bare",
		versions: [{ messages: [say("Say “hi” 🚀.")] }],
		labels: { production: 1 },
	},
	{
		name: "wrong",
		versions: [
			{
				model: "no-such-model",
				messages: [say("Hi")],
				parameters: { temperature: "hot" },
			},
			{ model: "no-such-model", messages: [say("Hi")] },
			{ model: "gpt-4o-mini", messages: [] },
		],
		labels: { production: 1 },
	},
	{
		// What it names stands for nothing then.
		name: "another",
		versions: [{ model: "@prompt/plain", messages: [say("Hi")] }],
		labels: { production: 1 },
	},
	{ name: "unlabelled", versions: [{ messages: [say("Hi")] }] },
	{ name: "empty", versions: [] },
];

export const CHAIN_TENANTS = {
	prompts: { prompts: PROMPTS },
	prompts_expired: {
		prompts: PROMPTS,
		key: { expires_at: "2026-02-01 00:00:00" },
	},
	prompts_off: { prompts: PROMPTS, key: { status: "inactive" } },
	prompts_quiet: { prompts: PROMPTS, org: { retention_level: "none" } },
	prompts_caching: {
		prompts: PROMPTS,
		project: { caching_enabled: true, cache_duration_seconds: 60 },
	},
	chain_iam: { rules: [["deny_models", { models: ["gpt-4o"] }]] },
	chain_cap: {
		rateLimits: [
			{ provider: "openai", model: "gpt-4o", max_rpm: 0, mode: "lax" },
		],
	},
	chain_soft: {
		rateLimits: [
			{ provider: "openai", model: "gpt-4o", max_rpm: 0, mode: "soft" },
		],
	},
	chain_caching: {
		project: { caching_enabled: true, cache_duration_seconds: 60 },
	},
	chain_quiet: { org: { retention_level: "none" } },
};

/** The rows of a tenant's prompts, as [table, row]. */
export function promptRows(name, organizationId, projectId, prompts, stamp) {
	return prompts.flatMap(({ name: title, versions, labels = {} }) => {
		const id = `parity-prompt-${name}-${title}`;
		const owned = (table, what, row) => [
			table,
			{ id: `${id}-${what}`, prompt_id: id, created_at: stamp, ...row },
		];
		return [
			[
				"prompt",
				{
					id,
					name: title,
					organization_id: organizationId,
					project_id: projectId,
					latest_version: versions.length,
					created_at: stamp,
					updated_at: stamp,
				},
			],
			...versions.map(({ model = null, messages, parameters = {} }, index) =>
				owned("prompt_version", index + 1, {
					version: index + 1,
					model,
					messages: JSON.stringify(messages),
					parameters: JSON.stringify(parameters),
				}),
			),
			...Object.entries(labels).map(([label, version]) =>
				owned("prompt_label", label, { label, version, updated_at: stamp }),
			),
		];
	});
}
