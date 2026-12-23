import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, tables, eq } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { findActiveProviderKeys } from "./lib/cached-queries.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogByRequestId } from "./test-utils/test-helpers.js";

import type * as CachedQueries from "./lib/cached-queries.js";

vi.mock("@/lib/cached-queries.js", async (importOriginal) => {
	const original = await importOriginal<typeof CachedQueries>();
	return {
		...original,
		findActiveProviderKeys: vi.fn(original.findActiveProviderKeys),
	};
});

const inputImage = "data:image/png;base64,aGVsbG8=";
const pngBytes = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const svgBase64 = Buffer.from(
	'<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
).toString("base64");
const svgUsage = {
	model: "gpt-5.4-mini-2026-03-17",
	input_tokens: 1000,
	output_tokens: 2000,
	reasoning_tokens: 500,
	total_tokens: 3000,
};
const usage = {
	input_tokens: 10,
	output_tokens: 400,
	total_tokens: 410,
	input_tokens_details: { text_tokens: 10, image_tokens: 0 },
	output_tokens_details: { image_tokens: 400 },
};

describe("image generation upstream streaming", () => {
	const harness = createGatewayApiTestHarness();
	const upstreamRequests: Array<{
		provider: string;
		endpoint: string;
		n: number;
		stream: unknown;
		partialImages: unknown;
		size?: unknown;
		quality?: unknown;
		moderation?: unknown;
		complexity?: unknown;
		background?: unknown;
		outputFormat?: unknown;
		outputCompression?: unknown;
		svg?: unknown;
		frameCount?: unknown;
		frameDuration?: unknown;
		markup?: unknown;
		user?: unknown;
		safetyIdentifier?: unknown;
	}> = [];
	let failOpenai = false;
	let streamSeparator = "\n\n";
	let imageBase64Prefix = "";
	let rejectWith: string | undefined;
	let upstreamPrompt: unknown;

	beforeEach(async () => {
		upstreamRequests.length = 0;
		upstreamPrompt = undefined;
		failOpenai = false;
		streamSeparator = "\n\n";
		imageBase64Prefix = "";
		rejectWith = undefined;
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Test API Key",
		});
		for (const provider of ["openai", "azure"]) {
			const id = `provider-key-${provider}`;
			await db.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage("test-token", id, "org-id"),
				provider,
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			});
		}

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (!url.href.startsWith(harness.mockServerUrl)) {
				return await originalFetch(input, init);
			}

			const multipart = init?.body instanceof FormData;
			const body =
				init?.body instanceof FormData
					? Object.fromEntries(init.body.entries())
					: (JSON.parse(String(init?.body)) as Record<string, unknown>);
			const n = Number(body.n ?? 1);
			const stream = body.stream === true || body.stream === "True";
			const provider = url.pathname.startsWith("/openai/") ? "azure" : "openai";
			const endpoint = url.pathname.includes("/images/edits")
				? "edits"
				: "generations";
			upstreamPrompt = body.prompt;
			upstreamRequests.push({
				provider,
				endpoint,
				n,
				stream: body.stream,
				partialImages: body.partial_images,
				size: body.size,
				quality: body.quality,
				moderation: body.moderation,
				complexity: body.complexity,
				background: body.background,
				outputFormat: body.output_format,
				outputCompression: body.output_compression,
				svg: multipart
					? body["svg[model]"] && {
							model: body["svg[model]"],
							reasoning: { effort: body["svg[reasoning][effort]"] },
						}
					: body.svg,
				frameCount: body.frame_count,
				frameDuration: body.frame_duration_ms,
				markup: body.markup,
				user: body.user,
				safetyIdentifier: body.safety_identifier,
			});
			if (endpoint === "edits") {
				expect(multipart).toBe(true);
				expect(body.image).toBeInstanceOf(Blob);
			}
			if (provider === "openai" && failOpenai) {
				return Response.json(
					{ error: { message: "Service unavailable" } },
					{ status: 503 },
				);
			}
			if (rejectWith) {
				return Response.json(
					{
						error: {
							message: rejectWith,
							type: "image_generation_user_error",
							code: "invalid_value",
						},
					},
					{ status: 400 },
				);
			}
			if (stream && n > 1) {
				return Response.json(
					{ error: { message: "Streaming is only supported with n=1." } },
					{ status: 400 },
				);
			}
			if (body.output_format === "gif") {
				return Response.json({
					created: 1,
					data: [{ b64_json: gifBase64 }],
					output_format: "gif",
					usage,
				});
			}
			if (body.output_format === "svg") {
				return Response.json({
					created: 1,
					data: [{ b64_json: svgBase64 }],
					output_format: "svg",
					usage,
					svg_usage: svgUsage,
				});
			}
			const data = Array.from({ length: n }, (_, i) => ({
				b64_json:
					imageBase64Prefix + Buffer.from(`image-${i}`).toString("base64"),
			}));
			if (stream) {
				const event = endpoint === "edits" ? "image_edit" : "image_generation";
				return new Response(
					`data: ${JSON.stringify({ type: `${event}.partial_image`, b64_json: "cGFydGlhbA==" })}${streamSeparator}` +
						`data: ${JSON.stringify({ type: `${event}.completed`, ...data[0], created_at: 1, usage })}${streamSeparator}`,
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			}
			return Response.json({ created: 1, data, usage });
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	test.each(["openai", "azure"])(
		"%s returns multiple images to streaming chat clients",
		async (provider) => {
			const requestId = randomUUID();
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token",
					"x-request-id": requestId,
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: `${provider}/gpt-image-2`,
					messages: [{ role: "user", content: "A blue circle" }],
					image_config: { n: 4 },
					stream: true,
				}),
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/event-stream");
			const text = await res.text();
			for (let i = 0; i < 4; i++) {
				expect(text).toContain(Buffer.from(`image-${i}`).toString("base64"));
			}
			expect(text).toContain("data: [DONE]");
			expect(upstreamRequests).toEqual([
				{
					provider,
					endpoint: "generations",
					n: 4,
					stream: undefined,
					partialImages: undefined,
				},
			]);
			const log = await waitForLogByRequestId(requestId);
			expect(log.hasError).toBe(false);
		},
	);

	async function requestImages(
		endpoint: "generations" | "edits",
		provider: string,
		n: number | undefined,
		fallback = false,
	) {
		const requestId = randomUUID();
		const res = await app.request(`/v1/images/${endpoint}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-request-id": requestId,
				...(fallback ? {} : { "x-no-fallback": "true" }),
			},
			body: JSON.stringify({
				model: fallback ? "gpt-image-2" : `${provider}/gpt-image-2`,
				prompt: "A blue circle",
				n,
				stream: false,
				...(endpoint === "edits" && { images: [{ image_url: inputImage }] }),
			}),
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toEqual(
			Array.from({ length: n ?? 1 }, (_, i) =>
				expect.objectContaining({
					b64_json: Buffer.from(`image-${i}`).toString("base64"),
				}),
			),
		);
		const log = await waitForLogByRequestId(requestId);
		expect(log.hasError).toBe(false);
		expect(Number(log.promptTokens)).toBe(usage.input_tokens);
		expect(Number(log.completionTokens)).toBe(usage.output_tokens);
		expect(json.usage).toMatchObject({
			input_tokens: usage.input_tokens,
			output_tokens: usage.output_tokens,
			output_tokens_details: { image_tokens: 400, text_tokens: 0 },
		});
		expect(json.usage.cost).toBeGreaterThan(0);
		expect(json.usage.cost).toBeCloseTo(Number(log.cost), 6);
	}

	describe.each([
		"gpt-image-2.5-sunburst",
		"gpt-image-2.5-flare",
		"gpt-image-2.6-sunburst",
		"gpt-image-2.6-flare",
	])("%s quality", (model) => {
		describe.each(["generations", "edits", "chat"])("%s", (endpoint) => {
			test.each(["xhigh", "max"])("forwards %s upstream", async (quality) => {
				const requestId = randomUUID();
				const res = await app.request(
					endpoint === "chat"
						? "/v1/chat/completions"
						: `/v1/images/${endpoint}`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: "Bearer test-token",
							"x-request-id": requestId,
							"x-no-fallback": "true",
						},
						body: JSON.stringify({
							model: `openai/${model}`,
							...(endpoint === "chat"
								? {
										messages: [{ role: "user", content: "A blue circle" }],
										image_config: { image_quality: quality },
									}
								: { prompt: "A blue circle", quality }),
							...(endpoint === "edits" && {
								images: [{ image_url: inputImage }],
							}),
						}),
					},
				);
				const json = await res.json();
				expect(res.status, JSON.stringify(json)).toBe(200);
				expect(upstreamRequests).toHaveLength(1);
				expect(upstreamRequests[0]).toMatchObject({
					provider: "openai",
					endpoint: endpoint === "edits" ? "edits" : "generations",
					quality,
				});
				const log = await waitForLogByRequestId(requestId);
				expect(log.hasError).toBe(false);
				expect(Number(log.cost)).toBeCloseTo(0.01205, 10);
			});
		});
	});

	describe.each(["openai", "azure"])("%s image output options", (provider) => {
		const model = `${provider}/gpt-image-2.5-sunburst`;
		const headers = {
			Authorization: "Bearer test-token",
			"x-no-fallback": "true",
		};
		const forwarded = {
			background: "transparent",
			outputFormat: "webp",
			outputCompression: "80",
		};

		test("forwards JSON edit options upstream", async () => {
			const res = await app.request("/v1/images/edits", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					model,
					prompt: "A blue circle",
					images: [{ image_url: inputImage }],
					background: "transparent",
					output_format: "webp",
					output_compression: 80,
				}),
			});
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(upstreamRequests[0]).toMatchObject(forwarded);
			expect(upstreamPrompt).not.toContain("Background:");
			expect(upstreamPrompt).not.toContain("Output format:");
			expect(upstreamPrompt).not.toContain("Output compression:");
			expect(json).toMatchObject({
				background: "transparent",
				output_format: "webp",
			});
		});

		test("forwards multipart edit options upstream", async () => {
			const form = new FormData();
			form.append("model", model);
			form.append("prompt", "A blue circle");
			form.append(
				"image",
				new File([Buffer.from("hello")], "in.png", { type: "image/png" }),
			);
			form.append("background", "transparent");
			form.append("output_format", "webp");
			form.append("output_compression", "80");
			form.append("size", "1024x1024");
			form.append("quality", "low");
			form.append("moderation", "low");
			const res = await app.request("/v1/images/edits", {
				method: "POST",
				headers,
				body: form,
			});
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(upstreamRequests[0]).toMatchObject({
				...forwarded,
				size: "1024x1024",
				quality: "low",
				moderation: "low",
			});
		});

		test("returns the provider's rejection to the client", async () => {
			const message = "Transparent background is not supported for this model.";
			rejectWith = message;
			const res = await app.request("/v1/images/edits", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					model,
					prompt: "A blue circle",
					images: [{ image_url: inputImage }],
					background: "transparent",
				}),
			});
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(400);
			expect(JSON.stringify(json)).toContain(message);
			expect(upstreamRequests).toHaveLength(1);
		});

		test("leaves chat image_config values for the provider to judge", async () => {
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					model,
					messages: [{ role: "user", content: "A blue circle" }],
					image_config: {
						background: "white",
						output_format: "jpg",
						output_compression: 85.5,
					},
				}),
			});
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(upstreamRequests[0]).toMatchObject({
				background: "white",
				outputFormat: "jpg",
				outputCompression: 85.5,
			});
		});

		test("rejects an invalid multipart output_compression", async () => {
			const form = new FormData();
			form.append("model", model);
			form.append("prompt", "A blue circle");
			form.append(
				"image",
				new File([Buffer.from("hello")], "in.png", { type: "image/png" }),
			);
			form.append("output_compression", "high");
			const res = await app.request("/v1/images/edits", {
				method: "POST",
				headers,
				body: form,
			});
			expect(res.status).toBe(400);
			expect(upstreamRequests).toHaveLength(0);
		});

		test.each([
			["background", "transparent", "background", "transparent"],
			["output_format", "webp", "outputFormat", "webp"],
			["output_compression", 0, "outputCompression", "0"],
		] as const)(
			"forwards %s=%s as the only option",
			async (field, value, captured, expected) => {
				const res = await app.request("/v1/images/edits", {
					method: "POST",
					headers: { ...headers, "Content-Type": "application/json" },
					body: JSON.stringify({
						model,
						prompt: "A blue circle",
						images: [{ image_url: inputImage }],
						[field]: value,
					}),
				});
				expect(res.status).toBe(200);
				expect(upstreamRequests[0][captured]).toBe(expected);
			},
		);

		test("forwards chat image_config options on generations", async () => {
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					model,
					messages: [{ role: "user", content: "A blue circle" }],
					image_config: {
						background: "transparent",
						output_format: "webp",
						output_compression: 80,
					},
				}),
			});
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(upstreamRequests[0]).toMatchObject({
				background: "transparent",
				outputFormat: "webp",
				outputCompression: 80,
			});
		});

		test.each([
			["background", "transparent"],
			["output_format", "png"],
			["output_compression", 0],
		] as const)("records %s=%s on the log", async (field, value) => {
			const requestId = randomUUID();
			const res = await app.request("/v1/images/edits", {
				method: "POST",
				headers: {
					...headers,
					"Content-Type": "application/json",
					"x-request-id": requestId,
				},
				body: JSON.stringify({
					model,
					prompt: "A blue circle",
					images: [{ image_url: inputImage }],
					[field]: value,
				}),
			});
			expect(res.status).toBe(200);
			const log = await waitForLogByRequestId(requestId);
			expect(log.params).toMatchObject({ image_config: { [field]: value } });
		});

		test("omits the options when not requested", async () => {
			const res = await app.request("/v1/images/edits", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					model,
					prompt: "A blue circle",
					images: [{ image_url: inputImage }],
					quality: "low",
				}),
			});
			expect(res.status).toBe(200);
			expect(upstreamRequests[0].quality).toBe("low");
			expect(upstreamRequests[0].background).toBeUndefined();
			expect(upstreamRequests[0].outputFormat).toBeUndefined();
			expect(upstreamRequests[0].outputCompression).toBeUndefined();
		});

		test.each([
			[1, "UklGRgAAAABXRUJQ", "webp"],
			[2, "UklGRgAAAABXRUJQ", "webp"],
			[1, "/9j/", "jpeg"],
			[2, "/9j/", "jpeg"],
			[1, "iVBORw0KGgo", "png"],
			[1, "", "png"],
		])(
			"with n=%s labels bytes starting %s as image/%s",
			async (n, prefix, subtype) => {
				imageBase64Prefix = prefix;
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: { ...headers, "Content-Type": "application/json" },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "A blue circle" }],
						image_config: { n },
					}),
				});
				const json = await res.json();
				expect(res.status, JSON.stringify(json)).toBe(200);
				expect(json.choices[0].message.images[0].image_url.url).toMatch(
					new RegExp(`^data:image/${subtype};base64,`),
				);
			},
		);
	});

	describe.each(["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"])(
		"%s SVG output",
		(model) => {
			test("returns the SVG document and bills the SVG author", async () => {
				const requestId = randomUUID();
				const res = await app.request("/v1/images/generations", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer test-token",
						"x-request-id": requestId,
						"x-no-fallback": "true",
					},
					body: JSON.stringify({
						model: `openai/${model}`,
						prompt: "A bakery logo",
						output_format: "svg",
						svg: { model: "gpt-5.4-mini", reasoning: { effort: "low" } },
					}),
				});
				const json = await res.json();
				expect(res.status, JSON.stringify(json)).toBe(200);
				expect(upstreamRequests).toEqual([
					expect.objectContaining({
						provider: "openai",
						endpoint: "generations",
						n: 1,
						stream: undefined,
						partialImages: undefined,
						outputFormat: "svg",
						svg: { model: "gpt-5.4-mini", reasoning: { effort: "low" } },
						outputCompression: undefined,
					}),
				]);
				expect(json.output_format).toBe("svg");
				expect(json.data).toEqual([
					expect.objectContaining({ b64_json: svgBase64 }),
				]);
				const log = await waitForLogByRequestId(requestId);
				expect(log.hasError).toBe(false);
				const imageInputCost = 10 * 5e-6;
				const authorInputCost = 1000 * 0.75e-6;
				const imageOutputCost = 400 * 30e-6;
				const authorOutputCost = 2000 * 4.5e-6;
				expect(Number(log.inputCost)).toBeCloseTo(
					imageInputCost + authorInputCost,
					10,
				);
				expect(Number(log.outputCost)).toBeCloseTo(
					imageOutputCost + authorOutputCost,
					10,
				);
				expect(Number(log.cost)).toBeCloseTo(0.0218, 10);
				expect(json.usage.cost).toBeCloseTo(Number(log.cost), 6);
			});

			test("returns an SVG data URL through chat completions", async () => {
				const res = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer test-token",
						"x-no-fallback": "true",
					},
					body: JSON.stringify({
						model: `openai/${model}`,
						messages: [{ role: "user", content: "A bakery logo" }],
						image_config: {
							output_format: "svg",
							svg: { model: "gpt-5.4-mini", reasoning: { effort: "low" } },
						},
					}),
				});
				const json = await res.json();
				expect(res.status, JSON.stringify(json)).toBe(200);
				expect(upstreamRequests[0].svg).toEqual({
					model: "gpt-5.4-mini",
					reasoning: { effort: "low" },
				});
				expect(json.choices[0].message.images[0].image_url.url).toBe(
					`data:image/svg+xml;base64,${svgBase64}`,
				);
			});

			test("returns an SVG from a JSON edit", async () => {
				const requestId = randomUUID();
				const res = await app.request("/v1/images/edits", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer test-token",
						"x-request-id": requestId,
						"x-no-fallback": "true",
					},
					body: JSON.stringify({
						model: `openai/${model}`,
						prompt: "Turn this into a flat icon",
						images: [{ image_url: inputImage }],
						output_format: "svg",
						svg: { model: "gpt-5.4-mini", reasoning: { effort: "low" } },
						complexity: "low",
					}),
				});
				const json = await res.json();
				expect(res.status, JSON.stringify(json)).toBe(200);
				expect(upstreamRequests).toEqual([
					expect.objectContaining({
						endpoint: "edits",
						stream: undefined,
						outputFormat: "svg",
						complexity: "low",
						svg: { model: "gpt-5.4-mini", reasoning: { effort: "low" } },
					}),
				]);
				expect(json.output_format).toBe("svg");
				expect(json.data).toEqual([
					expect.objectContaining({ b64_json: svgBase64 }),
				]);
				const log = await waitForLogByRequestId(requestId);
				expect(log.hasError).toBe(false);
				expect(Number(log.cost)).toBeCloseTo(0.0218, 10);
			});

			test("returns an SVG from a multipart edit", async () => {
				const form = new FormData();
				form.append("model", `openai/${model}`);
				form.append("prompt", "Turn this into a flat icon");
				form.append(
					"image",
					new File([Buffer.from("hello")], "in.png", { type: "image/png" }),
				);
				form.append("output_format", "svg");
				form.append("svg[model]", "gpt-5.4-mini");
				form.append("svg[reasoning][effort]", "medium");
				const res = await app.request("/v1/images/edits", {
					method: "POST",
					headers: {
						Authorization: "Bearer test-token",
						"x-no-fallback": "true",
					},
					body: form,
				});
				const json = await res.json();
				expect(res.status, JSON.stringify(json)).toBe(200);
				expect(upstreamRequests[0]).toMatchObject({
					endpoint: "edits",
					outputFormat: "svg",
					svg: { model: "gpt-5.4-mini", reasoning: { effort: "medium" } },
				});
				expect(json.output_format).toBe("svg");
			});
		},
	);

	test.each([
		[
			"a model without SVG output",
			{ model: "openai/gpt-image-2.5-flare" },
			"does not support SVG output",
		],
		["the default model", {}, "does not support SVG output"],
		[
			"author settings on raster output",
			{
				model: "openai/gpt-image-2.6-flare",
				output_format: "png",
				svg: { model: "gpt-5.4-mini" },
			},
			"svg requires output_format=svg.",
		],
		[
			"n above 1",
			{ model: "openai/gpt-image-2.6-flare", n: 2 },
			"SVG output supports only n=1.",
		],
		[
			"output_compression",
			{ model: "openai/gpt-image-2.6-flare", output_compression: 50 },
			"output_compression is not supported with SVG output.",
		],
	])("rejects SVG output with %s", async (_case, params, message) => {
		for (const endpoint of ["generations", "edits"]) {
			const res = await app.request(`/v1/images/${endpoint}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token",
				},
				body: JSON.stringify({
					prompt: "A bakery logo",
					output_format: "svg",
					...(endpoint === "edits" && {
						images: [{ image_url: inputImage }],
					}),
					...params,
				}),
			});
			expect(res.status).toBe(400);
			expect(JSON.stringify(await res.json())).toContain(message);
		}
		expect(upstreamRequests).toHaveLength(0);
	});

	test.each(["generations", "edits", "edits-multipart"])(
		"%s logs the client safety identifier without forwarding it",
		async (endpoint) => {
			const requestId = randomUUID();
			const fields = {
				model: "openai/gpt-image-2",
				prompt: "A blue circle",
				safety_identifier: "image-end-user",
				user: "spoofed-user",
			};
			let body: string | FormData;
			if (endpoint === "edits-multipart") {
				const form = new FormData();
				for (const [key, value] of Object.entries(fields)) {
					form.append(key, value);
				}
				form.append(
					"image",
					new File([pngBytes], "in.png", { type: "image/png" }),
				);
				body = form;
			} else {
				body = JSON.stringify({
					...fields,
					...(endpoint === "edits" && { images: [{ image_url: inputImage }] }),
				});
			}
			const res = await app.request(
				`/v1/images/${endpoint === "generations" ? "generations" : "edits"}`,
				{
					method: "POST",
					headers: {
						...(typeof body === "string" && {
							"Content-Type": "application/json",
						}),
						Authorization: "Bearer test-token",
						"x-request-id": requestId,
						"x-no-fallback": "true",
					},
					body,
				},
			);
			expect(res.status, await res.text()).toBe(200);
			expect(upstreamRequests).toHaveLength(1);
			expect(upstreamRequests[0].user).toBeUndefined();
			expect(upstreamRequests[0].safetyIdentifier).toBeUndefined();
			const log = await waitForLogByRequestId(requestId);
			expect(log.params?.safety_identifier).toBe("image-end-user");
		},
	);

	test("forwards raster output_format and output_compression on generations", async () => {
		const res = await app.request("/v1/images/generations", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "openai/gpt-image-2",
				prompt: "A blue circle",
				output_format: "webp",
				output_compression: 60,
			}),
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(upstreamRequests).toEqual([
			expect.objectContaining({
				endpoint: "generations",
				outputFormat: "webp",
				outputCompression: 60,
			}),
		]);
		expect(json.output_format).toBe("webp");
	});

	test("holds image models to the org's image concurrency budget on every endpoint", async () => {
		const key = "rate_limit:org_inflight_images:org-id";
		const bodies: Record<string, Record<string, unknown>> = {
			"/v1/images/generations": { prompt: "A blue circle" },
			"/v1/responses": { input: "A blue circle", store: false },
			"/v4/ai/language-model": {
				prompt: [
					{ role: "user", content: [{ type: "text", text: "A blue circle" }] },
				],
			},
		};
		const request = (path: string) =>
			app.request(path, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token",
					"x-no-fallback": "true",
					"ai-gateway-protocol-version": "0.0.1",
					"ai-language-model-specification-version": "4",
					"ai-language-model-id": "openai/gpt-image-2",
					"ai-language-model-streaming": "false",
				},
				body: JSON.stringify({
					model: "openai/gpt-image-2",
					...(bodies[path] ?? {
						max_tokens: 1024,
						messages: [{ role: "user", content: "A blue circle" }],
					}),
				}),
			});

		// Another image request of this tier-0 org is running.
		await redisClient.zadd(key, Date.now(), "running-elsewhere");
		for (const path of [
			"/v1/images/generations",
			"/v1/chat/completions",
			"/v1/messages",
			"/v1/responses",
			"/v4/ai/language-model",
		]) {
			const res = await request(path);
			expect(res.status, path).toBe(429);
			expect(res.headers.get("Retry-After"), path).toBe("1");
			expect(res.headers.get("RateLimit-Limit"), path).toBe("1");
			expect((await res.json()).error.message).toContain(
				"Too many concurrent image generations for this organization (limit: 1)",
			);
		}
		// Streamed Anthropic errors keep the retry guidance too.
		const streamed = await app.request("/v1/messages", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "openai/gpt-image-2",
				max_tokens: 1024,
				stream: true,
				messages: [{ role: "user", content: "A blue circle" }],
			}),
		});
		expect(streamed.headers.get("Retry-After")).toBe("1");
		expect(await streamed.text()).toContain(
			"Too many concurrent image generations",
		);
		expect(upstreamRequests).toHaveLength(0);

		await redisClient.zrem(key, "running-elsewhere");
		// /v1/images forwards to chat completions in its own slot, not a second one.
		for (const path of ["/v1/images/generations", "/v1/chat/completions"]) {
			const res = await request(path);
			expect(res.status).toBe(200);
		}
		expect(upstreamRequests).toHaveLength(2);
		expect(await redisClient.zcard(key)).toBe(0);
	});

	describe.each(["openai", "azure"])("%s moderation", (provider) => {
		describe.each(["generations", "edits", "chat"])("%s", (endpoint) => {
			test.each(["auto", "low"])(
				"forwards moderation=%s upstream",
				async (moderation) => {
					const res = await app.request(
						endpoint === "chat"
							? "/v1/chat/completions"
							: `/v1/images/${endpoint}`,
						{
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								Authorization: "Bearer test-token",
								"x-no-fallback": "true",
							},
							body: JSON.stringify({
								model: `${provider}/gpt-image-2`,
								...(endpoint === "chat"
									? {
											messages: [{ role: "user", content: "A blue circle" }],
											image_config: { moderation },
										}
									: { prompt: "A blue circle", moderation }),
								...(endpoint === "edits" && {
									images: [{ image_url: inputImage }],
								}),
							}),
						},
					);
					const json = await res.json();
					expect(res.status, JSON.stringify(json)).toBe(200);
					expect(upstreamRequests).toHaveLength(1);
					expect(upstreamRequests[0]).toMatchObject({
						provider,
						endpoint: endpoint === "edits" ? "edits" : "generations",
						moderation,
					});
				},
			);
		});

		test("omits moderation when not requested", async () => {
			const res = await app.request("/v1/images/generations", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: `${provider}/gpt-image-2`,
					prompt: "A blue circle",
				}),
			});
			expect(res.status).toBe(200);
			expect(upstreamRequests[0].moderation).toBeUndefined();
		});

		test("rejects an unsupported moderation value", async () => {
			const res = await app.request("/v1/images/generations", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token",
				},
				body: JSON.stringify({
					model: `${provider}/gpt-image-2`,
					prompt: "A blue circle",
					moderation: "strict",
				}),
			});
			expect(res.status).toBe(400);
			expect(upstreamRequests).toHaveLength(0);
		});
	});

	describe.each(["generations", "edits"] as const)("%s", (endpoint) => {
		describe.each(["openai", "azure"])("%s", (provider) => {
			test.each([undefined, 1, 4, 10])(
				"returns images with n=%s",
				async (n) => {
					await requestImages(endpoint, provider, n);
					expect(upstreamRequests).toEqual([
						{
							provider,
							endpoint,
							n: n ?? 1,
							stream:
								(n ?? 1) > 1 ? undefined : endpoint === "edits" ? "True" : true,
							partialImages:
								(n ?? 1) > 1 ? undefined : endpoint === "edits" ? "1" : 1,
						},
					]);
				},
			);
		});

		test("returns the final image from a forced CR-only stream", async () => {
			streamSeparator = "\r\r";
			await requestImages(endpoint, "openai", 1);
			expect(upstreamRequests[0].partialImages).toBeDefined();
		});

		test.each([1, 4])("preserves n=%s after provider fallback", async (n) => {
			failOpenai = true;
			await harness.setRoutingMetrics("gpt-image-2", "openai", {
				uptime: 100,
				latency: 1,
				throughput: 1000,
			});
			await harness.setRoutingMetrics("gpt-image-2", "azure", {
				uptime: 99,
				latency: 1000,
				throughput: 10,
			});
			await requestImages(endpoint, "openai", n, true);
			expect(upstreamRequests.map((request) => request.provider)).toEqual([
				"openai",
				"azure",
			]);
			for (const request of upstreamRequests) {
				expect(request).toMatchObject({
					endpoint,
					n,
					stream: n > 1 ? undefined : endpoint === "edits" ? "True" : true,
					partialImages: n > 1 ? undefined : endpoint === "edits" ? "1" : 1,
				});
			}
		});
	});

	describe.each(["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"])(
		"%s complexity",
		(model) => {
			describe.each(["generations", "edits", "multipart", "chat"])(
				"%s",
				(endpoint) => {
					test.each(["low", "medium", "high", undefined, "invalid"])(
						"handles complexity=%s",
						async (complexity) => {
							const headers = {
								Authorization: "Bearer test-token",
								"x-no-fallback": "true",
							};
							const form = new FormData();
							form.set("model", `openai/${model}`);
							form.set("prompt", "Change the background");
							form.set(
								"image",
								new File([pngBytes], "image.png", { type: "image/png" }),
							);
							if (complexity !== undefined) {
								form.set("complexity", complexity);
							}
							const res = await app.request(
								endpoint === "chat"
									? "/v1/chat/completions"
									: `/v1/images/${endpoint === "multipart" ? "edits" : endpoint}`,
								{
									method: "POST",
									headers:
										endpoint === "multipart"
											? headers
											: { ...headers, "Content-Type": "application/json" },
									body:
										endpoint === "multipart"
											? form
											: JSON.stringify({
													model: `openai/${model}`,
													...(endpoint === "chat"
														? {
																messages: [
																	{
																		role: "user",
																		content: "Change the background",
																	},
																],
																image_config: { complexity },
															}
														: { prompt: "Change the background", complexity }),
													...(endpoint === "edits" && {
														images: [{ image_url: inputImage }],
													}),
												}),
								},
							);
							const json = await res.json();
							expect(res.status, JSON.stringify(json)).toBe(
								complexity === "invalid" ? 400 : 200,
							);
							if (complexity === "invalid") {
								expect(upstreamRequests).toHaveLength(0);
								return;
							}
							expect(upstreamRequests).toHaveLength(1);
							expect(upstreamRequests[0].complexity).toBe(complexity);
						},
					);
				},
			);
		},
	);

	describe.each(["generations", "edits", "multipart", "chat"])(
		"GIF %s",
		(endpoint) => {
			test.each(["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"])(
				"forwards animation settings for %s",
				async (model) => {
					const form = new FormData();
					for (const [key, value] of Object.entries({
						model: `openai/${model}`,
						prompt: "Animate a circle",
						output_format: "gif",
						frame_count: "2",
						frame_duration_ms: "20",
					})) {
						form.set(key, value);
					}
					form.set(
						"image",
						new File([pngBytes], "image.png", { type: "image/png" }),
					);
					const res = await app.request(
						endpoint === "chat"
							? "/v1/chat/completions"
							: `/v1/images/${endpoint === "multipart" ? "edits" : endpoint}`,
						{
							method: "POST",
							headers: {
								Authorization: "Bearer test-token",
								"x-no-fallback": "true",
								...(endpoint !== "multipart" && {
									"Content-Type": "application/json",
								}),
							},
							body:
								endpoint === "multipart"
									? form
									: JSON.stringify({
											model: `openai/${model}`,
											...(endpoint === "chat"
												? {
														messages: [
															{ role: "user", content: "Animate a circle" },
														],
														image_config: {
															output_format: "gif",
															frame_count: 2,
															frame_duration_ms: 20,
														},
													}
												: {
														prompt: "Animate a circle",
														output_format: "gif",
														frame_count: 2,
														frame_duration_ms: 20,
													}),
											...(endpoint === "edits" && {
												images: [{ image_url: inputImage }],
											}),
										}),
						},
					);
					const json = await res.json();
					expect(res.status, JSON.stringify(json)).toBe(200);
					expect(upstreamRequests).toHaveLength(1);
					expect(upstreamRequests[0]).toMatchObject({
						outputFormat: "gif",
						frameCount:
							endpoint === "edits" || endpoint === "multipart" ? "2" : 2,
						frameDuration:
							endpoint === "edits" || endpoint === "multipart" ? "20" : 20,
						stream: undefined,
						partialImages: undefined,
					});
					if (endpoint === "chat") {
						expect(json.choices[0].message.images[0].image_url.url).toBe(
							`data:image/gif;base64,${gifBase64}`,
						);
					} else {
						expect(json.data[0].b64_json).toBe(gifBase64);
						expect(json.output_format).toBe("gif");
					}
				},
			);
		},
	);
	test.each(["json", "multipart"])(
		"forwards %s markup as a separate PNG",
		async (format) => {
			const form = new FormData();
			form.set("model", "openai/gpt-image-2.6-flare");
			form.set("prompt", "Edit the circled region");
			form.set(
				"image",
				new File([pngBytes], "image.png", { type: "image/png" }),
			);
			form.set(
				"markup",
				new File([pngBytes], "markup.png", { type: "image/png" }),
			);
			const res = await app.request("/v1/images/edits", {
				method: "POST",
				headers: {
					Authorization: "Bearer test-token",
					"x-no-fallback": "true",
					...(format === "json" && { "Content-Type": "application/json" }),
				},
				body:
					format === "multipart"
						? form
						: JSON.stringify({
								model: "openai/gpt-image-2.6-flare",
								prompt: "Edit the circled region",
								images: [{ image_url: inputImage }],
								markup: {
									image_url: `data:image/png;base64,${pngBytes.toString("base64")}`,
								},
							}),
			});
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(upstreamRequests).toHaveLength(1);
			expect(upstreamRequests[0].markup).toBeInstanceOf(Blob);
			const blob = upstreamRequests[0].markup as Blob;
			expect(blob.type).toBe("image/png");
			expect(Buffer.from(await blob.arrayBuffer())).toEqual(pngBytes);
		},
	);

	test.each([
		{ frame_count: 1 },
		{ frame_count: 17 },
		{ frame_count: 2.5 },
		{ frame_duration_ms: 19 },
		{ frame_duration_ms: 2001 },
		{ frame_duration_ms: 20.5 },
		{ output_compression: 80 },
		{ output_format: "png", frame_count: 2 },
	])("rejects invalid GIF options %j", async (options) => {
		for (const endpoint of ["generations", "edits"]) {
			const res = await app.request(`/v1/images/${endpoint}`, {
				method: "POST",
				headers: {
					Authorization: "Bearer test-token",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: "openai/gpt-image-2.6-flare",
					prompt: "Animate a circle",
					output_format: "gif",
					...options,
					...(endpoint === "edits" && { images: [{ image_url: inputImage }] }),
				}),
			});
			expect(res.status, await res.text()).toBe(400);
		}
		expect(upstreamRequests).toHaveLength(0);
	});
	test("leaves GIF timing defaults to the provider", async () => {
		const res = await app.request("/v1/images/generations", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: "openai/gpt-image-2.6-flare",
				prompt: "Animate a circle",
				output_format: "gif",
			}),
		});
		expect(res.status, await res.text()).toBe(200);
		expect(upstreamRequests[0].frameCount).toBeUndefined();
		expect(upstreamRequests[0].frameDuration).toBeUndefined();
	});
	test("rejects unsafe markup URLs before any upstream request", async () => {
		const res = await app.request("/v1/images/edits", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: "openai/gpt-image-2.6-flare",
				prompt: "Edit the circled region",
				images: [{ image_url: inputImage }],
				markup: { image_url: "https://127.0.0.1/markup.png" },
			}),
		});
		expect(res.status, await res.text()).toBe(400);
		expect(upstreamRequests).toHaveLength(0);
	});
});

