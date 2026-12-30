import { beforeAll, describe, expect, test } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { models } from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

// deepinfra answers `400 Too many images in request: 31 > 30` once a chat
// request carries more than 30 images across its messages. Routing must send
// such a request to a provider that takes it, and move a sticky session that
// crosses the limit mid-conversation.
const MODEL = "deepseek-v4.1-flash-1214";
const PIXEL =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function messagesWithImages(count: number) {
	return [
		{
			role: "user",
			content: [
				{ type: "text", text: `describe these ${count} screenshots` },
				...Array.from({ length: count }, () => ({
					type: "image_url",
					image_url: { url: PIXEL },
				})),
			],
		},
	];
}

describe("chat routing honours maxChatInputImages", () => {
	const harness = createGatewayApiTestHarness();
	let token = "";

	beforeAll(() => {
		const deepinfra = models
			.find((model) => model.id === MODEL)
			?.providers.find((provider) => provider.providerId === "deepinfra");
		expect(deepinfra?.maxChatInputImages).toBe(30);
	});

	async function seed(
		suffix: string,
		providers: readonly ("deepinfra" | "tencent")[] = ["deepinfra", "tencent"],
	) {
		token = `real-token-image-limit-${suffix}`;
		await db.insert(tables.apiKey).values({
			id: `token-id-image-limit-${suffix}`,
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values(
			providers.map((provider) => {
				const id = `provider-key-image-limit-${provider}-${suffix}`;
				return {
					id,
					...encryptProviderKeyForStorage(`sk-${provider}-test`, id, "org-id"),
					provider,
					organizationId: "org-id",
					baseUrl: harness.mockServerUrl,
				};
			}),
		);
	}

	async function chat(
		body: Record<string, unknown>,
		headers: Record<string, string> = {},
	) {
		return await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				...headers,
			},
			body: JSON.stringify(body),
		});
	}

	async function expectLoggedRejection() {
		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			usedProvider: "llmgateway",
			finishReason: "client_error",
			errorDetails: { statusCode: 400, cause: "too_many_images" },
		});
		return log;
	}

	const pinKey = (sessionId: string) =>
		`session_provider:org-id:${MODEL}:${sessionId}`;

	test("a session pinned to deepinfra moves once it carries more images than deepinfra takes", async () => {
		await seed("session");
		const sessionId = "session-image-limit";
		await redisClient.set(
			pinKey(sessionId),
			JSON.stringify({ providerId: "deepinfra" }),
			"EX",
			3600,
		);

		const atLimit = await chat(
			{ model: MODEL, messages: messagesWithImages(30) },
			{ "x-session-id": sessionId },
		);
		expect(atLimit.status).toBe(200);
		const atLimitJson = await atLimit.json();
		expect(atLimitJson.metadata?.used_provider).toBe("deepinfra");

		const overLimit = await chat(
			{ model: MODEL, messages: messagesWithImages(31) },
			{ "x-session-id": sessionId },
		);
		expect(overLimit.status).toBe(200);
		const overLimitJson = await overLimit.json();
		expect(overLimitJson.metadata?.used_provider).toBe("tencent");
		for (const attempt of overLimitJson.metadata?.routing ?? []) {
			expect(attempt.provider).not.toBe("deepinfra");
		}
		const pin = await redisClient.get(pinKey(sessionId));
		expect(pin ? JSON.parse(pin) : null).toMatchObject({
			providerId: "tencent",
		});
	});

	test("a key limited to deepinfra gets our own 400 instead of an upstream one", async () => {
		await seed("iam");
		await db.insert(tables.apiKeyIamRule).values({
			apiKeyId: "token-id-image-limit-iam",
			ruleType: "allow_providers",
			ruleValue: { providers: ["deepinfra"] },
		});

		const over = await chat({
			model: MODEL,
			messages: messagesWithImages(31),
		});
		expect(over.status).toBe(400);
		expect(await over.text()).toContain("accept at most 30 images per request");
		await expectLoggedRejection();

		const atLimit = await chat({
			model: MODEL,
			messages: messagesWithImages(30),
		});
		expect(atLimit.status).toBe(200);
	});

	test("the 400 names the limit when only deepinfra has a provider key", async () => {
		await seed("one-key", ["deepinfra"]);

		const res = await chat({ model: MODEL, messages: messagesWithImages(31) });
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("accept at most 30 images per request");
		await expectLoggedRejection();
	});

	test("a request that names deepinfra gets our own 400 instead of an upstream one", async () => {
		await seed("pinned");

		const res = await chat({
			model: `deepinfra/${MODEL}`,
			messages: messagesWithImages(31),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain(
			"accepts at most 30 images per request",
		);
		// Refused before image screening, so the images must not be retained.
		const log = await expectLoggedRejection();
		const logged = JSON.stringify(log.messages);
		expect(logged).toContain("describe these 31 screenshots");
		expect(logged).not.toContain(PIXEL);
	});
});
