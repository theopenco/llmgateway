import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

import type { IamRuleValue } from "@llmgateway/db";
import type { DynamicRouteGraph } from "@llmgateway/shared/dynamic-route";

const RETIRED = "deepseek-v4.1-flash";
const TOKEN = "real-token-flash-retirement";
const AFTER = "2027-01-21T16:00:01Z";
const PARAMETERS = {
	type: "object",
	properties: { city: { type: "string" } },
	required: ["city"],
	additionalProperties: false,
};
const TOOL = {
	type: "function",
	function: { name: "weather", parameters: PARAMETERS },
};
const JSON_SCHEMA = {
	type: "json_schema",
	json_schema: { name: "city", strict: true, schema: PARAMETERS },
};
const IMAGE = {
	type: "image_url",
	image_url: {
		url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	},
};

// A request that works today has to keep working until the announced instant,
// however the model is reached, and get the 410 naming its successor after it.
describe("unsuffixed DeepSeek V4.1 Flash on the request path", () => {
	const harness = createGatewayApiTestHarness();
	let mockServerUrl = "";

	beforeAll(() => {
		mockServerUrl = harness.mockServerUrl;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	async function expectRetired(res: Response) {
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(410);
		expect(JSON.stringify(json)).toContain("deepseek-v4.1-flash-latest");
	}

	async function seed(providers?: string[], keyProvider = "together-ai") {
		await db
			.update(tables.organization)
			.set({
				plan: "enterprise",
				smartRoutingConfig: { classifier: "jev", models: [RETIRED] },
			})
			.where(eq(tables.organization.id, "org-id"));
		await db.insert(tables.apiKey).values({
			id: "token-flash-retirement",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "pk-flash-retirement",
			...encryptProviderKeyForStorage(
				"sk-upstream-test-key",
				"pk-flash-retirement",
				"org-id",
			),
			provider: keyProvider,
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
		const graph = {
			entry: "m",
			nodes: [{ id: "m", type: "model", model: RETIRED, providers }],
		} as DynamicRouteGraph;
		await db.insert(tables.dynamicRoute).values({
			id: "dr-flash-retirement",
			projectId: "project-id",
			name: "flash-only",
			enabled: true,
			draftGraph: graph,
		});
		await db.insert(tables.dynamicRouteVersion).values({
			id: "drv-flash-retirement",
			routeId: "dr-flash-retirement",
			version: 1,
			graph,
		});
		await db
			.update(tables.dynamicRoute)
			.set({ publishedVersionId: "drv-flash-retirement" })
			.where(eq(tables.dynamicRoute.id, "dr-flash-retirement"));
	}

	async function requestAt(
		now: string,
		model: string,
		body: Record<string, unknown> = {},
	) {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TOKEN}`,
			},
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content: `hi ${model} ${now}` }],
				...body,
			}),
		});
	}

	const requests = [
		["directly", RETIRED],
		["through a provider pin", `together-ai/${RETIRED}`],
		["through a dynamic route", "dynamic/flash-only"],
		["through a smart list", "smart"],
	];

	test.each(
		["2026-12-23T12:00:00Z", "2027-01-21T15:59:59Z"].flatMap((now) =>
			requests.map(([how, model]) => [now, how, model]),
		),
	)("at %s serves it %s", async (now, _how, model) => {
		await seed();
		const res = await requestAt(now, model);
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.metadata.used_model).toBe(RETIRED);
	});

	test.each(requests)(
		"answers 410 naming the latest alias %s after the date",
		async (_how, model) => {
			await seed();
			await expectRetired(await requestAt(AFTER, model));
		},
	);

	// Whatever else the request or key restricts, the retired model is why it
	// cannot be served, so no model filter may answer first. Not covered: a
	// `service_tier` and a free-only key rule, which refuse every dynamic route
	// and smart list before its models are looked at, retired or not.
	const filters: Array<[string, Record<string, unknown>]> = [
		["max_price", { max_price: { input: 0.000001 } }],
		["free_models_only", { free_models_only: true }],
		["no_reasoning", { no_reasoning: true }],
		["reasoning_effort", { reasoning_effort: "xhigh" }],
		["routing", { routing: "price" }],
		["max_tokens", { max_tokens: 5_000_000 }],
		["performance targets", { preferred_max_latency: 0.01 }],
		["json_schema", { response_format: JSON_SCHEMA }],
		["a forced tool", { tools: [TOOL], tool_choice: "required" }],
		["web search", { tools: [{ type: "web_search" }] }],
		["an image", { messages: [{ role: "user", content: [IMAGE] }] }],
		[
			"safeguards",
			{
				anthropic_safeguards: {
					safeguards: [{ type: "dangerous_tool_use" }],
					betas: ["dangerous-tool-use-2026-09-03"],
				},
			},
		],
	];
	const listed = requests.slice(2);

	test.each(
		listed.flatMap(([how, model]) =>
			filters.map(([filter, body]) => ({ how, model, filter, body })),
		),
	)("answers 410 $how with $filter", async ({ model, body }) => {
		await seed();
		await expectRetired(await requestAt(AFTER, model, body));
	});

	// DeepInfra takes 30 images per request, so with only its key the image limit
	// leaves no provider. That is the answer before the date, not after it.
	test.each(listed)(
		"answers 410 %s with more images than its provider takes",
		async (_how, model) => {
			await seed(undefined, "deepinfra");
			const body = {
				messages: [{ role: "user", content: Array(31).fill(IMAGE) }],
			};
			const before = await requestAt("2027-01-21T15:59:59Z", model, body);
			expect(before.status).toBe(400);
			await expectRetired(await requestAt(AFTER, model, body));
		},
	);

	const rules: Array<{
		ruleType: (typeof tables.apiKeyIamRule.$inferInsert)["ruleType"];
		ruleValue: IamRuleValue;
	}> = [
		{
			ruleType: "allow_providers",
			ruleValue: { providers: ["llmgateway", "openai"] },
		},
		{ ruleType: "deny_providers", ruleValue: { providers: ["together-ai"] } },
		{ ruleType: "deny_models", ruleValue: { models: [RETIRED] } },
	];

	test.each(
		listed.flatMap(([how, model]) =>
			rules.map((rule) => ({ how, model, rule, type: rule.ruleType })),
		),
	)("answers 410 $how with an $type key rule", async ({ model, rule }) => {
		await seed();
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "token-flash-retirement",
			ruleType: rule.ruleType,
			ruleValue: rule.ruleValue,
		});
		await expectRetired(await requestAt(AFTER, model));
	});

	test.each(listed)(
		"answers 410 %s when compliance blocks its provider",
		async (_how, model) => {
			await seed();
			await db
				.update(tables.organization)
				.set({
					providerCompliancePolicy: {
						enabled: true,
						blockedProviders: ["together-ai"],
					},
				})
				.where(eq(tables.organization.id, "org-id"));
			await expectRetired(await requestAt(AFTER, model));
		},
	);

	test("answers 410 through a dynamic route limited to one provider", async () => {
		await seed(["together-ai"]);
		await expectRetired(await requestAt(AFTER, "dynamic/flash-only"));
		vi.useRealTimers();
		const [log] = await waitForLogs(1);
		expect(log.errorDetails?.statusCode).toBe(410);
	});
});
