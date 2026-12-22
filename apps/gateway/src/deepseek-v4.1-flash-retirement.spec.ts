import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

import type { DynamicRouteGraph } from "@llmgateway/shared/dynamic-route";

const RETIRED = "deepseek-v4.1-flash";
const TOKEN = "real-token-flash-retirement";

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

	async function seed() {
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
				"sk-together-test-key",
				"pk-flash-retirement",
				"org-id",
			),
			provider: "together-ai",
			organizationId: "org-id",
			baseUrl: mockServerUrl,
		});
		const graph = {
			entry: "m",
			nodes: [{ id: "m", type: "model", model: RETIRED }],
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

	async function requestAt(now: string, model: string) {
		await seed();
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
		const res = await requestAt(now, model);
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.metadata.used_model).toBe(RETIRED);
	});

	test.each(requests)(
		"answers 410 naming the latest alias %s after the date",
		async (_how, model) => {
			const res = await requestAt("2027-01-21T16:00:01Z", model);
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(410);
			expect(JSON.stringify(json)).toContain("deepseek-v4.1-flash-latest");
		},
	);
});