describe("image service tiers", () => {
	const harness = createGatewayApiTestHarness();
	const upstreamBodies: Array<Record<string, unknown>> = [];
	let textOnly = false;
	let imageBytes = pngBytes;

	beforeEach(async () => {
		upstreamBodies.length = 0;
		textOnly = false;
		imageBytes = pngBytes;
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Test API Key",
		});
		for (const provider of ["openai", "google-ai-studio"]) {
			const id = `provider-key-${provider}`;
			await db.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage("test-token", id, "org-id"),
				provider,
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			});
		}

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (!url.href.startsWith(harness.mockServerUrl)) {
				return await originalFetch(input, init);
			}
			upstreamBodies.push(JSON.parse(String(init?.body)));
			return Response.json(
				{
					candidates: [
						{
							content: {
								parts: textOnly
									? [{ text: "I cannot draw that." }]
									: [
											{
												inlineData: {
													mimeType: "image/png",
													data: imageBytes.toString("base64"),
												},
											},
										],
								role: "model",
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
				},
				{ headers: { "x-gemini-service-tier": "flex" } },
			);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe.each(["generations", "edits"])("%s", (endpoint) => {
		const requestImages = (
			model: string,
			service_tier: string,
			requestId = randomUUID(),
		) =>
			app.request(`/v1/images/${endpoint}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token",
					"x-request-id": requestId,
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model,
					prompt: "A blue circle",
					service_tier,
					...(endpoint === "edits" && {
						images: [{ image_url: inputImage }],
					}),
				}),
			});

		test("forwards flex to Google AI Studio", async () => {
			const requestId = randomUUID();
			const res = await requestImages(
				"google-ai-studio/gemini-3-pro-image",
				"flex",
				requestId,
			);
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(res.headers.get("x-request-id")).toBe(requestId);
			expect(json.data).toHaveLength(1);
			expect(upstreamBodies).toHaveLength(1);
			expect(upstreamBodies[0].service_tier).toBe("flex");
			const log = await waitForLogByRequestId(requestId);
			expect(log.hasError).toBe(false);
			expect(log.requestedServiceTier).toBe("flex");
			expect(log.usedServiceTier).toBe("flex");
		});

		test("returns 500 when the model replies without an image", async () => {
			textOnly = true;
			const errorSpy = vi.spyOn(logger, "error");
			const res = await requestImages(
				"google-ai-studio/gemini-3-pro-image",
				"flex",
			);
			const json = await res.json();
			expect(res.status, JSON.stringify(json)).toBe(500);
			expect(JSON.stringify(json)).toContain(
				"The model did not generate any images",
			);
			expect(errorSpy).not.toHaveBeenCalled();
		});

		test("rejects a tier the pinned mapping does not offer", async () => {
			const res = await requestImages("openai/gpt-image-2", "flex");
			const json = await res.json();
			expect(res.status).toBe(400);
			expect(JSON.stringify(json)).toContain(
				"Service tier 'flex' is not available for model openai/gpt-image-2",
			);
			expect(upstreamBodies).toHaveLength(0);
		});
	});

	test("reports the delivered format when the provider ignores output options", async () => {
		const res = await app.request("/v1/images/edits", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-3-pro-image",
				prompt: "A blue circle",
				images: [{ image_url: inputImage }],
				background: "transparent",
				output_format: "webp",
			}),
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.background).toBeUndefined();
		expect(json.output_format).toBe("png");
		expect(Object.keys(json.data[0]).sort()).toEqual([
			"b64_json",
			"revised_prompt",
		]);
		expect(JSON.stringify(upstreamBodies[0])).toContain(
			"Background: transparent.",
		);
	});

	test("reports the format of the returned bytes, not the declared type", async () => {
		imageBytes = jpegBytes;
		const res = await app.request("/v1/images/edits", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-3-pro-image",
				prompt: "A blue circle",
				images: [{ image_url: inputImage }],
				background: "transparent",
				output_format: "webp",
			}),
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.output_format).toBe("jpeg");
	});
});
const gifBase64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

describe("image key rotation", () => {
	const harness = createGatewayApiTestHarness();
	const usedKeys: string[] = [];

	beforeEach(async () => {
		usedKeys.length = 0;
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Test API Key",
		});
		for (const [id, token, createdAt] of [
			["provider-key-revoked", "revoked-key", "2026-01-01T00:00:00Z"],
			["provider-key-live", "live-key", "2026-01-02T00:00:00Z"],
		]) {
			await db.insert(tables.providerKey).values({
				id,
				createdAt: new Date(createdAt),
				...encryptProviderKeyForStorage(token, id, "org-id"),
				provider: "google-ai-studio",
				organizationId: "org-id",
				baseUrl: harness.mockServerUrl,
			});
		}

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (!url.href.startsWith(harness.mockServerUrl)) {
				return await originalFetch(input, init);
			}
			const key =
				url.searchParams.get("key") ??
				new Headers(init?.headers).get("x-goog-api-key") ??
				"";
			usedKeys.push(key);
			if (key === "revoked-key") {
				return Response.json(
					{
						error: {
							code: 401,
							message: "API key not valid. Please pass a valid API key.",
							status: "UNAUTHENTICATED",
						},
					},
					{ status: 401 },
				);
			}
			return Response.json({
				candidates: [
					{
						content: {
							parts: [
								{
									inlineData: {
										mimeType: "image/png",
										data: pngBytes.toString("base64"),
									},
								},
							],
							role: "model",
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

	test("retries a revoked key on the next key of the same provider", async () => {
		const res = await app.request("/v1/images/generations", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-3-pro-image",
				prompt: "A blue circle",
			}),
		});
		const json = await res.json();
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.data).toHaveLength(1);
		expect(usedKeys).toEqual(["revoked-key", "live-key"]);
	});
});

describe("Nano Banana 3 native output options", () => {
	const harness = createGatewayApiTestHarness();
	const upstreamBodies: any[] = [];

	beforeEach(async () => {
		upstreamBodies.length = 0;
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
				"google-key",
				"provider-key-google",
				"org-id",
			),
			provider: "google-ai-studio",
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
			const body = JSON.parse(String(init?.body));
			upstreamBodies.push(body);
			const parts = [
				{
					inlineData: {
						mimeType: "image/png",
						data: pngBytes.toString("base64"),
					},
				},
			];
			if (body.generationConfig?.imageConfig?.task === "SVG_LAYERING") {
				parts.push({
					inlineData: { mimeType: "image/svg+xml", data: svgBase64 },
				});
			}
			return Response.json({
				candidates: [
					{
						content: { parts, role: "model" },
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

	const generate = async (body: Record<string, unknown>) => {
		const res = await app.request("/v1/images/generations", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-nano-banana-3",
				prompt: "A jazz festival poster",
				...body,
			}),
		});
		return { res, json: await res.json() };
	};

	test("asks Google for a transparent background", async () => {
		const { res, json } = await generate({
			background: "transparent",
			size: "8K",
		});
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(upstreamBodies[0].generationConfig.imageConfig).toEqual({
			imageSize: "8K",
			background: "TRANSPARENT",
		});
	});

	test("returns the layered SVG document, not its raster preview", async () => {
		const { res, json } = await generate({ output_format: "svg" });
		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(upstreamBodies[0].generationConfig.imageConfig).toEqual({
			task: "SVG_LAYERING",
		});
		expect(json.output_format).toBe("svg");
		expect(json.data).toHaveLength(1);
		expect(json.data[0].b64_json).toBe(svgBase64);
	});
});

describe("SVG-only models", () => {
	const harness = createGatewayApiTestHarness();
	const svg = Buffer.from(svgBase64, "base64").toString("utf8");
	const upstreamBodies: any[] = [];
	const upstreamKeys: (string | null)[] = [];
	let failUpstream = 0;

	beforeEach(async () => {
		upstreamBodies.length = 0;
		upstreamKeys.length = 0;
		failUpstream = 0;
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Test API Key",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-quiver",
			...encryptProviderKeyForStorage(
				"quiver-key",
				"provider-key-quiver",
				"org-id",
			),
			provider: "quiver",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});

		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(
				typeof input === "string" || input instanceof URL ? input : input.url,
			);
			if (
				!url.href.startsWith(harness.mockServerUrl) &&
				url.host !== "api.quiver.ai"
			) {
				return await originalFetch(input, init);
			}
			upstreamKeys.push(new Headers(init?.headers).get("authorization"));
			upstreamBodies.push(JSON.parse(String(init?.body)));
			if (failUpstream > 0) {
				failUpstream--;
				return new Response("{}", { status: 500 });
			}
			const message = (phase: string, text: string) => ({
				type: "message",
				role: "assistant",
				phase,
				content: [{ type: "output_text", text }],
			});
			return Response.json({
				id: "resp_1",
				object: "response",
				created_at: 1,
				status: "completed",
				model: "arrow-2.5",
				output: [
					message("commentary", "Drawing the icon."),
					message("final_answer", `\`\`\`svg\n${svg}\n\`\`\``),
				],
				usage: { input_tokens: 10, output_tokens: 100, total_tokens: 110 },
			});
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	const post = async (path: string, body: Record<string, unknown>) => {
		const res = await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({ model: "quiver/arrow-2.5", ...body }),
		});
		return { res, json: await res.json() };
	};

	test("returns SVG without being asked for the format", async () => {
		const { res, json } = await post("/v1/images/generations", {
			prompt: "A cat icon",
			size: "1536x1024",
			quality: "low",
			background: "transparent",
		});

		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.output_format).toBe("svg");
		expect(json.data).toHaveLength(1);
		expect(json.data[0].b64_json).toBe(svgBase64);
		expect(upstreamBodies[0].reasoning.effort).toBe("low");
		const sent = JSON.stringify(upstreamBodies[0].input);
		expect(sent).toContain("0 0 1536 1024");
		expect(sent).toContain("Background: transparent.");
	});

	test("edits an existing SVG from its source", async () => {
		const { res, json } = await post("/v1/images/edits", {
			prompt: "Make it green",
			images: [{ image_url: `data:image/svg+xml;base64,${svgBase64}` }],
		});

		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.output_format).toBe("svg");
		expect(json.data[0].b64_json).toBe(svgBase64);
		const parts = upstreamBodies[0].input[0].content;
		expect(parts[0].text).toContain(svg);
		expect(JSON.stringify(parts)).not.toContain("input_image");
	});

	test("returns the drawing as text and as an image in chat", async () => {
		const { res, json } = await post("/v1/chat/completions", {
			messages: [{ role: "user", content: "A cat icon" }],
		});

		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(json.choices[0].message.content).toContain(svg);
		expect(json.choices[0].message.images).toEqual([
			{
				type: "image_url",
				image_url: { url: `data:image/svg+xml;base64,${svgBase64}` },
			},
		]);
	});

	test("returns the code only on the Responses API", async () => {
		const { res, json } = await post("/v1/responses", { input: "A cat icon" });

		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(JSON.stringify(json.output)).toContain("circle r=");
		expect(
			json.output.map((item: { type: string }) => item.type),
		).not.toContain("image_generation_call");
	});

	describe("with training on prompts blocked", () => {
		const chat = { messages: [{ role: "user", content: "A cat icon" }] };

		beforeEach(async () => {
			vi.stubEnv("LLM_QUIVER_API_KEY", "managed-key");
			await db
				.update(tables.organization)
				.set({
					providerCompliancePolicy: { enabled: true, blockApiTraining: true },
				})
				.where(eq(tables.organization.id, "org-id"));
		});

		test("serves credits projects on the managed key", async () => {
			await harness.setProjectMode("credits");
			const { res, json } = await post("/v1/chat/completions", chat);

			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(upstreamKeys).toEqual(["Bearer managed-key"]);
		});

		test("serves hybrid projects without an own key on the managed key", async () => {
			await harness.setProjectMode("hybrid");
			await db.delete(tables.providerKey);
			const { res, json } = await post("/v1/chat/completions", chat);

			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(upstreamKeys).toEqual(["Bearer managed-key"]);
		});

		describe("with an own key added after admission", () => {
			beforeEach(() => {
				vi.mocked(findActiveProviderKeys).mockImplementation(async () => []);
			});

			afterEach(async () => {
				const original = await vi.importActual<typeof CachedQueries>(
					"./lib/cached-queries.js",
				);
				vi.mocked(findActiveProviderKeys).mockImplementation(
					original.findActiveProviderKeys,
				);
			});

			describe.each([
				["the organization", false],
				["the organization and the API key", true],
			])("under a policy on %s", (_, keyPolicy) => {
				beforeEach(async () => {
					if (keyPolicy) {
						await db
							.update(tables.apiKey)
							.set({ providerCompliancePolicy: { enabled: true } })
							.where(eq(tables.apiKey.id, "token-id"));
					}
				});

				test("retries hybrid projects on managed keys only", async () => {
					vi.stubEnv("LLM_QUIVER_API_KEY", "managed-key,managed-key-2");
					await harness.setProjectMode("hybrid");
					failUpstream = 1;
					const { res, json } = await post("/v1/chat/completions", chat);

					expect(res.status, JSON.stringify(json)).toBe(200);
					expect(new Set(upstreamKeys)).toEqual(
						new Set(["Bearer managed-key", "Bearer managed-key-2"]),
					);
				});

				test("refuses it in api-keys mode", async () => {
					await harness.setProjectMode("api-keys");
					const { res, json } = await post("/v1/chat/completions", chat);

					expect(res.status, JSON.stringify(json)).toBe(403);
					expect(JSON.stringify(json)).toContain("your own QuiverAI key");
					expect(upstreamKeys).toEqual([]);
				});
			});

			test("leaves it out of the logged key candidates", async () => {
				await harness.setProjectMode("hybrid");
				const { res } = await post("/v1/chat/completions", chat);
				const log = await waitForLogByRequestId(
					res.headers.get("x-request-id")!,
				);

				expect(log.routingMetadata).toBeTruthy();
				expect(log.routingMetadata?.eligibleProviderKeys).toBeUndefined();
			});
		});

		test("names the own key when smart routing has only Arrow", async () => {
			await harness.setProjectMode("hybrid");
			await db
				.update(tables.organization)
				.set({
					plan: "enterprise",
					smartRoutingConfig: { classifier: "none", models: ["arrow-2.5"] },
				})
				.where(eq(tables.organization.id, "org-id"));
			const { res, json } = await post("/v1/chat/completions", {
				...chat,
				model: "smart",
			});

			expect(res.status, JSON.stringify(json)).toBe(403);
			expect(JSON.stringify(json)).toContain("your own QuiverAI key");
			expect(upstreamKeys).toEqual([]);
		});

		test("ignores an own key that may not serve the model", async () => {
			await harness.setProjectMode("hybrid");
			await db.update(tables.providerKey).set({ allowedModels: ["arrow-2"] });
			const { res, json } = await post("/v1/chat/completions", chat);

			expect(res.status, JSON.stringify(json)).toBe(200);
			expect(upstreamKeys).toEqual(["Bearer managed-key"]);
		});

		test.each([
			["api-keys", "/v1/chat/completions", chat],
			["hybrid", "/v1/chat/completions", chat],
			["hybrid", "/v1/chat/completions", { ...chat, model: "arrow-2.5" }],
			["hybrid", "/v1/chat/completions", { ...chat, stream: true }],
			["api-keys", "/v1/images/generations", { prompt: "A cat icon" }],
			["api-keys", "/v1/responses", { input: "A cat icon" }],
			["api-keys", "/v1/messages", { ...chat, max_tokens: 100 }],
		] as const)(
			"refuses the own key in %s mode on %s with %j",
			async (mode, path, body) => {
				await harness.setProjectMode(mode);
				const { res, json } = await post(path, body);

				expect(res.status, JSON.stringify(json)).toBe(403);
				expect(JSON.stringify(json)).toContain("your own QuiverAI key");
				expect(upstreamBodies).toHaveLength(0);
			},
		);

		test("applies a policy set on the API key", async () => {
			await db
				.update(tables.organization)
				.set({ providerCompliancePolicy: null });
			await db.update(tables.apiKey).set({
				providerCompliancePolicy: { enabled: true, blockApiTraining: true },
			});
			const { res, json } = await post("/v1/chat/completions", chat);

			expect(res.status, JSON.stringify(json)).toBe(403);
			expect(upstreamBodies).toHaveLength(0);
		});
	});

	test("uses the own key while training is not blocked", async () => {
		vi.stubEnv("LLM_QUIVER_API_KEY", "managed-key");
		await harness.setProjectMode("hybrid");
		const { res, json } = await post("/v1/chat/completions", {
			messages: [{ role: "user", content: "A cat icon" }],
		});

		expect(res.status, JSON.stringify(json)).toBe(200);
		expect(upstreamKeys).toEqual(["Bearer quiver-key"]);
	});

	test.each([
		[{ output_format: "png" }, "returns only SVG"],
		[{ n: 2 }, "SVG output supports only n=1."],
	])("rejects %j", async (params, message) => {
		const { res, json } = await post("/v1/images/generations", {
			prompt: "A cat icon",
			...params,
		});

		expect(res.status).toBe(400);
		expect(JSON.stringify(json)).toContain(message);
		expect(upstreamBodies).toHaveLength(0);
	});
});
