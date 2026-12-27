import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { overrideProviderPriorities } from "./test-utils/routing-priority.js";
import {
	clearCache,
	waitForLogByRequestId,
} from "./test-utils/test-helpers.js";

const model = "gpt-6-luna";
const otherModel = "glm-5.3-flash";

const tool = (name: string) => ({
	type: "function",
	function: { name, parameters: { type: "object", properties: {} } },
});
const conversation = (loadsTools: boolean) => [
	{ role: "user", content: "Load the skill." },
	{
		role: "assistant",
		content: null,
		tool_calls: [
			{
				id: "call_1",
				type: "function",
				function: { name: "load_skill", arguments: "{}" },
			},
		],
	},
	{
		role: "tool",
		tool_call_id: "call_1",
		content: "loaded",
		...(loadsTools && { loads_tools: ["lookup"] }),
	},
];

describe("routing of tools added mid-conversation", () => {
	const harness = createGatewayApiTestHarness();
	let attempts: string[] = [];
	let failing = "";

	beforeEach(async () => {
		// Without a tool to add, Azure and the other model win.
		overrideProviderPriorities({ azure: 2 });
		resetKeyHealth();
		vi.stubEnv("LLM_AWS_MANTLE_API_KEY", "");
		vi.stubEnv("LLM_AWS_BEDROCK_API_KEY", "");
		attempts = [];
		failing = "";
		await harness.setProjectMode("credits");
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		const fetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				input instanceof Request ? input.url : input.toString(),
			);
			const provider = url.hostname.split(".")[0]!;
			attempts.push(provider);
			if (provider === failing) {
				return Response.json(
					{ error: { message: "Service unavailable" } },
					{ status: 503 },
				);
			}
			const path = url.pathname.includes("/responses")
				? "/v1/responses"
				: "/v1/chat/completions";
			return await fetch(`${harness.mockServerUrl}${path}`, init);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function setup(providers: string[], smartModels = [model]) {
		await db
			.update(tables.project)
			.set({ smartRoutingConfig: { classifier: "none", models: smartModels } })
			.where(eq(tables.project.id, "project-id"));
		for (const provider of providers) {
			const id = `managed-${provider}`;
			const servedModel =
				provider === "novita" ? otherModel : smartModels.at(-1)!;
			await db.insert(tables.providerKey).values({
				id,
				provider,
				managed: true,
				organizationId: null,
				...encryptProviderKeyForStorage(`test-${provider}`, id, null),
				allowedModels: [servedModel],
				config: {
					baseUrl: `https://${provider}.example.com`,
					...(provider === "azure" && {
						deploymentType: "ai-foundry",
						useResponsesApi: "true",
					}),
				},
			});
			await harness.setRoutingMetrics(servedModel, provider, { uptime: 100 });
		}
		await clearCache();
	}

	async function request(
		requestedModel: string,
		{
			loadsTools = true,
			requestId = "tool-load",
			session,
		}: { loadsTools?: boolean; requestId?: string; session?: string } = {},
	) {
		const response = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
				"x-request-id": requestId,
				...(session && { "x-session-id": session }),
			},
			body: JSON.stringify({
				model: requestedModel,
				messages: conversation(loadsTools),
				tools: [tool("load_skill"), tool("lookup")],
			}),
		});
		return { status: response.status, body: await response.text() };
	}

	test.each([model, "smart"])(
		"keeps %s to a provider that adds the tool in place",
		async (requestedModel) => {
			await setup(["azure", "openai"]);
			const before = await request(requestedModel, {
				loadsTools: false,
				requestId: "no-tool-load",
			});
			expect(before.status, before.body).toBe(200);
			const after = await request(requestedModel);
			expect(after.status, after.body).toBe(200);
			expect(attempts).toEqual(["azure", "openai"]);

			const log = await waitForLogByRequestId("tool-load");
			expect(log?.routingMetadata?.filteredProviders).toContainEqual(
				expect.objectContaining({
					providerId: "azure",
					codes: ["mid_conversation_tools"],
				}),
			);
		},
	);

	test("moves a session off a provider that cannot", async () => {
		await setup(["azure", "openai"]);
		const session = "tool-session";
		await request(model, { loadsTools: false, requestId: "one", session });
		await request(model, { requestId: "two", session });
		await request(model, { requestId: "three", session });
		expect(attempts).toEqual(["azure", "openai", "openai"]);
	});

	test("does not retry on a provider that cannot", async () => {
		await setup(["azure", "openai"]);
		failing = "openai";
		expect((await request(model)).status).toBeGreaterThanOrEqual(500);
		expect(attempts).not.toContain("azure");
	});

	test("uses any provider when none adds tools in place", async () => {
		await setup(["azure"]);
		const response = await request(model);
		expect(response.status, response.body).toBe(200);
		expect(attempts).toEqual(["azure"]);
	});

	test("uses another provider when the one that can is capped", async () => {
		await setup(["azure", "openai"]);
		await db.insert(tables.rateLimit).values({
			id: "openai-cap",
			organizationId: "org-id",
			provider: "openai",
			model,
			maxRpm: 0,
		});
		await clearCache();
		const response = await request(model);
		expect(response.status, response.body).toBe(200);
		expect(attempts).toEqual(["azure"]);
	});

	test("stays on a named provider", async () => {
		await setup(["azure", "openai"]);
		const response = await request(`azure/${model}`);
		expect(response.status, response.body).toBe(200);
		expect(attempts).toEqual(["azure"]);
	});

	test("prefers a smart routing model that adds the tool in place", async () => {
		await setup(["novita", "openai"], [otherModel, "gpt-5.5"]);
		await request("smart", { loadsTools: false, requestId: "no-tool-load" });
		await request("smart");
		expect(attempts).toEqual(["novita", "openai"]);
	});
});
