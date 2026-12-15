import { randomUUID } from "node:crypto";

import { beforeEach, describe, expect, test } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogByRequestId } from "./test-utils/test-helpers.js";

const MODEL = "openai/gpt-4o-mini";

const endpoints = [
	{
		path: "/v1/chat/completions",
		body: (stream: boolean) => ({
			model: MODEL,
			stream,
			messages: [{ role: "user", content: "Hello" }],
		}),
	},
	{
		path: "/v1/messages",
		body: (stream: boolean) => ({
			model: MODEL,
			stream,
			max_tokens: 16,
			messages: [{ role: "user", content: "Hello" }],
		}),
	},
	{
		path: "/v1/responses",
		body: (stream: boolean) => ({
			model: MODEL,
			stream,
			input: "Hello",
			store: false,
		}),
	},
	{
		path: "/v4/ai/language-model",
		body: () => ({
			prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
		}),
	},
];

const cases = endpoints.flatMap((endpoint) =>
	[false, true].map((stream) => ({ ...endpoint, stream })),
);

describe("x-request-id response header", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "request-id-key",
			...hashApiKeyForStorage("request-id-token"),
			projectId: "project-id",
			description: "Request id key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "request-id-provider-key",
			...encryptProviderKeyForStorage(
				"sk-test-key",
				"request-id-provider-key",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	});

	const send = async (
		path: string,
		body: unknown,
		stream: boolean,
		requestId?: string,
	) => {
		const response = await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer request-id-token",
				"ai-language-model-specification-version": "4",
				"ai-language-model-id": MODEL,
				"ai-language-model-streaming": String(stream),
				...(requestId !== undefined && { "x-request-id": requestId }),
			},
			body: JSON.stringify(body),
		});
		// Drain the body so a stream finishes and its log is written.
		const text = await response.text();
		return { response, text };
	};

	test.each(cases)(
		"$path (stream: $stream) echoes the caller's id",
		async ({ path, body, stream }) => {
			const requestId = randomUUID();
			const { response, text } = await send(
				path,
				body(stream),
				stream,
				`  ${requestId} `,
			);

			expect(response.status, text).toBe(200);
			expect(response.headers.get("x-request-id")).toBe(requestId);
			const log = await waitForLogByRequestId(requestId);
			expect(log.requestId).toBe(requestId);
		},
	);

	test.each(cases)(
		"$path (stream: $stream) returns the generated id it logged",
		async ({ path, body, stream }) => {
			const { response, text } = await send(path, body(stream), stream);

			expect(response.status, text).toBe(200);
			const requestId = response.headers.get("x-request-id");
			expect(requestId).toBeTruthy();
			const log = await waitForLogByRequestId(requestId!);
			expect(log.requestId).toBe(requestId);
		},
	);
});
