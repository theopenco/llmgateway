import { once } from "node:events";
import { createServer } from "node:http";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	test,
	vi,
} from "vitest";

import { app } from "@/app.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import type { AddressInfo } from "node:net";

const MEGABYTE = 1024 * 1024;
const IMAGE = Buffer.alloc(MEGABYTE, 1);
const harness = createGatewayApiTestHarness();
let downloads = 0;

const imageUrls = (count: number) =>
	Array.from({ length: count }, (_, index) => `${origin()}/image/${index}`);

// Answers as a customer's provider, or as fal, and serves the images it lists.
const server = createServer((request, response) => {
	request.resume();
	if (request.url!.startsWith("/image/")) {
		downloads++;
		response.writeHead(200, { "content-type": "image/png" });
		response.end(IMAGE);
		return;
	}
	response.writeHead(200, { "content-type": "application/json" });
	if (request.url!.startsWith("/fal-ai/")) {
		response.end(
			JSON.stringify({ images: imageUrls(10).map((url) => ({ url })) }),
		);
		return;
	}
	response.end(
		JSON.stringify({
			id: "chatcmpl-1",
			object: "chat.completion",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: "Here.",
						images: imageUrls(40).map((url) => ({
							type: "image_url",
							image_url: { url },
						})),
					},
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		}),
	);
});

function origin() {
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
	downloads = 0;
	vi.stubEnv("MAX_STREAMING_BUFFER_MB", "3");
	await harness.setOrganizationPlan("enterprise");
	await db.insert(tables.apiKey).values({
		id: "tenant-key",
		...hashApiKeyForStorage("tenant-token"),
		projectId: "project-id",
		createdBy: "user-id",
		description: "Tenant key",
	});
	await db.insert(tables.providerKey).values({
		id: "tenant-provider",
		...encryptProviderKeyForStorage("secret", "tenant-provider", "org-id"),
		provider: "custom",
		name: "tenant",
		organizationId: "org-id",
		baseUrl: origin(),
	});
});

afterEach(() => {
	vi.unstubAllEnvs();
});

async function generate(model: string) {
	const response = await app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			Authorization: "Bearer tenant-token",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			model,
			messages: [{ role: "user", content: "Paint" }],
		}),
	});
	const body = await response.json();
	expect(response.status, JSON.stringify(body).slice(0, 500)).toBe(200);
	const [log] = await waitForLogs(1);
	return {
		images: body.choices[0].message.images,
		inline: log.content!.split("\n").map((url) => url.slice(0, 14)),
	};
}

test("a customer's provider gets a bounded number and size of images in", async () => {
	const { images, inline } = await generate("tenant/painter");
	expect(images).toHaveLength(16);
	expect(downloads).toBeLessThanOrEqual(16);
	expect(inline).toEqual(Array(3).fill("data:image/png"));
});

test("a provider of the operator keeps all its images", async () => {
	await harness.setProjectMode("credits");
	vi.stubEnv("LLM_FAL_AI_API_KEY", "operator-secret");
	vi.stubEnv("LLM_FAL_AI_BASE_URL", origin());
	const { inline } = await generate("fal-ai/flux-2-klein-4b");
	expect(inline).toEqual(Array(10).fill("data:image/png"));
});
