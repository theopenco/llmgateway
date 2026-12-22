import { describe, expect, test } from "vitest";

import { prepareRequestBody } from "./prepare-request-body.js";

const schema = {
	type: "object",
	properties: {
		score: { type: "number", description: "Rating", minimum: 0, maximum: 1 },
		// A property may share its name with a refused keyword.
		maximum: { type: "string", minLength: 1 },
		tags: {
			type: "array",
			items: { type: "integer", multipleOf: 5 },
			minItems: 1,
			maxItems: 3,
			uniqueItems: true,
		},
	},
	required: ["score", "tags"],
	additionalProperties: false,
};

async function prepare(
	provider: Parameters<typeof prepareRequestBody>[0],
	model: string,
	requested: Record<string, unknown> = schema,
) {
	return (await prepareRequestBody(
		provider,
		model,
		null,
		model,
		[{ role: "user", content: "Rate this" }],
		false, // stream
		undefined, // temperature
		undefined, // max_tokens
		undefined, // top_p
		undefined, // frequency_penalty
		undefined, // presence_penalty
		{
			type: "json_schema",
			json_schema: { name: "rating", schema: requested },
		},
	)) as any;
}

describe("prepareRequestBody - schema keywords the provider refuses", () => {
	const claudeProperties = {
		score: { type: "number", description: "Rating (minimum: 0, maximum: 1)" },
		maximum: { type: "string", minLength: 1 },
		tags: {
			type: "array",
			items: { type: "integer", description: "multipleOf: 5" },
			minItems: 1,
			description: "maxItems: 3, uniqueItems: true",
		},
	};

	test("moves Claude's refused keywords into descriptions", async () => {
		const body = await prepare("anthropic", "claude-haiku-5-5");
		expect(body.output_config.format.schema).toEqual({
			...schema,
			properties: claudeProperties,
		});
	});

	test.each([
		["vertex-anthropic", "claude-haiku-5-5"],
		["azure-anthropic", "claude-fable-5"],
	] as const)("does the same for Claude on %s", async (provider, model) => {
		const body = await prepare(provider, model);
		expect(body.output_config.format.schema.properties).toEqual(
			claudeProperties,
		);
	});

	test.each([
		["anyOf", (sub: object) => ({ anyOf: [sub] })],
		["allOf", (sub: object) => ({ allOf: [sub] })],
		["$defs", (sub: object) => ({ $defs: { a: sub } })],
		["definitions", (sub: object) => ({ definitions: { a: sub } })],
	])("reaches keywords under %s", async (_location, wrap) => {
		const body = await prepare(
			"anthropic",
			"claude-haiku-5-5",
			wrap({ type: "number", minimum: 2 }),
		);
		expect(body.output_config.format.schema).toEqual({
			...wrap({ type: "number", description: "minimum: 2" }),
			additionalProperties: false,
		});
	});

	// Dropping a limit there would change which values the schema accepts:
	// `not: { type: number, minimum: 2 }` would refuse every number.
	test.each(["not", "if"])("leaves keywords under %s alone", async (key) => {
		const conditional = { [key]: { type: "number", minimum: 2 } };
		const body = await prepare("anthropic", "claude-haiku-5-5", conditional);
		expect(body.output_config.format.schema).toEqual({
			...conditional,
			additionalProperties: false,
		});
	});

	test("does the same for Claude on Bedrock's Messages API", async () => {
		const body = await prepare("aws-bedrock", "claude-haiku-5-5");
		expect(body.output_config.format.schema.properties).toEqual(
			claudeProperties,
		);
	});

	test("does the same for Claude on Bedrock Converse", async () => {
		const body = await prepare("aws-bedrock", "claude-sonnet-4-5");
		expect(
			body.additionalModelRequestFields.output_format.schema.properties,
		).toEqual(claudeProperties);
	});

	test("keeps the numeric limits Alibaba enforces and moves uniqueItems", async () => {
		const body = await prepare("alibaba", "qwen4-35b-a3b");
		expect(body.response_format.json_schema.schema).toEqual({
			...schema,
			properties: {
				...schema.properties,
				tags: {
					type: "array",
					items: { type: "integer", multipleOf: 5 },
					minItems: 1,
					maxItems: 3,
					description: "uniqueItems: true",
				},
			},
		});
	});

	test("sends the schema unchanged to a provider that takes it", async () => {
		const body = await prepare("deepinfra", "qwen4-35b-a3b");
		expect(body.response_format.json_schema.schema).toEqual(schema);
	});
});
