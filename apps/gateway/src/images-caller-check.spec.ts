import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { spendDailyKey } from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { parseModelInput } from "./chat/tools/parse-model-input.js";
import * as airside from "./chat/tools/resolve-airside-model.js";
import { resolveModelInfo } from "./chat/tools/resolve-model-info.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import {
	sdkToken,
	seedGatewaySdkSession,
} from "./test-utils/gateway-sdk-session.js";

const IMAGE_URL = "https://images.example/in.png";
const png = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function editImage(
	headers: Record<string, string>,
	model = "google-ai-studio/gemini-3-pro-image",
) {
	return app.request("/v1/images/edits", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-no-fallback": "true",
			...headers,
		},
		body: JSON.stringify({
			model,
			prompt: "A blue circle",
			images: [{ image_url: IMAGE_URL }],
		}),
	});
}

const withKey = { Authorization: "Bearer test-token" };

describe("image edits check the caller before loading input images", () => {
	const harness = createGatewayApiTestHarness();
	let fetched: string[] = [];

	beforeEach(async () => {
		fetched = [];
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Test API Key",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-google",
			...encryptProviderKeyForStorage(
				"provider-token",
				"provider-key-google",
				"org-id",
			),
			provider: "google-ai-studio",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url =
				typeof input === "string" || input instanceof URL
					? String(input)
					: input.url;
			fetched.push(url);
			if (url === IMAGE_URL) {
				return new Response(png, { headers: { "content-type": "image/png" } });
			}
			return Response.json({
				candidates: [
					{
						content: {
							role: "model",
							parts: [
								{
									inlineData: {
										mimeType: "image/png",
										data: png.toString("base64"),
									},
								},
							],
						},
						finishReason: "STOP",
						index: 0,
					},
				],
				usageMetadata: {
					promptTokenCount: 10,
					candidatesTokenCount: 1120,
					totalTokenCount: 1130,
				},
			});
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("loads the image and edits it for a valid key", async () => {
		const res = await editImage(withKey);

		expect(res.status, await res.text()).toBe(200);
		expect(fetched.filter((url) => url === IMAGE_URL)).toHaveLength(1);
		expect(fetched.length).toBeGreaterThan(1);
	});

	test.each([
		["no key", {}, "No API key provided"],
		["an unknown bearer key", { Authorization: "Bearer nobody" }, "Invalid"],
		["an unknown x-api-key", { "x-api-key": "nobody" }, "Invalid"],
	])("answers 401 without a fetch for %s", async (_name, headers, message) => {
		const res = await editImage(headers as Record<string, string>);

		expect(res.status).toBe(401);
		expect(await res.text()).toContain(message);
		expect(fetched).toEqual([]);
	});

	test.each([
		["inactive", { status: "inactive" as const }, "not active"],
		["expired", { expiresAt: new Date(0) }, "expired"],
		["used up", { usageLimit: "1", usage: "1" }, "usage limit"],
	])(
		"answers 401 without a fetch for an %s key",
		async (_name, change, message) => {
			await db
				.update(tables.apiKey)
				.set(change)
				.where(eq(tables.apiKey.id, "token-id"));

			const res = await editImage(withKey);

			expect(res.status).toBe(401);
			expect(await res.text()).toContain(message);
			expect(fetched).toEqual([]);
		},
	);

	test.each([
		["disabled", { status: "deleted" as const }, 410],
		["flagged", { riskFlagged: true }, 403],
		[
			"suspended",
			{
				status: "inactive" as const,
				blockReason: "child_safety_review" as const,
			},
			403,
		],
	])(
		"refuses the key of a %s organization without a fetch",
		async (_name, change, status) => {
			await db
				.update(tables.organization)
				.set(change)
				.where(eq(tables.organization.id, "org-id"));

			const res = await editImage(withKey);

			expect(res.status).toBe(status);
			expect(fetched).toEqual([]);
		},
	);

	describe("an organization without credits", () => {
		const setUp = async (
			mode: "api-keys" | "credits" | "hybrid",
			ownKey: string | null,
			retentionLevel: "retain" | "none" = "none",
		) => {
			await db
				.update(tables.organization)
				.set({ credits: "0", retentionLevel })
				.where(eq(tables.organization.id, "org-id"));
			await db
				.update(tables.project)
				.set({ mode })
				.where(eq(tables.project.id, "project-id"));
			if (ownKey) {
				await db
					.update(tables.providerKey)
					.set({ provider: ownKey })
					.where(eq(tables.providerKey.id, "provider-key-google"));
			} else {
				await db.delete(tables.providerKey);
			}
		};

		test.each([
			["credits", "google-ai-studio", 402, "has insufficient credits"],
			["hybrid", null, 402, "organization has insufficient credits"],
			["hybrid", "anthropic", 402, "organization has insufficient credits"],
			["api-keys", null, 400, "No API key set"],
			["api-keys", "anthropic", 400, "No API key set"],
		] as const)(
			"is refused in %s mode with own key %s without a fetch",
			async (mode, ownKey, status, message) => {
				await setUp(mode, ownKey);

				const res = await editImage(withKey);

				expect(res.status).toBe(status);
				expect(await res.text()).toContain(message);
				expect(fetched).toEqual([]);
			},
		);

		test.each(["hybrid", "api-keys"] as const)(
			"edits with its own key in %s mode",
			async (mode) => {
				await setUp(mode, "google-ai-studio");

				const res = await editImage(withKey);

				expect(res.status, await res.text()).toBe(200);
				expect(fetched).toContain(IMAGE_URL);
			},
		);

		test.each(["hybrid", "api-keys"] as const)(
			"accepts an Airside-only provider for a bare image model in %s mode",
			async (mode) => {
				await setUp(mode, "google-ai-studio");
				const model = "gpt-image-2";
				const parseResult = parseModelInput(model);
				const info = resolveModelInfo(parseResult.requestedModel, undefined);
				// Bare requests require a listing serving the model's full context window.
				const listing = {
					...resolveModelInfo(
						"gemini-3-pro-image",
						"google-ai-studio",
					).activeProviders.find((p) => p.providerId === "google-ai-studio")!,
					contextSize: Math.max(
						...info.activeProviders.map((p) => p.contextSize ?? 0),
					),
				};
				expect(
					info.activeProviders.some((p) => p.providerId === listing.providerId),
				).toBe(false);
				const providers = [...info.activeProviders, listing];
				vi.spyOn(airside, "resolveAirsideModel").mockResolvedValue({
					parseResult,
					modelInfoResult: {
						...info,
						modelInfo: { ...info.modelInfo, providers },
						activeProviders: providers,
						allModelProviders: providers,
					},
					pricingMappings: [listing],
				});
				const res = await editImage(withKey, model);
				expect(res.status, await res.text()).toBe(200);
				expect(fetched).toContain(IMAGE_URL);
			},
		);

		test("is refused with its own key while it retains data", async () => {
			await setUp("api-keys", "google-ai-studio", "retain");

			const res = await editImage(withKey);

			expect(res.status).toBe(402);
			expect(await res.text()).toContain("data retention");
			expect(fetched).toEqual([]);
		});
	});

	test("refuses an organization at its spend cap without a fetch", async () => {
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		await db
			.update(tables.organization)
			.set({ plan: "free", trustTierOverride: 0 })
			.where(eq(tables.organization.id, "org-id"));
		await harness.setProjectMode("credits");
		const capKey = spendDailyKey("org-id", Date.now());
		await redisClient.set(capKey, "1000000");
		try {
			const res = await editImage(withKey);

			expect(res.status).toBe(429);
			expect(fetched).toEqual([]);
		} finally {
			await redisClient.del(capKey);
			vi.unstubAllEnvs();
		}
	});

	test("refuses an end user with an empty wallet without a fetch", async () => {
		await seedGatewaySdkSession();
		await db
			.update(tables.wallet)
			.set({ balance: "0" })
			.where(eq(tables.wallet.id, "sdk-wallet"));

		const res = await editImage({
			Authorization: `Bearer ${sdkToken}`,
			Origin: "https://allowed.example",
		});

		expect(res.status).toBe(402);
		expect(await res.text()).toContain("wallet has insufficient credits");
		expect(fetched).toEqual([]);
	});

	test("refuses the key of an archived project without a fetch", async () => {
		await db
			.update(tables.project)
			.set({ status: "deleted" })
			.where(eq(tables.project.id, "project-id"));

		const res = await editImage(withKey);

		expect(res.status).toBe(410);
		expect(fetched).toEqual([]);
	});
});
