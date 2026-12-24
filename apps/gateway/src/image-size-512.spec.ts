import { createServer } from "node:http";

import { Decimal } from "decimal.js";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { estimateMaxRequestCostUsd } from "./lib/spend-reservation.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

import type { Server } from "node:http";

const textCost = (tokens: number) => new Decimal(tokens).times("3e-6");
const imageCost = (tokens: number) => new Decimal(tokens).times("60e-6");

const wait = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

// `512` is Google's name for our `0.5K`: the same image, so the same bill.
describe("the smallest Gemini image size by either name", () => {
	createGatewayApiTestHarness();
	let upstream: Server;
	let upstreamUrl = "";
	let usage: Record<string, unknown> = {};
	// Leaves the stream open after its only event.
	let holdOpen = false;
	let sent = () => {};
	let sentSize: unknown;
	let model = "";

	beforeAll(async () => {
		upstream = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				sentSize = JSON.parse(Buffer.concat(chunks).toString()).generationConfig
					?.imageConfig?.imageSize;
				const reply = {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										inlineData: {
											mimeType: "image/png",
											data: Buffer.alloc(3000).toString("base64"),
										},
									},
								],
							},
							...(holdOpen ? {} : { finishReason: "STOP" }),
						},
					],
					usageMetadata: usage,
				};
				if (!req.url?.includes("streamGenerateContent")) {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify(reply));
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(`data: ${JSON.stringify(reply)}\n\n`);
				if (holdOpen) {
					setTimeout(() => sent(), 150);
				} else {
					res.end();
				}
			});
		});
		await new Promise<void>((resolve) => {
			upstream.listen(0, "127.0.0.1", resolve);
		});
		const address = upstream.address();
		if (!address || typeof address === "string") {
			throw new Error("expected a TCP address");
		}
		upstreamUrl = `http://127.0.0.1:${address.port}`;
	});

	afterAll(() => {
		upstream.closeAllConnections();
		upstream.close();
	});

	beforeEach(async () => {
		holdOpen = false;
		sentSize = undefined;
		model = "gemini-3.1-flash-image";
		await db.insert(tables.apiKey).values({
			id: "token-id-size",
			...hashApiKeyForStorage("real-token-size"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "size-google-ai-studio",
			...encryptProviderKeyForStorage(
				"test-key",
				"size-google-ai-studio",
				"org-id",
			),
			provider: "google-ai-studio",
			organizationId: "org-id",
			baseUrl: upstreamUrl,
		});
	});

	const post = (path: string, body: object, signal?: AbortSignal) =>
		app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-size",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				model: `google-ai-studio/${model}`,
				...body,
			}),
			signal,
		});

	const chat = (size: string, stream: boolean, signal?: AbortSignal) =>
		post(
			"/v1/chat/completions",
			{
				stream,
				messages: [{ role: "user", content: "a cat" }],
				image_config: { image_size: size },
			},
			signal,
		);

	const kinds: Record<string, (size: string) => Promise<void>> = {
		"whole answer": async (size) => {
			const res = await chat(size, false);
			expect(res.status).toBe(200);
			await res.text();
		},
		"answer of the images endpoint": async (size) => {
			const res = await post("/v1/images/generations", {
				prompt: "a cat",
				size,
			});
			expect(res.status).toBe(200);
			await res.text();
		},
		stream: async (size) => {
			const res = await chat(size, true);
			expect(res.status).toBe(200);
			await res.text();
		},
		"canceled stream": async (size) => {
			holdOpen = true;
			const allSent = new Promise<void>((resolve) => {
				sent = resolve;
			});
			const abort = new AbortController();
			const res = await chat(size, true, abort.signal);
			expect(res.status).toBe(200);
			const rest = res.text();
			await allSent;
			abort.abort();
			// fetch can miss an abort while a body is in transit.
			await Promise.race([rest, wait(500)]);
			upstream.closeAllConnections();
			await rest;
		},
	};

	async function logOf(kind: string, size: string) {
		await kinds[kind](size);
		const logs = await waitForLogs(1);
		expect(logs).toHaveLength(1);
		expect(logs[0].canceled ?? false).toBe(kind === "canceled stream");
		return logs[0];
	}

	const cases = Object.keys(kinds).flatMap((kind) =>
		(
			[
				["0.5K", 747, "512"],
				["512", 747, "512"],
				["1K", 1120, "1K"],
				["2K", 1680, "2K"],
				["4K", 2520, "4K"],
			] as const
		).map(([size, tokens, upstreamSize]) => ({
			kind,
			size,
			tokens,
			upstreamSize,
		})),
	);

	test.each(cases)(
		"$kind of $size: bills $tokens tokens without a report",
		async ({ kind, size, tokens, upstreamSize }) => {
			// The output count covers the image; no part of it is reported as image.
			usage = {
				promptTokenCount: 1000,
				candidatesTokenCount: 3000,
				totalTokenCount: 4000,
			};
			const log = await logOf(kind, size);
			expect(sentSize).toBe(upstreamSize);
			expect(log.imageOutputTokens).toBe(String(tokens));
			expect(log.imageOutputCost).toBeCloseTo(imageCost(tokens).toNumber(), 10);
			const textTokens = Number(log.completionTokens) - tokens;
			expect(log.outputCost).toBeCloseTo(
				textCost(textTokens).plus(imageCost(tokens)).toNumber(),
				10,
			);
		},
	);

	test.each(
		Object.keys(kinds).flatMap((kind) =>
			["0.5K", "512"].map((size) => ({ kind, size })),
		),
	)("$kind of $size: bills what is reported", async ({ kind, size }) => {
		usage = {
			promptTokenCount: 1000,
			candidatesTokenCount: 1120,
			totalTokenCount: 2120,
			candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
		};
		const log = await logOf(kind, size);
		expect(log.imageOutputTokens).toBe("1120");
		expect(log.imageOutputCost).toBeCloseTo(imageCost(1120).toNumber(), 10);
	});

	test("holds the same estimate before the request", async () => {
		const estimate = (imageSize: string) =>
			estimateMaxRequestCostUsd({
				model: "gemini-3.1-flash-image",
				provider: "google-ai-studio",
				region: null,
				organizationId: "org-id",
				promptTokens: 0,
				maxOutputTokens: 747,
				outputImageCount: 1,
				imageSize,
			});
		expect(await estimate("0.5K")).toBeCloseTo(imageCost(747).toNumber(), 10);
		expect(await estimate("512")).toBeCloseTo(imageCost(747).toNumber(), 10);
		expect(await estimate("1K")).toBeCloseTo(imageCost(1120).toNumber(), 10);
	});

	test.each(Object.keys(kinds))("%s of 512: logs 0.5K", async (kind) => {
		usage = { promptTokenCount: 1000, totalTokenCount: 1000 };
		const log = await logOf(kind, "512");
		expect(log.params).toMatchObject({ image_config: { image_size: "0.5K" } });
	});

	// Models without a 0.5K size: Google gets the size as sent.
	test.each(
		Object.keys(kinds).flatMap((kind) => [
			{ kind, id: "gemini-3-pro-image", tokens: 1120, price: "120e-6" },
			{ kind, id: "gemini-2.5-flash-image", tokens: 1290, price: "30e-6" },
		]),
	)(
		"$kind of 512 on $id: passes it on at the model's default",
		async ({ kind, id, tokens, price }) => {
			model = id;
			usage = {
				promptTokenCount: 1000,
				candidatesTokenCount: 3000,
				totalTokenCount: 4000,
			};
			const log = await logOf(kind, "512");
			expect(sentSize).toBe("512");
			expect(log.imageOutputTokens).toBe(String(tokens));
			expect(log.imageOutputCost).toBeCloseTo(
				new Decimal(tokens).times(price).toNumber(),
				10,
			);
			expect(log.params).toMatchObject({ image_config: { image_size: "512" } });
		},
	);
});
