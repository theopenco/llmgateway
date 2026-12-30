import { beforeEach, describe, expect, it } from "vitest";

import { getFinishReasonFromError } from "@/chat/tools/get-finish-reason-from-error.js";
import { normalizeClientErrorBody } from "@/chat/tools/normalize-client-error.js";
import {
	shouldRetryAlternateKey,
	shouldRetryRequest,
	shouldRetrySameKey,
} from "@/chat/tools/retry-with-fallback.js";

import { isStealthProvider, providers } from "@llmgateway/models";

import {
	getKeyMetrics,
	isKeyHealthy,
	isTrackedKeyHealthy,
	reportKeyError,
	reportTrackedKeyError,
	resetKeyHealth,
} from "./api-key-health.js";
import {
	hasBlockedSafetyIdentifierError,
	SAFETY_IDENTIFIER_BLOCKED_CODE,
	SAFETY_IDENTIFIER_BLOCKED_MESSAGE,
} from "./safety-identifier-errors.js";

const blockedBodies = [
	'{"error":{"message":"Identifier blocked","type":"invalid_request_error","param":null,"code":"identifier_blocked"}}',
	'{"error":{"message":"This request was rejected.","type":"invalid_request_error","param":"safety_identifier","code":"safety_identifier_blocked"}}',
	'{"error":{"message":"The safety identifier on this request has been blocked due to usage policy violations."}}',
	'{"type":"error","code":"identifier_blocked","message":"Request rejected","sequence_number":1}',
	'{"type":"response.failed","response":{"error":{"code":"identifier_blocked","message":"Request rejected"}}}',
	"identifier blocked",
];

describe("hasBlockedSafetyIdentifierError", () => {
	it.each(blockedBodies)("matches %s", (body) => {
		expect(hasBlockedSafetyIdentifierError(body)).toBe(true);
	});

	it.each([
		undefined,
		"",
		'{"error":{"message":"Invalid value for safety_identifier: must be at most 128 characters.","code":"invalid_value"}}',
		'{"error":{"message":"Your request was blocked by our safety system.","code":"content_policy_violation"}}',
		'{"error":{"message":"Invalid tool call identifier","code":"invalid_request_error"}}',
		"Request blocked by guardrail policy",
		'{"error":{"message":"Invalid value: \'identifier blocked\'.","type":"invalid_request_error","param":"metadata","code":"invalid_value"}}',
		// A long message that echoes request content is not a block.
		JSON.stringify({
			error: {
				message: `Invalid message content: ${"x".repeat(200)} my identifier blocked`,
				code: "invalid_value",
			},
		}),
		`${"x".repeat(300)} identifier blocked`,
	])("ignores %s", (body) => {
		expect(hasBlockedSafetyIdentifierError(body)).toBe(false);
	});
});

describe("blocked safety identifier routing", () => {
	beforeEach(() => {
		resetKeyHealth();
	});

	it.each([400, 403, 500, 503])(
		"classifies a %i block as a non-retryable client error",
		(status) => {
			for (const body of blockedBodies) {
				const errorType = getFinishReasonFromError(status, body);
				expect(errorType).toBe("client_error");
				expect(shouldRetryAlternateKey(errorType, status, body)).toBe(false);
				expect(
					shouldRetryRequest({
						requestedProvider: undefined,
						noFallback: false,
						errorType,
						retryCount: 0,
						remainingProviders: 3,
						usedProvider: "openai",
					}),
				).toBe(false);
				expect(
					shouldRetrySameKey({
						usedProvider: "openai",
						errorType,
						statusCode: status,
						envVarName: "LLM_OPENAI_API_KEY",
						envKeyCount: 1,
						hasOtherProvider: false,
						retryCount: 0,
						maxRetries: 2,
					}),
				).toBe(false);
			}
		},
	);

	it("does not blacklist the provider key that carried the block", () => {
		for (let i = 0; i < 5; i++) {
			reportKeyError("LLM_OPENAI_API_KEY", 0, 403, blockedBodies[0], "gpt-5");
			reportTrackedKeyError("managed-openai", 403, blockedBodies[0], "gpt-5");
		}
		expect(isKeyHealthy("LLM_OPENAI_API_KEY", 0, "gpt-5")).toBe(true);
		expect(
			getKeyMetrics("LLM_OPENAI_API_KEY", 0, "gpt-5").permanentlyBlacklisted,
		).toBe(false);
		expect(isTrackedKeyHealthy("managed-openai", "gpt-5")).toBe(true);
	});

	const stealthProvider = providers.find((p) => isStealthProvider(p))!.id;

	it.each(["openai", stealthProvider])(
		"returns a gateway-authored error body for %s",
		(usedProvider) => {
			const body = normalizeClientErrorBody(blockedBodies[0], {
				usedProvider,
				finishReason: "client_error",
				status: 403,
				statusText: "Forbidden",
				requestedModel: "gpt-5",
				usedInternalModel: "gpt-5",
				credentialSource: "platform",
			});
			expect(body).toEqual({
				error: {
					message: SAFETY_IDENTIFIER_BLOCKED_MESSAGE,
					type: "invalid_request_error",
					param: null,
					code: SAFETY_IDENTIFIER_BLOCKED_CODE,
					requestedProvider: undefined,
					usedProvider,
					requestedModel: "gpt-5",
					usedInternalModel: "gpt-5",
				},
			});
		},
	);
});
