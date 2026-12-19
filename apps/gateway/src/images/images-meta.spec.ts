import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogByRequestId } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

// A RIFF....WEBP header, enough for the gateway to label the image as WebP.
const WEBP_B64 = Buffer.concat([
	Buffer.from("RIFF", "latin1"),
	Buffer.from([0x1a, 0x00, 0x00, 0x00]),
	Buffer.from("WEBPVP8 ", "latin1"),
]).toString("base64");
const INPUT_IMAGE = "data:image/png;base64,aGVsbG8=";

describe("Meta Muse Image 2 on the Images API", () => {
	const harness = createGatewayApiTestHarness();
	let requests: Array<{
		path: string;
		authorization: string | null;
		body: Record<string, unknown>;
	}>;
	let upstream: (body: Record<string, unknown>) => Response;

	beforeEach(async () => {
		requests = [];
		upstream = (body) =>
			Response.json({
				created: 1797465600,
				data: Array.from({ length: Number(body.n ?? 1) }, () => ({
					b64_json: WEBP_B64,
				})),
				output_format: "webp",
				size: body.size ?? "1600x1600",
			});
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Test API Key",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-meta",
			...encryptProviderKeyForStorage(
				"meta-test-token",
				"provider-key-meta",
				"org-id",
			),
			provider: "meta",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (!url.href.startsWith(harness.mockServerUrl)) {
				return await originalFetch(input, init);
			}
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			requests.push({
				path: url.pathname,
				authorization: new Headers(init?.headers).get("authorization"),
				body,
			});
			return upstream(body);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const post = (path: string, requestId: string, body: object) =>
		app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-request-id": requestId,
				"x-no-fallback": "true",
			},
			body: JSON.stringify({ model: "meta/muse-image-2.0", ...body }),
		});

	test("generates on /v1/images/generations and bills each image", async () => {
		const requestId = randomUUID();
		const res = await post("/v1/images/generations", requestId, {
			prompt: "A retro travel poster of Lisbon at dusk",
			size: "1280x720",
			n: 3,
			output_format: "png",
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toHaveLength(3);
		expect(json.data[0].b64_json).toBe(WEBP_B64);

		expect(requests).toHaveLength(1);
		expect(requests[0].path).toBe("/v1/images/generations");
		expect(requests[0].authorization).toBe("Bearer meta-test-token");
		expect(requests[0].body).toEqual({
			model: "muse-image-2.0",
			prompt: expect.stringContaining(
				"A retro travel poster of Lisbon at dusk",
			),
			size: "1280x720",
			n: 3,
			output_format: "png",
		});

		const log = await waitForLogByRequestId(requestId);
		expect(log.usedProvider).toBe("meta");
		expect(log.usedModel).toBe("meta/muse-image-2.0");
		expect(log.hasError).toBe(false);
		expect(Number(log.imageOutputCost)).toBeCloseTo(0.03, 9);
		expect(Number(log.cost)).toBeCloseTo(0.03, 9);
	});

	test("edits on /v1/images/edits with images[].image_url", async () => {
		const requestId = randomUUID();
		const res = await post("/v1/images/edits", requestId, {
			prompt: "The woman from @Image1 at the cafe in @Image2",
			images: [{ image_url: INPUT_IMAGE }, { image_url: INPUT_IMAGE }],
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toHaveLength(1);

		expect(requests).toHaveLength(1);
		expect(requests[0].path).toBe("/v1/images/edits");
		expect(requests[0].body).toEqual({
			model: "muse-image-2.0",
			prompt:
				"Edit the provided image(s) based on the following description: The woman from @Image1 at the cafe in @Image2",
			images: [{ image_url: INPUT_IMAGE }, { image_url: INPUT_IMAGE }],
		});

		const log = await waitForLogByRequestId(requestId);
		expect(Number(log.cost)).toBeCloseTo(0.01, 9);
	});

	test("sends the edit output format as a field, never as prompt text", async () => {
		const res = await post("/v1/images/edits", randomUUID(), {
			prompt: "Make it night",
			images: [{ image_url: INPUT_IMAGE }],
			output_format: "png",
			output_compression: 80,
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		// Meta returned WebP here; the response reports what was delivered.
		expect(json.output_format).toBe("webp");

		expect(requests).toHaveLength(1);
		expect(requests[0].body).toEqual({
			model: "muse-image-2.0",
			prompt:
				"Edit the provided image(s) based on the following description: Make it night",
			images: [{ image_url: INPUT_IMAGE }],
			output_format: "png",
		});
	});

	test("keeps the output format hint for Muse Image 1 on the Responses API", async () => {
		upstream = () =>
			Response.json({
				id: "resp_muse",
				status: "completed",
				created_at: 1797465600,
				output: [{ type: "image_generation_call", result: WEBP_B64 }],
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
			});
		const res = await post("/v1/images/edits", randomUUID(), {
			model: "meta/muse-image-1.0",
			prompt: "Make it night",
			images: [{ image_url: INPUT_IMAGE }],
			output_format: "png",
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);

		expect(requests).toHaveLength(1);
		expect(requests[0].path).toBe("/v1/responses");
		expect(requests[0].body).not.toHaveProperty("output_format");
		expect(JSON.stringify(requests[0].body)).toContain("Output format: png.");
	});

	test("rejects more than 10 input images before calling Meta", async () => {
		const res = await post("/v1/images/edits", randomUUID(), {
			prompt: "Combine them",
			images: Array.from({ length: 11 }, () => ({ image_url: INPUT_IMAGE })),
		});
		expect(res.status).toBe(400);
		expect(JSON.stringify(await res.json())).toContain("at most 10");
		expect(requests).toHaveLength(0);
	});

	test("rejects a resolution tier, which Muse Image 2 does not take", async () => {
		const res = await post("/v1/images/generations", randomUUID(), {
			prompt: "A blue circle",
			size: "2K",
		});
		expect(res.status).toBe(400);
		expect(JSON.stringify(await res.json())).toContain("use WIDTHxHEIGHT");
		expect(requests).toHaveLength(0);
	});

	test("logs a content policy rejection as an unbilled content filter", async () => {
		upstream = () =>
			Response.json(
				{
					error: {
						code: "content_policy_violation",
						message: "The request was blocked by the content policy.",
						type: "invalid_request_error",
					},
				},
				{ status: 400 },
			);
		const requestId = randomUUID();
		const res = await post("/v1/images/generations", requestId, {
			prompt: "A blue circle",
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toHaveLength(0);

		const log = await waitForLogByRequestId(requestId);
		expect(log.unifiedFinishReason).toBe("content_filter");
		expect(log.hasError).toBe(false);
		expect(Number(log.cost)).toBe(0);
		expect(Number(log.imageOutputCost ?? 0)).toBe(0);
	});
});
