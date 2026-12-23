import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { readAll } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("streaming notices", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		const id = "provider-key-tencent";
		await db.insert(tables.providerKey).values({
			id,
			...encryptProviderKeyForStorage("test-token", id, "org-id"),
			provider: "tencent",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("logs the unknown provider fallback once per stream", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const stream = async () => {
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "tencent/hy4",
					messages: [{ role: "user", content: "Hello!" }],
					stream: true,
				}),
			});
			expect(res.status).toBe(200);
			const { chunks } = await readAll(res.body);
			expect(chunks.length).toBeGreaterThan(2);
		};
		const notices = () =>
			warn.mock.calls.filter(
				([message]) =>
					message === "[streaming] Unknown provider using OpenAI fallback",
			).length;

		await stream();
		expect(notices()).toBe(1);
		await stream();
		expect(notices()).toBe(2);
	});
});
