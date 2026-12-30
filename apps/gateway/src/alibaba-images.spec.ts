import { beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { readFixtureImageDataUrl } from "@/test-utils/image-fixture.js";
import { takeDashScopeImageRequests } from "@/test-utils/mock-openai-server.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("alibaba images", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		takeDashScopeImageRequests();
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("real-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage(
				"provider-token",
				"provider-key-id",
				"org-id",
			),
			provider: "alibaba",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});

	async function post(path: string, body: unknown) {
		const res = await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify(body),
		});
		return { status: res.status, json: (await res.json()) as any };
	}

	test.each([
		["qwen-image-3.5", "qwen-image-3.5-n2", 2, 2, 0.024],
		["qwen-image-3.5", "qwen-image-3.5-n6", 6, 6, 0.072],
		["qwen-image-3.5", "qwen-image-3.5-n2:fail", 2, 1, 0.012],
		["qwen-image-3.5", "qwen-image-3.5-n6:fail", 6, 5, 0.06],
		["qwen-image-3.5", "qwen-image-3.5-n2:lost", 2, 1, 0.012],
		["qwen-image-3.0", "qwen-image-3.0-n2", 2, 2, 0.06],
		["qwen-image-2.1-turbo", "qwen-image-2.1-turbo-n2", 2, 2, 0.032],
		["wan-2-7-image", "wan2.7-image-n2", 2, 2, 0.06],
		["wan-2-7-image", "wan2.7-image-n2:fail", 2, 1, 0.03],
		["wan-2-7-image", "wan2.7-image-n2:lost", 2, 1, 0.03],
	])("%s returns and bills %s", async (model, batch, n, images, cost) => {
		const { status, json } = await post("/v1/images/generations", {
			model: `alibaba/${model}`,
			prompt: `MOCK_IMAGE_BATCH:${batch}`,
			size: "1024x1024",
			n,
		});
		expect(status).toBe(200);
		expect(json.data).toHaveLength(images);
		expect(json.usage.cost).toBeCloseTo(cost, 10);
		const [log] = await waitForLogs(1);
		expect(Number(log.cost)).toBeCloseTo(cost, 10);
		// Asked for variations in the prompt too, each image becomes a collage.
		const [sent] = takeDashScopeImageRequests();
		expect(sent.parameters.n).toBe(n);
		expect(JSON.stringify(sent.input)).not.toContain("variations");
	});

	test.each([
		["generations", "wan2.7-image-n2", 1, 0.03],
		["edits", "wan2.7-image-n2", undefined, 0.03],
		["generations", "qwen-image-3.5-n6", 2, 0.024],
	])(
		"/v1/images/%s bills no image of %s beyond n",
		async (endpoint, batch, n, cost) => {
			const { status, json } = await post(`/v1/images/${endpoint}`, {
				model: batch.startsWith("wan")
					? "alibaba/wan-2-7-image"
					: "alibaba/qwen-image-3.5",
				prompt: `MOCK_IMAGE_BATCH:${batch}`,
				size: "1024x1024",
				n,
				...(endpoint === "edits" && {
					images: [{ image_url: readFixtureImageDataUrl() }],
				}),
			});
			expect(status).toBe(200);
			expect(json.data).toHaveLength(n ?? 1);
			expect(json.usage.cost).toBeCloseTo(cost, 10);
			const [log] = await waitForLogs(1);
			expect(Number(log.cost)).toBeCloseTo(cost, 10);
		},
	);

	test("chat returns and bills every image, asked for or not", async () => {
		const { status, json } = await post("/v1/chat/completions", {
			model: "alibaba/wan-2-7-image",
			messages: [{ role: "user", content: "MOCK_IMAGE_BATCH:wan2.7-image-n2" }],
			image_config: { n: 1 },
		});
		expect(status).toBe(200);
		expect(json.choices[0].message.images).toHaveLength(2);
		const [log] = await waitForLogs(1);
		expect(Number(log.cost)).toBeCloseTo(0.06, 10);
	});

	test.each([
		["qwen-image-3.5-n2", 2, []],
		["qwen-image-3.5-n2:fail", 2, []],
		["qwen-image-3.5-n2:lost", 2, [{ reportedImages: 2, deliveredImages: 1 }]],
		["wan2.7-image-n2:lost", 2, [{ reportedImages: 2, deliveredImages: 1 }]],
		["wan2.7-image-n2", 1, [{ returnedImages: 2, deliveredImages: 1 }]],
	])("warns about the counts of %s for n: %i", async (batch, n, counts) => {
		const warn = vi.spyOn(logger, "warn");
		await post("/v1/images/generations", {
			model: batch.startsWith("wan")
				? "alibaba/wan-2-7-image"
				: "alibaba/qwen-image-3.5",
			prompt: `MOCK_IMAGE_BATCH:${batch}`,
			n,
		});
		const warned = warn.mock.calls
			.map(([, fields]) => fields as Record<string, unknown> | undefined)
			.filter((fields) => fields?.deliveredImages !== undefined);
		warn.mockRestore();
		expect(warned).toEqual(
			counts.map((count) => expect.objectContaining(count)),
		);
	});

	test.each([
		["size", { size: "4096x4096" }, "262144 to 6553600 pixels"],
		["aspect ratio", { size: "5400x600" }, "aspect ratios from 1:8 to 8:1"],
		[
			"format",
			{ background: "transparent", output_format: "jpeg" },
			"returns transparent images as PNG",
		],
	])(
		"refuses a wrong %s on both image endpoints",
		async (_, fields, reason) => {
			const request = {
				model: "alibaba/qwen-image-3.5",
				prompt: "MOCK_IMAGE_BATCH:qwen-image-3.5-n2",
				...fields,
			};
			for (const [path, body] of [
				["/v1/images/generations", request],
				[
					"/v1/images/edits",
					{ ...request, images: [{ image_url: readFixtureImageDataUrl() }] },
				],
			] as const) {
				const { status, json } = await post(path, body);
				expect(status).toBe(400);
				expect(JSON.stringify(json)).toContain(reason);
			}
			expect(takeDashScopeImageRequests()).toEqual([]);
		},
	);

	test.each([
		["images", { n: 7 }, 1, "at most 6 images per request"],
		["halves", { n: 1.5 }, 1, "n=1.5 is not supported"],
		["zeros", { n: 0 }, 1, "n=0 is not supported"],
		["negatives", { n: -1 }, 1, "n=-1 is not supported"],
		["references", {}, 11, "accepts at most 10 input images"],
		["pixels", { image_size: "4096x4096" }, 1, "262144 to 6553600 pixels"],
	])("refuses too many %s in chat", async (_, image_config, count, reason) => {
		const { status, json } = await post("/v1/chat/completions", {
			model: "alibaba/qwen-image-3.5",
			messages: [
				{
					role: "user",
					content: [
						...Array.from({ length: count }, () => ({
							type: "image_url",
							image_url: { url: readFixtureImageDataUrl() },
						})),
						{ type: "text", text: "MOCK_IMAGE_BATCH:qwen-image-3.5-n2" },
					],
				},
			],
			image_config,
		});
		expect(status).toBe(400);
		expect(JSON.stringify(json)).toContain(reason);
		expect(takeDashScopeImageRequests()).toEqual([]);
	});
});
