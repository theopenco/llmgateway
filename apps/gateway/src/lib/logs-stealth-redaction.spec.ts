import { beforeEach, describe, expect, it, vi } from "vitest";

import { insertLog } from "./logs.js";

import type { LogInsertData } from "@llmgateway/db";

const publishToQueue = vi.fn();

vi.mock(import("@llmgateway/cache"), async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		publishToQueue: (...args: unknown[]) => publishToQueue(...args),
	};
});

vi.mock("@llmgateway/instrumentation", () => ({
	recordChatCompletionMetrics: vi.fn(),
}));

function baseLogData(overrides: Partial<LogInsertData>): LogInsertData {
	return {
		requestId: "req-1",
		organizationId: "org-1",
		projectId: "project-1",
		apiKeyId: "api-key-1",
		duration: 100,
		requestedModel: "some-model",
		usedModel: "some-model",
		usedProvider: "openai",
		responseSize: 0,
		mode: "credits",
		usedMode: "credits",
		finishReason: "upstream_error",
		hasError: true,
		...overrides,
	} as LogInsertData;
}

const rawErrorDetails = {
	statusCode: 429,
	statusText: "SecretVendor rate limited",
	responseText: '{"error":{"message":"SecretVendor quota exceeded"}}',
};

describe("insertLog stealth provider error redaction", () => {
	beforeEach(() => {
		publishToQueue.mockClear();
	});

	it.each(["retain", "none"] as const)(
		"keeps stealth errors internal with retention %s",
		async (retentionLevel) => {
			await insertLog(
				baseLogData({
					usedProvider: "quartz",
					errorDetails: { ...rawErrorDetails },
				}),
				{ retentionLevel },
			);

			expect(publishToQueue).toHaveBeenCalledTimes(1);
			const published = publishToQueue.mock.calls[0][1] as LogInsertData;
			expect(published.internalErrorDetails).toEqual(rawErrorDetails);
			expect(published.errorDetails).toEqual({
				statusCode: 429,
				statusText: "Too Many Requests",
				responseText: "Upstream provider error (429 Too Many Requests)",
			});
			expect(JSON.stringify(published.errorDetails)).not.toContain(
				"SecretVendor",
			);
		},
	);

	it("leaves errorDetails untouched for regular providers", async () => {
		await insertLog(
			baseLogData({
				usedProvider: "openai",
				errorDetails: { ...rawErrorDetails },
			}),
			{ retentionLevel: "retain" },
		);

		const published = publishToQueue.mock.calls[0][1] as LogInsertData;
		expect(published.errorDetails).toEqual(rawErrorDetails);
		expect(published.internalErrorDetails).toBeUndefined();
	});

	it("does nothing when there are no error details", async () => {
		await insertLog(
			baseLogData({
				usedProvider: "quartz",
				hasError: false,
				finishReason: "stop",
				errorDetails: null,
			}),
			{ retentionLevel: "retain" },
		);

		const published = publishToQueue.mock.calls[0][1] as LogInsertData;
		expect(published.errorDetails).toBeNull();
		expect(published.internalErrorDetails).toBeUndefined();
	});
});

describe("insertLog in EU mode", () => {
	beforeEach(() => {
		publishToQueue.mockClear();
		vi.stubEnv("GATEWAY_REGION", "eu");
		return () => {
			vi.unstubAllEnvs();
		};
	});

	const promptEcho = {
		statusCode: 400,
		statusText: "Bad Request",
		responseText: '{"error":{"message":"Invalid prompt: my secret prompt"}}',
		cause: "my secret prompt",
	};
	const statusOnly = {
		statusCode: 400,
		statusText: "Bad Request",
		responseText: "Upstream provider error (400 Bad Request)",
	};

	it("keeps only the status of a regular provider's error", async () => {
		await insertLog(
			baseLogData({ usedProvider: "openai", errorDetails: { ...promptEcho } }),
			{ retentionLevel: "retain" },
		);

		const published = publishToQueue.mock.calls[0][1] as LogInsertData;
		expect(published.errorDetails).toEqual(statusOnly);
		expect(published.internalErrorDetails).toBeUndefined();
	});

	it("keeps the platform keys that failed before the row's own", async () => {
		const internalErrorDetails = {
			failedKeyAttempts: [
				{ providerKeyId: "key-a", finishReason: "upstream_error" as const },
			],
		};
		await insertLog(
			baseLogData({
				usedProvider: "openai",
				errorDetails: { ...promptEcho },
				internalErrorDetails,
			}),
			{ retentionLevel: "retain" },
		);

		const published = publishToQueue.mock.calls[0][1] as LogInsertData;
		expect(published.errorDetails).toEqual(statusOnly);
		expect(published.internalErrorDetails).toEqual(internalErrorDetails);
	});

	it("keeps only the status in a stealth provider's internal details", async () => {
		await insertLog(
			baseLogData({ usedProvider: "quartz", errorDetails: { ...promptEcho } }),
			{ retentionLevel: "retain" },
		);

		const published = publishToQueue.mock.calls[0][1] as LogInsertData;
		expect(published.errorDetails).toEqual(statusOnly);
		expect(published.internalErrorDetails).toEqual(statusOnly);
		expect(JSON.stringify(published)).not.toContain("my secret prompt");
	});
});
